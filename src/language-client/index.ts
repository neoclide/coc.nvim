'use strict'
import { ForkOptions as CForkOptions, ChildProcess, ChildProcessWithoutNullStreams, SpawnOptions } from 'child_process'
import * as stream from 'stream'
import { MessageReader, MessageWriter } from 'vscode-languageserver-protocol/node'
import { URI } from 'vscode-uri'
import { createLogger } from '../logger'
import { OutputChannel } from '../types'
import { disposeAll, getConditionValue } from '../util'
import * as Is from '../util/is'
import { child_process, fs, path, readline } from '../util/node'
import { terminate } from '../util/processes'
import { Disposable, generateRandomPipeName, IPCMessageReader, IPCMessageWriter, StreamMessageReader, StreamMessageWriter } from '../util/protocol'
import workspace from '../workspace'
import { BaseLanguageClient, LanguageClientOptions, MessageTransports, ShutdownMode } from './client'
import { createClientPipeTransport, createClientSocketTransport, currentTimeStamp } from './utils'

const logger = createLogger('language-client-index')
const debugStartWith: string[] = ['--debug=', '--debug-brk=', '--inspect=', '--inspect-brk=']
const debugEquals: string[] = ['--debug', '--debug-brk', '--inspect', '--inspect-brk']
const STOP_TIMEOUT = getConditionValue(2000, 10)
const RESTART_TIMEOUT = getConditionValue(1000, 10)
const CONNECT_TIMEOUT = getConditionValue(30000, 2000)

export * from './client'

declare let v8debug: any

export enum TransportKind {
  stdio,
  ipc,
  pipe,
  socket
}

export interface SocketTransport {
  kind: TransportKind.socket
  port: number
}

export interface DisposableTransport {
  onConnected(): Promise<[MessageReader, MessageWriter]>
  dispose(): void
}

// oxlint-disable-next-line no-redeclare
namespace Transport {
  export function isSocket(value: Transport): value is SocketTransport {
    let candidate = value as SocketTransport
    return (
      candidate &&
      candidate.kind === TransportKind.socket &&
      Is.number(candidate.port)
    )
  }
}

/**
 * To avoid any timing, pipe name or port number issues the pipe (TransportKind.pipe)
 * and the sockets (TransportKind.socket and SocketTransport) are owned by the
 * VS Code processes. The server process simply connects to the pipe / socket.
 * In node term the VS Code process calls `createServer`, then starts the server
 * process, waits until the server process has connected to the pipe / socket
 * and then signals that the connection has been established and messages can
 * be send back and forth. If the language server is implemented in a different
 * program language the server simply needs to create a connection to the
 * passed pipe name or port number.
 */
export type Transport = TransportKind | SocketTransport

export interface ExecutableOptions {
  cwd?: string
  env?: any
  detached?: boolean
  // Settings also accept a path. The extension declaration stays boolean.
  shell?: boolean | string
}

export interface Executable {
  command: string
  transport?: Transport
  args?: string[]
  options?: ExecutableOptions
}

namespace Executable {
  export function is(value: any): value is Executable {
    return Is.string(value.command)
  }
}

export interface ForkOptions {
  cwd?: string
  env?: any
  execPath?: string
  encoding?: string
  execArgv?: string[]
}

export interface NodeModule {
  module: string
  transport?: Transport
  args?: string[]
  runtime?: string
  options?: ForkOptions
}

namespace NodeModule {
  export function is(value: any): value is NodeModule {
    return Is.string(value.module)
  }
}

export interface StreamInfo {
  writer: NodeJS.WritableStream
  reader: NodeJS.ReadableStream
  detached?: boolean
}

namespace StreamInfo {
  export function is(value: any): value is StreamInfo {
    let candidate = value as StreamInfo
    return (
      candidate && candidate.writer !== void 0 && candidate.reader !== void 0
    )
  }
}

export interface ChildProcessInfo {
  process: ChildProcess
  detached: boolean
}

namespace ChildProcessInfo {
  export function is(value: any): value is ChildProcessInfo {
    let candidate = value as ChildProcessInfo
    return (
      candidate &&
      candidate.process !== void 0 &&
      typeof candidate.detached === 'boolean'
    )
  }
}

export type ServerOptions =
  | Executable
  | { run: Executable; debug: Executable }
  | { run: NodeModule; debug: NodeModule }
  | NodeModule
  | (() => Promise<ChildProcess | StreamInfo | MessageTransports | ChildProcessInfo>)

export class LanguageClient extends BaseLanguageClient {
  private _forceDebug: boolean
  private _isInDebugMode: boolean

  private _serverProcess: ChildProcess | undefined
  private _isDetached: boolean | undefined
  private _serverOptions: ServerOptions

  public constructor(
    name: string,
    serverOptions: ServerOptions,
    clientOptions: LanguageClientOptions,
    forceDebug?: boolean
  )
  public constructor(
    id: string,
    name: string,
    serverOptions: ServerOptions,
    clientOptions: LanguageClientOptions,
    forceDebug?: boolean
  )
  public constructor(
    arg1: string,
    arg2: string | ServerOptions,
    arg3: LanguageClientOptions | ServerOptions,
    arg4?: boolean | LanguageClientOptions,
    arg5?: boolean
  ) {
    let id: string
    let name: string
    let serverOptions: ServerOptions
    let clientOptions: LanguageClientOptions
    let forceDebug: boolean
    if (Is.string(arg2)) {
      id = arg1
      name = arg2
      serverOptions = arg3 as ServerOptions
      clientOptions = arg4 as LanguageClientOptions
      forceDebug = !!arg5
    } else {
      // first signature
      id = arg1.toLowerCase()
      name = arg1
      serverOptions = arg2
      clientOptions = arg3 as LanguageClientOptions
      forceDebug = arg4 as boolean
    }
    super(id, name, clientOptions)
    this._serverOptions = serverOptions
    this._forceDebug = !!forceDebug
    this._isInDebugMode = !!forceDebug
  }

  protected shutdown(mode: ShutdownMode, timeout: number): Promise<void> {
    return super.shutdown(mode, timeout).then(() => {
      if (this._serverProcess) {
        let toCheck = this._serverProcess
        this._serverProcess = undefined
        if (this._isDetached === void 0 || !this._isDetached) {
          checkProcessDied(toCheck)
        }
        this._isDetached = undefined
      }
    }, err => {
      if (this._serverProcess && err.message.includes('timed out')) {
        this._serverProcess.kill('SIGKILL')
        this._serverProcess = undefined
        return
      }
      throw err
    })
  }

  public get serviceState() {
    return this._state
  }

  protected handleConnectionClosed(): Promise<void> {
    this._serverProcess = undefined
    return super.handleConnectionClosed()
  }

  public get isInDebugMode(): boolean {
    return this._isInDebugMode
  }

  public async restart(): Promise<void> {
    await this.stop()
    // We are in debug mode. Wait a little before we restart
    // so that the debug port can be freed. We can safely ignore
    // the disposable returned from start since it will call
    // stop on the same client instance.
    if (this.isInDebugMode) {
      await new Promise(resolve => setTimeout(resolve, RESTART_TIMEOUT))
      await this._start()
    } else {
      await this._start()
    }
  }

  protected createMessageTransports(encoding: string): Promise<MessageTransports> {

    function getEnvironment(env: any, fork: boolean): any {
      if (!env && !fork) {
        return undefined
      }
      let result: any = Object.create(null)
      Object.keys(process.env).forEach(key => result[key] = process.env[key])
      if (env) {
        Object.keys(env).forEach(key => result[key] = env[key])
      }
      return result
    }

    function assertStdio(process: ChildProcess): asserts process is ChildProcessWithoutNullStreams {
      if (process.stdin === null || process.stdout === null || process.stderr === null) {
        process.kill('SIGKILL')
        throw new Error('Process created without stdio streams')
      }
    }

    function logMessage(kind: string, data: string, outputChannel: OutputChannel): void {
      let msg = `[${kind} - ${currentTimeStamp()}] ${data}`
      outputChannel.appendLine(msg)
    }

    function pipeStdoutToLogOutputChannel(input: stream.Readable, outputChannel: OutputChannel) {
      readline.createInterface({
        input,
        crlfDelay: Infinity,
        terminal: false,
        historySize: 0,
      }).on('line', data => logMessage('Stdout', data, outputChannel))
    }

    function pipeStderrToLogOutputChannel(input: stream.Readable, outputChannel: OutputChannel) {
      readline.createInterface({
        input,
        crlfDelay: Infinity,
        terminal: false,
        historySize: 0,
      }).on('line', data => logMessage('Stderr', data, outputChannel))
    }

    let server = this._serverOptions
    // We got a function.
    if (Is.func(server)) {
      return server().then(result => {
        if (MessageTransports.is(result)) {
          this._isDetached = !!result.detached
          return result
        } else if (StreamInfo.is(result)) {
          this._isDetached = !!result.detached
          return {
            reader: new StreamMessageReader(result.reader),
            writer: new StreamMessageWriter(result.writer)
          }
        } else {
          let cp: ChildProcess
          if (ChildProcessInfo.is(result)) {
            cp = result.process
            this._isDetached = result.detached
          } else {
            cp = result
            this._isDetached = false
          }
          pipeStderrToLogOutputChannel(cp.stderr, this.outputChannel)
          return {
            reader: new StreamMessageReader(cp.stdout!),
            writer: new StreamMessageWriter(cp.stdin!)
          }
        }
      })
    }
    let json: NodeModule | Executable
    let runDebug = server as { run: any; debug: any }
    if (runDebug.run || runDebug.debug) {
      if (typeof v8debug === 'object' || this._forceDebug || startedInDebugMode(process.execArgv)) {
        json = runDebug.debug
        this._isInDebugMode = true
      } else {
        json = runDebug.run
        this._isInDebugMode = false
      }
    } else {
      json = server as NodeModule | Executable
    }
    return getServerWorkingDir(json.options).then(serverWorkingDir => {
      if (NodeModule.is(json) && json.module) {
        let node = json
        let transport = node.transport || TransportKind.stdio
        let pipeName: string | undefined
        let runtime = node.runtime ? getRuntimePath(node.runtime, serverWorkingDir) : undefined
        return new Promise<MessageTransports>((resolve, reject) => {
          let args = node.args && node.args.slice() || []
          if (transport === TransportKind.ipc) {
            args.push('--node-ipc')
          } else if (transport === TransportKind.stdio) {
            args.push('--stdio')
          } else if (transport === TransportKind.pipe) {
            pipeName = generateRandomPipeName()
            args.push(`--pipe=${pipeName}`)
          } else if (Transport.isSocket(transport)) {
            args.push(`--socket=${transport.port}`)
          }
          args.push(`--clientProcessId=${process.pid}`)
          let options: CForkOptions = node.options || Object.create(null)
          options.env = getEnvironment(options.env, true)
          options.execArgv = options.execArgv || []
          options.cwd = serverWorkingDir
          options.silent = true

          if (runtime) options.execPath = runtime
          if (transport === TransportKind.ipc || transport === TransportKind.stdio) {
            forkServer(node, args, options).then(sp => {
              try {
                assertStdio(sp)
              } catch (e) {
                reject(e)
                return
              }
              this._serverProcess = sp
              logger.info(`Language server "${this.id}" started with ${sp.pid}`)
              pipeStderrToLogOutputChannel(sp.stderr, this.outputChannel)
              if (transport === TransportKind.ipc) {
                pipeStdoutToLogOutputChannel(sp.stdout, this.outputChannel)
                resolve({ reader: new IPCMessageReader(this._serverProcess), writer: new IPCMessageWriter(this._serverProcess) })
              } else {
                resolve({ reader: new StreamMessageReader(sp.stdout), writer: new StreamMessageWriter(sp.stdin) })
              }
            }, err => {
              this.error(`Starting language server "${this.id}" failed.`, err, false)
              reject(err)
            })
          } else if (transport === TransportKind.pipe) {
            return createClientPipeTransport(pipeName!).then(transport => {
              return forkServer(node, args, options).then(sp => {
                try {
                  assertStdio(sp)
                } catch (e) {
                  transport.dispose()
                  reject(e)
                  return
                }
                logger.info(`Language server "${this.id}" started with ${sp.pid}`)
                this._serverProcess = sp
                pipeStderrToLogOutputChannel(sp.stderr, this.outputChannel)
                pipeStdoutToLogOutputChannel(sp.stdout, this.outputChannel)
                void waitForConnection(sp, transport, CONNECT_TIMEOUT).then(protocol => {
                  resolve({ reader: protocol[0], writer: protocol[1] })
                }, err => {
                  this.error(`Language server "${this.id}" failed to connect.`, err, false)
                  reject(err)
                })
              }, err => {
                transport.dispose()
                this.error(`Starting language server "${this.id}" failed.`, err, false)
                reject(err)
              })
            })
          } else if (Transport.isSocket(transport)) {
            return createClientSocketTransport(transport.port).then(transport => {
              return forkServer(node, args, options).then(sp => {
                try {
                  assertStdio(sp)
                } catch (e) {
                  transport.dispose()
                  reject(e)
                  return
                }
                this._serverProcess = sp
                logger.info(`Language server "${this.id}" started with ${sp.pid}`)
                pipeStderrToLogOutputChannel(sp.stderr, this.outputChannel)
                pipeStdoutToLogOutputChannel(sp.stdout, this.outputChannel)
                void waitForConnection(sp, transport, CONNECT_TIMEOUT).then(protocol => {
                  resolve({ reader: protocol[0], writer: protocol[1] })
                }, err => {
                  this.error(`Language server "${this.id}" failed to connect.`, err, false)
                  reject(err)
                })
              }, err => {
                transport.dispose()
                this.error(`Starting language server "${this.id}" failed.`, err, false)
                reject(err)
              })
            })
          }
        })
      } else if (Executable.is(json) && json.command) {
        let command: Executable = json
        let args = Array.isArray(command.args) ? command.args.slice(0) : []
        let pipeName: string | undefined
        const transport = json.transport
        if (transport === TransportKind.stdio) {
          args.push('--stdio')
        } else if (transport === TransportKind.pipe) {
          pipeName = generateRandomPipeName()
          args.push(`--pipe=${pipeName}`)
        } else if (Transport.isSocket(transport)) {
          args.push(`--socket=${transport.port}`)
        } else if (transport === TransportKind.ipc) {
          throw new Error(`Transport kind ipc is not supported for command executable`)
        }
        const options: SpawnOptions = { ...command.options }
        options.env = getEnvironment(options.env, false)
        options.cwd = options.cwd ?? serverWorkingDir
        options.windowsHide = true
        const attachProcess = (serverProcess: ChildProcess, pipiStdout = true) => {
          this._serverProcess = serverProcess
          this._isDetached = !!options.detached
          logger.info(`Language server "${this.id}" started with ${serverProcess.pid}`)
          if (pipiStdout) pipeStdoutToLogOutputChannel(serverProcess.stdout, this.outputChannel)
          pipeStderrToLogOutputChannel(serverProcess.stderr, this.outputChannel)
        }
        let cmd = workspace.expand(json.command)
        if (transport === undefined || transport === TransportKind.stdio) {
          const serverProcess = spawnServer(cmd, args, options)
          if (!serverProcess || !serverProcess.pid) {
            return handleChildProcessStartError(serverProcess, `Launching server using command ${cmd} failed.`)
          }
          attachProcess(serverProcess, false)
          return Promise.resolve({ reader: new StreamMessageReader(serverProcess.stdout), writer: new StreamMessageWriter(serverProcess.stdin) })
        } else if (transport === TransportKind.pipe || Transport.isSocket(transport)) {
          let promise: Promise<DisposableTransport>
          if (transport === TransportKind.pipe) {
            promise = createClientPipeTransport(pipeName!)
          } else {
            promise = createClientSocketTransport(transport.port)
          }
          return promise.then(transport => {
            const serverProcess = spawnServer(cmd, args, options)
            if (!serverProcess || !serverProcess.pid) {
              transport.dispose()
              return handleChildProcessStartError(serverProcess, `Launching server using command ${cmd} failed.`)
            }
            attachProcess(serverProcess)
            return waitForConnection(serverProcess, transport, CONNECT_TIMEOUT).then(protocol => {
              return { reader: protocol[0], writer: protocol[1] }
            })
          })
        }
      }
      return Promise.reject<MessageTransports>(new Error(`Unsupported server configuration ${JSON.stringify(server, null, 2)}`))
    }).finally(() => {
      if (this._serverProcess !== undefined) {
        this._serverProcess.on('exit', (code, signal) => {
          if (code === 0) {
            this.info('Server process exited successfully', undefined, false)
          } else if (code !== null) {
            this.error(`Server process exited with code ${code}.`, undefined, false)
          }
          if (signal !== null) {
            this.error(`Server process exited with signal ${signal}.`, undefined, false)
          }
        })
      }
    })
  }
}

export class SettingMonitor {
  private _listeners: Disposable[]

  constructor(private _client: LanguageClient, private _setting: string) {
    this._listeners = []
  }

  public start(): Disposable {
    workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration(this._setting)) {
        this.onDidChangeConfiguration()
      }
    }, null, this._listeners)
    this.onDidChangeConfiguration()
    return {
      dispose: () => {
        disposeAll(this._listeners)
        void this._client.dispose()
      }
    }
  }

  private onDidChangeConfiguration(): void {
    let index = this._setting.indexOf('.')
    let primary = index >= 0 ? this._setting.substring(0, index) : this._setting
    let rest = index >= 0 ? this._setting.substring(index + 1) : undefined
    let enabled = rest
      ? workspace.getConfiguration(primary).get(rest, true)
      : workspace.getConfiguration().get(primary, true)
    if (enabled && this._client.needsStart()) {
      this._client.start().catch(error => this._client.error('Start failed after configuration change', error, 'force'))
    } else if (!enabled && this._client.needsStop()) {
      this._client.stop().catch(error => this._client.error('Stop failed after configuration change', error, 'force'))
    }
  }
}

export function getRuntimePath(runtime: string, serverWorkingDirectory: string | undefined): string {
  if (path.isAbsolute(runtime)) {
    return runtime
  }
  const mainRootPath = mainGetRootPath()
  if (mainRootPath !== undefined) {
    const result = path.join(mainRootPath, runtime)
    if (fs.existsSync(result)) {
      return result
    }
  }
  if (serverWorkingDirectory !== undefined) {
    const result = path.join(serverWorkingDirectory, runtime)
    if (fs.existsSync(result)) {
      return result
    }
  }
  return runtime
}

export function mainGetRootPath(): string | undefined {
  let folders = workspace.workspaceFolders
  if (!folders || folders.length === 0) {
    return undefined
  }
  return URI.parse(folders[0].uri).fsPath
}

export function getServerWorkingDir(options?: { cwd?: string }): Promise<string | undefined> {
  let cwd = options && options.cwd
  if (cwd && !path.isAbsolute(cwd)) cwd = path.join(workspace.cwd, cwd)
  if (!cwd) cwd = workspace.cwd
  // make sure the folder exists otherwise creating the process will fail
  return new Promise(s => {
    fs.lstat(cwd, (err, stats) => {
      s(!err && stats.isDirectory() ? cwd : undefined)
    })
  })
}

function quoteCmdArg(arg: string): string {
  if (arg.includes('"') || (arg && !/\s/.test(arg))) return arg
  // A trailing backslash would escape the closing quote.
  const trailing = arg.match(/\\+$/)?.[0] ?? ''
  return `"${arg}${trailing}"`
}

function quoteShArg(arg: string): string {
  if (/\$[({]|`/.test(arg)) return arg
  // Ignore quotes and sh escapes when looking for spaces or Windows separators.
  const bare = arg.replace(/\\[\\\s'"()]|'[^']*'|"(?:\\.|[^"\\])*"/g, '')
  const windowsPath = bare.includes('\\') && (process.platform === 'win32' || /\b[a-z]:|[a-z]:\\/i.test(bare))
  if (arg && !windowsPath && !/[\s'"()]/.test(bare)) return arg
  return "'" + arg.replaceAll("'", "'\\''") + "'"
}

function spawnServer(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const windows = process.platform === 'win32'
  // Bare names can resolve to .cmd or .bat scripts on PATH.
  if (windows) options.shell ??= !/\.(exe|com)$/i.test(command)
  const { shell } = options
  if (!shell || (!windows && shell === true)) return child_process.spawn(command, args, options)

  // Node joins shell arguments with spaces without quoting them.
  const cmd = windows && (shell === true || /(^|[\\/])cmd(\.exe)?$/i.test(shell))
  if (cmd && typeof shell === 'string') options.shell = shell.replaceAll('/', '\\')
  const line = [command, ...args].map(cmd ? quoteCmdArg : quoteShArg).join(' ')
  return child_process.spawn(line, [], options)
}

/**
 * Fork a language server module and make sure a failed spawn rejects the
 * returned promise instead of emitting an unhandled `error` event, which
 * would crash the coc.nvim process. A failed spawn (invalid runtime path,
 * missing module, EACCES) reports `pid === undefined` and fires `error`
 * asynchronously, and the stdio streams still exist so `assertStdio` can't
 * detect it.
 */
function forkServer(node: NodeModule, args: string[], options: CForkOptions): Promise<ChildProcess> {
  return new Promise<ChildProcess>((resolve, reject) => {
    let sp: ChildProcess
    try {
      sp = child_process.fork(node.module, args, options)
    } catch (e) {
      reject(e)
      return
    }
    sp.on('error', err => {
      reject(err instanceof Error ? err : new Error(String(err)))
    })
    if (sp.pid === undefined) {
      // Spawn failed (invalid runtime path, missing module, EACCES): keep the
      // promise pending until the 'error' event rejects it. Resolving first
      // would make the later rejection a no-op and hang the caller.
      return
    }
    resolve(sp)
  })
}

function waitForConnection(serverProcess: ChildProcess, transport: DisposableTransport, timeout: number): Promise<[MessageReader, MessageWriter]> {
  return new Promise((resolve, reject) => {
    if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
      transport.dispose()
      reject(new Error('Server process exited before connection established.'))
      return
    }
    let done = false
    let timer: NodeJS.Timeout
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      serverProcess.off('exit', onExit)
      fn()
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      transport.dispose()
      finish(() => reject(new Error(`Server process exited with code ${code}${signal ? ` and signal ${signal}` : ''} before connection established.`)))
    }
    timer = setTimeout(() => {
      transport.dispose()
      terminate(serverProcess)
      finish(() => reject(new Error(`Timed out after ${timeout}ms waiting for language server to connect.`)))
    }, timeout)
    serverProcess.once('exit', onExit)
    transport.onConnected().then(protocol => {
      finish(() => resolve(protocol))
    }, error => {
      finish(() => reject(error))
    })
  })
}

export function startedInDebugMode(args: string[] | undefined): boolean {
  if (args) {
    return args.some(arg => {
      return debugStartWith.some(value => arg.startsWith(value)) ||
        debugEquals.some(value => arg === value)
    })
  }
  return false
}

export function handleChildProcessStartError(childProcess: ChildProcess, message: string) {
  if (childProcess === null) {
    return Promise.reject<MessageTransports>(message)
  }
  childProcess.unref()
  return new Promise<MessageTransports>((_, reject) => {
    childProcess.on('error', err => {
      reject(`${message} ${err}`)
    })
    // the error event should always be run immediately,
    // but race on it just in case
    setImmediate(() => reject(message))
  })
}

export function checkProcessDied(childProcess: ChildProcess | undefined): void {
  if (!childProcess || childProcess.pid === undefined) return
  setTimeout(() => {
    // Test if the process is still alive. Throws an exception if not
    try {
      process.kill(childProcess.pid, 0)
      terminate(childProcess)
    } catch (error) {
      // All is fine.
    }
  }, STOP_TIMEOUT)
}
