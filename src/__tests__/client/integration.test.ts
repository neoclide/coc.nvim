import * as shared from '../sharedUtil'
import cp, { ChildProcess } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { PassThrough } from 'stream'
import { CancellationToken, DidCreateFilesNotification, Disposable, ErrorCodes, InlayHintRequest, LSPErrorCodes, MessageType, ResponseError, Trace, WorkDoneProgress } from 'vscode-languageserver-protocol'
import { IPCMessageReader, IPCMessageWriter } from 'vscode-languageserver-protocol/node'
import { MarkupKind, Range } from 'vscode-languageserver-types'
import { URI } from 'vscode-uri'
import * as lsclient from '../../language-client'
import { CloseAction, ErrorAction } from '../../language-client'
import { FeatureState, LSPCancellationError, StaticFeature } from '../../language-client/features'
import { DefaultErrorHandler, ErrorHandlerResult, InitializationFailedHandler } from '../../language-client/utils/errorHandler'
import { getSpawnOptions } from '../../services'
import { disposeAll } from '../../util'
import { CancellationError } from '../../util/errors'
import * as extension from '../../util/extensionRegistry'
import { Registry } from '../../util/registry'
import window from '../../window'
import workspace from '../../workspace'
import { createEventServer } from './server/inProcessEventServer'

let disposables: Disposable[] = []

afterEach(() => {
  disposeAll(disposables)
})

async function testLanguageServer(serverOptions: lsclient.ServerOptions, clientOpts?: lsclient.LanguageClientOptions): Promise<lsclient.LanguageClient> {
  let clientOptions: lsclient.LanguageClientOptions = {
    documentSelector: ['css'],
    initializationOptions: {}
  }
  if (clientOpts) Object.assign(clientOptions, clientOpts)
  let client = new lsclient.LanguageClient('css', 'Test Language Server', serverOptions, clientOptions)
  await client.start()
  assert.notStrictEqual(client.initializeResult, undefined)
  assert.strictEqual(client.started, true)
  return client
}

/**
 * Starts the event server in-process over a duplex stream pair (see
 * inProcessEventServer.ts) instead of forking a child process. Only for
 * tests exercising client<->server RPC; process-lifetime tests (restart,
 * exit, transports) keep real child servers.
 */
function inProcessEventServer(): lsclient.ServerOptions {
  return async () => {
    let serverInput = new PassThrough()
    let serverOutput = new PassThrough()
    createEventServer(serverInput, serverOutput)
    return { reader: serverOutput, writer: serverInput }
  }
}

/**
 * Minimal stand-in for LanguageClient, only the members SettingMonitor
 * touches. Using a real client spawns a server process and runs the LSP
 * handshake, which is slow and timing sensitive under load.
 */
class FakeClient {
  public state = lsclient.State.Stopped
  public startCalls = 0
  public stopCalls = 0
  public errors: string[] = []
  public startError: Error | undefined
  public stopError: Error | undefined

  public needsStart(): boolean {
    return this.state === lsclient.State.Stopped
  }

  public needsStop(): boolean {
    return this.state === lsclient.State.Running
  }

  public start(): Promise<void> {
    this.startCalls++
    if (this.startError) {
      this.state = lsclient.State.StartFailed
      return Promise.reject(this.startError)
    }
    this.state = lsclient.State.Running
    return Promise.resolve()
  }

  public stop(): Promise<void> {
    this.stopCalls++
    if (this.stopError) return Promise.reject(this.stopError)
    this.state = lsclient.State.Stopped
    return Promise.resolve()
  }

  public error(message: string): void {
    this.errors.push(message)
  }

  public dispose(): void {
  }
}

describe('SettingMonitor', () => {
  it('should start and stop client by setting', async t => {
    let fake = new FakeClient()
    let client = fake as unknown as lsclient.LanguageClient
    let monitor = new lsclient.SettingMonitor(client, 'html.enabled')
    shared.updateConfiguration('html.enabled', true, disposables)
    disposables.push(monitor.start())
    // enabled setting starts the client
    await shared.waitValue(() => fake.startCalls, 1)
    assert.strictEqual(fake.state, lsclient.State.Running)
    // disabling the setting stops the client
    shared.updateConfiguration('html.enabled', false)
    await shared.waitValue(() => fake.stopCalls, 1)
    assert.strictEqual(fake.state, lsclient.State.Stopped)
    // enabling it again starts the client
    shared.updateConfiguration('html.enabled', true)
    await shared.waitValue(() => fake.startCalls, 2)
    assert.strictEqual(fake.state, lsclient.State.Running)
  })

  it('should report start and stop errors', async t => {
    let fake = new FakeClient()
    let client = fake as unknown as lsclient.LanguageClient
    fake.startError = new Error('myerror')
    let monitor = new lsclient.SettingMonitor(client, 'TestServerEnabled')
    shared.updateConfiguration('TestServerEnabled', true, disposables)
    disposables.push(monitor.start())
    await shared.waitValue(() => fake.startCalls, 1)
    assert.ok(fake.errors[0].includes('Start failed after configuration change'))
    // start again without error to reach running state
    fake.startError = undefined
    await client.start()
    fake.stopError = new Error('myerror')
    shared.updateConfiguration('TestServerEnabled', false)
    await shared.waitValue(() => fake.stopCalls, 1)
    assert.ok(fake.errors[1].includes('Stop failed after configuration change'))
  })
})

describe('global functions', () => {
  it('should get working directory', async t => {
    let cwd = await lsclient.getServerWorkingDir()
    assert.notStrictEqual(cwd, undefined)
    cwd = await lsclient.getServerWorkingDir({ cwd: 'not_exists' })
    assert.strictEqual(cwd, undefined)
  })

  it('should get main root', async t => {
    assert.strictEqual(lsclient.mainGetRootPath(), undefined)
    let uri = URI.file(import.meta.filename)
    await workspace.openResource(uri.toString())
    assert.notStrictEqual(lsclient.mainGetRootPath(), undefined)
    await workspace.nvim.command('bd!')
  })

  it('should get runtime path', async t => {
    assert.strictEqual(lsclient.getRuntimePath('node', undefined), 'node')
    assert.notStrictEqual(lsclient.getRuntimePath(import.meta.filename, undefined), undefined)
    let uri = URI.file(import.meta.filename)
    await workspace.openResource(uri.toString())
    assert.notStrictEqual(lsclient.getRuntimePath('package.json', undefined), undefined)
    let name = path.basename(import.meta.filename)
    assert.notStrictEqual(lsclient.getRuntimePath(name, import.meta.dirname), undefined)
  })

  it('should check debug mode', async t => {
    assert.strictEqual(lsclient.startedInDebugMode(['--debug']), true)
    assert.strictEqual(lsclient.startedInDebugMode(undefined), false)
  })
})

describe('Client events', () => {
  it('should start server', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {}
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    disposables.push(client)
    await client.start()
    let called = false
    t.mock.method(client, 'error', () => {
      called = true
    })
    await client.sendNotification('registerBad')
    await shared.waitValue(() => called, true)
    {
      t.mock.method(client['_connection'], 'trace', () => Promise.reject(new Error('myerror')))
      client.trace = Trace.Compact
    }
  })

  it('should restart on error', async t => {
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      command: 'node',
      args: [serverModule, '--stdio']
    }
    let client = await testLanguageServer(serverOptions, {
      errorHandler: new DefaultErrorHandler('test', 2)
    })
    let called = false
    let spy = t.mock.method(client, 'start', (async () => {
      called = true
      throw new Error('myerror')
    }) as any)
    let sp: ChildProcess = client['_serverProcess']
    sp.kill('SIGKILL')
    await shared.waitValue(() => called, true)
  })

  it('should not start on process exit', async t => {
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      command: 'node',
      args: [serverModule, '--stdio']
    }
    let clientOptions: lsclient.LanguageClientOptions = {
      documentSelector: ['css'],
      errorHandler: {
        error: () => ErrorAction.Shutdown,
        closed: () => {
          return { action: CloseAction.DoNotRestart, handled: true }
        }
      }
    }
    let client = new lsclient.LanguageClient('css', 'Test Language Server', serverOptions, clientOptions)
    await client.start()
    client['_state'] = lsclient.ClientState.Starting
    let sp: ChildProcess = client['_serverProcess']
    sp.kill()
    await shared.waitValue(() => client['_state'], lsclient.ClientState.StartFailed)
  })

  it('should register events before server start', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {}
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    let name = client.getExtensionName()
    assert.strictEqual(name, 'html')
    let n = 0
    let disposable = client.onRequest('customRequest', () => {
      n++
      disposable.dispose()
      return {}
    })
    let dispose = client.onNotification('customNotification', () => {
      n++
      dispose.dispose()
    })
    let dis = client.onProgress(WorkDoneProgress.type, '4fb247f8-0ede-415d-a80a-6629b6a9eaf8', p => {
      assert.deepStrictEqual(p, { kind: 'end', message: 'end message' })
      n++
      dis.dispose()
    })
    disposables.push(client)
    await client.start()
    await client.sendNotification('send')
    await shared.waitValue(() => {
      return n
    }, 3)
    //   let client = await testEventServer({ initEvent: true })
  })

  it('should register events after server start', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {
      synchronize: {},
      initializationOptions: { initEvent: true }
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    disposables.push(client)
    await client.start()
    let n = 0
    let disposable = client.onRequest('customRequest', () => {
      n++
      disposable.dispose()
      return {}
    })
    let dispose = client.onNotification('customNotification', () => {
      n++
      dispose.dispose()
    })
    let dis = client.onProgress(WorkDoneProgress.type, '4fb247f8-0ede-415d-a80a-6629b6a9eaf8', p => {
      assert.deepStrictEqual(p, { kind: 'end', message: 'end message' })
      n++
      dis.dispose()
    })
    await client.sendNotification('send')
    await shared.waitValue(() => {
      return n
    }, 3)
  })

  it('should send progress', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {
      synchronize: {},
      initializationOptions: { initEvent: true }
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    let called = false
    client.onNotification('progressResult', res => {
      called = true
      assert.deepStrictEqual(res, { kind: 'begin', title: 'begin progress' })
    })
    await client.sendProgress(WorkDoneProgress.type, '4b3a71d0-2b3f-46af-be2c-2827f548579f', { kind: 'begin', title: 'begin progress' })
    await client.start()
    await shared.waitValue(() => called, true)
    let spy = t.mock.method(client['_connection'] as any, 'sendProgress', () => {
      throw new Error('error')
    })
    await assert.rejects(client.sendProgress(WorkDoneProgress.type, '', { kind: 'begin', title: '' }), Error)
    let p = client.stop()
    await assert.rejects(client._start(), Error)
    await p
    await assert.rejects(client.sendProgress(WorkDoneProgress.type, '', { kind: 'begin', title: '' }), /not running/)
  })

  it('should use custom errorHandler', async t => {
    let throwError = false
    let called = false
    let result: ErrorHandlerResult | ErrorAction = { action: ErrorAction.Shutdown, handled: true }
    let clientOptions: lsclient.LanguageClientOptions = {
      synchronize: {},
      errorHandler: {
        error: () => {
          return result
        },
        closed: () => {
          called = true
          if (throwError) throw new Error('myerror')
          return CloseAction.DoNotRestart
        }
      },
      initializationOptions: { initEvent: true }
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    disposables.push(client)
    throwError = true
    await assert.rejects(async () => {
      await client.sendRequest('bad', CancellationToken.Cancelled)
    }, /cancelled/)
    await client.sendRequest('doExit')
    await client.start()
    await shared.waitValue(() => {
      return called
    }, true)
    await client.handleConnectionError(new Error('error'), { jsonrpc: '' }, 1)
    result = ErrorAction.Continue
    await client.handleConnectionError(new Error('error'), { jsonrpc: '' }, 1)
  })

  it('should handle message events', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {
      synchronize: {},
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    assert.strictEqual(client.hasPendingResponse, undefined)
    disposables.push(client)
    await client.start()
    await client.sendNotification('logMessage')
    await client.sendNotification('showMessage')
    let types = [MessageType.Error, MessageType.Warning, MessageType.Info, MessageType.Log]
    let times = 0
    let result = true
    const mockMessageFunctions = function(): Disposable {
      let names = ['showErrorMessage', 'showWarningMessage', 'showInformationMessage']
      let fns: Function[] = []
      for (let name of names) {
        let spy = t.mock.method(window as any, name, () => {
          times++
          return Promise.resolve(result)
        })
        fns.push(() => {
        })
      }
      return Disposable.create(() => {
        for (let fn of fns) {
          fn()
        }
      })
    }
    disposables.push(mockMessageFunctions())
    for (const t of types) {
      await client.sendNotification('requestMessage', { type: t })
    }
    await shared.waitValue(() => {
      return times >= 3
    }, true)
    let filename = path.join(os.tmpdir(), crypto.randomUUID())
    let uri = URI.file(filename)
    fs.writeFileSync(filename, 'foo', 'utf8')
    let spy = t.mock.method(workspace, 'openResource', () => {
      return Promise.resolve()
    })
    let called = false
    let s = t.mock.method(window, 'selectRange', () => {
      called = true
      return Promise.reject(new Error('failed'))
    })
    await client.sendNotification('showDocument', { external: true, uri: 'lsptest:///1' })
    await client.sendNotification('showDocument', { uri: 'lsptest:///1', takeFocus: false })
    await client.sendNotification('showDocument', { uri: uri.toString() })
    await client.sendNotification('showDocument', { uri: uri.toString(), selection: Range.create(0, 0, 1, 0) })
    await shared.waitValue(() => called, true)
    fs.unlinkSync(filename)
    await shared.waitValue(() => {
      return client.hasPendingResponse
    }, false)
  })

  it('should invoke showDocument middleware', async t => {
    let called = false
    let clientOptions: lsclient.LanguageClientOptions = {
      synchronize: {},
      middleware: {
        window: {
          showDocument: async (params, token, next) => {
            called = true
            let res = await next(params, token)
            return res as any
          }
        }
      }
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    let uri = URI.file(import.meta.filename)
    await client.start()
    await client.sendNotification('showDocument', { uri: uri.toString() })
    await shared.waitValue(() => called, true)
    await client.stop()
  })
})

describe('Client integration', () => {
  it('should initialize from function', async t => {
    async function testServer(serverOptions: lsclient.ServerOptions) {
      let clientOptions: lsclient.LanguageClientOptions = {}
      let client = new lsclient.LanguageClient('HTML', serverOptions, clientOptions)
      await client.start()
      await client.dispose()
      void client.dispose()
    }
    await testServer(() => {
      let module = path.join(import.meta.dirname, './server/eventServer.js')
      let sp = cp.fork(module, ['--node-ipc'], { cwd: process.cwd() })
      return Promise.resolve({ reader: new IPCMessageReader(sp), writer: new IPCMessageWriter(sp) })
    })
    await testServer(() => {
      let module = path.join(import.meta.dirname, './server/eventServer.js')
      let sp = cp.fork(module, ['--stdio'], {
        cwd: process.cwd(),
        execArgv: [],
        silent: true,
      })
      return Promise.resolve({ reader: sp.stdout, writer: sp.stdin })
    })
    await testServer(() => {
      let module = path.join(import.meta.dirname, './server/eventServer.js')
      let sp = cp.fork(module, ['--stdio'], {
        cwd: process.cwd(),
        execArgv: [],
        silent: true,
      })
      return Promise.resolve({ process: sp, detached: false })
    })
    await testServer(() => {
      let module = path.join(import.meta.dirname, './server/eventServer.js')
      let sp = cp.fork(module, ['--stdio'], {
        cwd: process.cwd(),
        execArgv: [],
        silent: true,
      })
      return Promise.resolve(sp)
    })
  })

  it('should initialize use IPC channel', async t => {
    shared.updateConfiguration('css.trace.server.verbosity', 'verbose', disposables)
    shared.updateConfiguration('css.trace.server.format', 'json', disposables)
    let uri = URI.file(import.meta.filename)
    await shared.edit(path.join(os.tmpdir(), crypto.randomUUID()))
    await workspace.openResource(uri.toString())
    assert.equal(await workspace.documentsManager.getCurrentUri(), uri.toString())
    let serverModule = path.join(import.meta.dirname, './server/testInitializeResult.js')
    let serverOptions: lsclient.ServerOptions = {
      run: { module: serverModule, transport: lsclient.TransportKind.ipc },
      debug: { module: serverModule, transport: lsclient.TransportKind.ipc, options: { execArgv: [] } }
    }
    let clientOptions: lsclient.LanguageClientOptions = {
      rootPatterns: ['.vim'],
      requireRootPattern: true,
      documentSelector: ['css'],
      synchronize: {}, initializationOptions: {},
      middleware: {
        handleDiagnostics: (uri, diagnostics, next) => {
          assert.equal(uri, "uri:/test.ts")
          assert.ok(Array.isArray(diagnostics))
          assert.equal(diagnostics.length, 0)
          next(uri, diagnostics)
        }
      }
    }
    let client = new lsclient.LanguageClient('css', 'Test Language Server', serverOptions, clientOptions, true)
    assert.ok(client.isInDebugMode)
    await client.start()
    await shared.waitValue(() => client.diagnostics.has('uri:/test.ts'), true)
    await client.restart()
    assert.deepEqual(client.initializeResult.customResults, { hello: 'world' })
    await client.stop()
    await assert.rejects(async () => {
      let options: any = {}
      let client = new lsclient.LanguageClient('css', 'Test Language Server', options, clientOptions)
      await client.start()
    }, /Unsupported/)
    await assert.rejects(async () => {
      let options: lsclient.ServerOptions = { command: 'node', transport: lsclient.TransportKind.ipc }
      let client = new lsclient.LanguageClient('css', 'Test Language Server', options, clientOptions)
      await client.start()
    }, /not supported/)
    await assert.rejects(async () => {
      let opts: any = { stdio: 'ignore' }
      let options: lsclient.ServerOptions = { module: serverModule, transport: lsclient.TransportKind.ipc, options: opts }
      let client = new lsclient.LanguageClient('css', 'Test Language Server', options, clientOptions)
      await client.start()
    }, /without stdio/)
  })

  it('should initialize use stdio', async t => {
    shared.updateConfiguration('css.trace.server.verbosity', 'verbose', disposables)
    shared.updateConfiguration('css.trace.server.format', 'text', disposables)
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      module: serverModule,
      transport: lsclient.TransportKind.stdio
    }
    let client = await testLanguageServer(serverOptions, {
      workspaceFolder: { name: 'test', uri: URI.file(import.meta.dirname).toString() },
      outputChannel: window.createOutputChannel('test'),
      traceOutputChannel: window.createOutputChannel('test-trace'),
      markdown: {},
      disabledFeatures: ['pullDiagnostic'],
      revealOutputChannelOn: lsclient.RevealOutputChannelOn.Info,
      outputChannelName: 'custom',
      connectionOptions: {
        cancellationStrategy: { sender: {} } as any,
        maxRestartCount: 10,
      },
      stdioEncoding: 'utf8',
      errorHandler: {
        error: () => {
          return lsclient.ErrorAction.Continue
        },
        closed: () => {
          return { action: CloseAction.DoNotRestart, handled: true }
        }
      },
      progressOnInitialization: true,
      disableMarkdown: true,
      disableDiagnostics: true
    })
    assert.deepStrictEqual(client.supportedMarkupKind, [MarkupKind.PlainText])
    assert.strictEqual(client.name, 'Test Language Server')
    assert.strictEqual(client.diagnostics, undefined)
    assert.notStrictEqual(client.traceOutputChannel, undefined)
    client.traceMessage('message')
    client.traceMessage('message', {})
    client.trace = Trace.Verbose
    let d = client.start()
    let token = CancellationToken.Cancelled
    let sp: ChildProcess = client['_serverProcess']
    assert.strictEqual(sp instanceof ChildProcess, true)
    sp.stdout.emit('error', new Error('my error'))
    client.handleFailedRequest(DidCreateFilesNotification.type, token, undefined, '')
    await assert.rejects(async () => {
      let error = new ResponseError(LSPErrorCodes.RequestCancelled, 'request cancelled')
      client.handleFailedRequest(DidCreateFilesNotification.type, undefined, error, '')
    }, CancellationError)
    await assert.rejects(async () => {
      let error = new ResponseError(LSPErrorCodes.RequestCancelled, 'request cancelled', 'cancelled')
      client.handleFailedRequest(DidCreateFilesNotification.type, undefined, error, '')
    }, LSPCancellationError)
    await assert.rejects(async () => {
      let error = new Error('failed')
      client.handleFailedRequest(DidCreateFilesNotification.type, undefined, error, '')
    }, Error)
    let error = new ResponseError(LSPErrorCodes.ContentModified, 'content changed')
    client.handleFailedRequest(DidCreateFilesNotification.type, undefined, error, '')
    error = new ResponseError(ErrorCodes.PendingResponseRejected, '')
    client.handleFailedRequest(DidCreateFilesNotification.type, undefined, error, '')
    await assert.rejects(async () => {
      let error = new ResponseError(LSPErrorCodes.ContentModified, 'content changed')
      client.handleFailedRequest(InlayHintRequest.type, undefined, error, '')
    }, CancellationError)
    await client.stop()
    client.info('message', new Error('my error'), true)
    client.warn('message', 'error', true)
    client.warn('message', 0, true)
    client.logFailedRequest({ method: 'method' }, new Error('error'))
    let err = new ResponseError(LSPErrorCodes.RequestCancelled, 'response error')
    client.logFailedRequest('', err)
    assert.strictEqual(client.diagnostics, undefined)
    await client.handleConnectionError(new Error('test'), undefined, 0)
    d.dispose()
  })

  it('should initialize use pipe', async t => {
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      module: serverModule,
      transport: lsclient.TransportKind.pipe
    }
    let client = await testLanguageServer(serverOptions, {
      ignoredRootPaths: [workspace.root]
    })
    assert.notStrictEqual(client.serviceState, undefined)
    await client.stop()
    await assert.rejects(async () => {
      let option: lsclient.ServerOptions = {
        command: 'foobar',
        options: { shell: false },
        transport: lsclient.TransportKind.pipe
      }
      await testLanguageServer(option, {})
    }, /ENOENT/)
  })

  it('should initialize use socket', async t => {
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      module: serverModule,
      options: { env: { NODE_SOCKET_TEST: 1 } },
      transport: {
        kind: lsclient.TransportKind.socket,
        port: 8088
      }
    }
    let client = await testLanguageServer(serverOptions)
    await client.stop()
    let option: lsclient.ServerOptions = {
      command: 'node',
      args: [serverModule],
      transport: {
        kind: lsclient.TransportKind.socket,
        port: 9088
      }
    }
    client = await testLanguageServer(option, {})
    await client.sendNotification('printMessage')
    await shared.waitValue(() => {
      return client.outputChannel.content.match('Stderr') != null
    }, true)
    // avoid pending response error
    await shared.wait(50)
    await client.stop()
    await assert.rejects(async () => {
      let option: lsclient.ServerOptions = {
        command: 'foobar',
        options: { shell: false },
        transport: {
          kind: lsclient.TransportKind.socket,
          port: 9998
        }
      }
      await testLanguageServer(option, {})
    }, /ENOENT/)
  })

  it('should choose the Windows shell after expanding the server command', async t => {
    t.mock.property(process, 'platform', 'win32')
    const exe = 'C:/My Tools/server.EXE'
    t.mock.method(workspace, 'expand', (s: string) => s === '${server}' ? exe : s)
    const stop = new Error('captured spawn')
    const spawn = t.mock.method(cp, 'spawn', () => { throw stop })
    async function launch(command: string, args: string[], shell?: boolean | string) {
      const options = getSpawnOptions({ shell, filetypes: [] })
      const client = new lsclient.LanguageClient('css', 'Test', { command, args, options }, {})
      try {
        await assert.rejects(client['createMessageTransports']('utf8'), stop)
        const [file, argv, opts] = spawn.mock.calls.at(-1).arguments
        return [file, argv, opts.shell]
      } finally {
        await client.dispose()
      }
    }

    const args = ['a b', '', '-DNAME="Test"']
    assert.deepStrictEqual(await launch('${server}', args), [exe, args, false])
    assert.deepStrictEqual(await launch('server.com', args), ['server.com', args, false])
    assert.deepStrictEqual(await launch('node', args, false), ['node', args, false])
    assert.deepStrictEqual(await launch(exe, [], true), ['"' + exe + '"', [], true])
    assert.deepStrictEqual(await launch('node', ['C:/My Tools/server.js']), ['node "C:/My Tools/server.js"', [], true])
    assert.deepStrictEqual(await launch('C:/My Tools/server.bat', ['C:\\A B\\', '']), [
      '"C:/My Tools/server.bat" "C:\\A B\\\\" ""', [], true
    ])
    assert.deepStrictEqual(await launch('s.cmd', ['--config="a b"'], 'C:/Tools/cmd.exe'), [
      's.cmd --config="a b"', [], 'C:\\Tools\\cmd.exe'
    ])
  })

  it('should preserve spaces in the executable path and server arguments', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc server '))
    const bin = path.join(dir, 'bin')
    const server = path.join(import.meta.dirname, 'server/eventServer.js')
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.symlinkSync(path.dirname(process.execPath), bin, 'junction')
    const command = path.join(bin, path.basename(process.execPath))
    const args = ['a b', '--config=C:/A B/file', '', '-DNAME="Test"']
    const client = await testLanguageServer({ command, args: [server, ...args], transport: lsclient.TransportKind.stdio })
    try {
      assert.deepStrictEqual(await client.sendRequest('argv'), [...args, '--stdio'])
    } finally {
      await client.dispose()
    }
  })

  it('should preserve arguments passed through a Windows batch server', async t => {
    if (process.platform !== 'win32') return t.skip('requires cmd.exe')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc server '))
    const command = path.join(dir, 'server.cmd')
    const server = path.join(import.meta.dirname, 'server/eventServer.js')
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.writeFileSync(command, `@"${process.execPath}" %*\r\n`)
    const args = ['C:\\A B\\', '', '--config=C:/A B/config.json']
    const client = await testLanguageServer({ command, args: [server, ...args], transport: lsclient.TransportKind.stdio })
    try {
      assert.deepStrictEqual(await client.sendRequest('argv'), [...args, '--stdio'])
    } finally {
      await client.dispose()
    }
  })

  it('should initialize as command', async t => {
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      command: 'node',
      args: [serverModule, '--stdio']
    }
    let client = await testLanguageServer(serverOptions)
    await client.stop()
  })

  it('should register features', async t => {
    let features: StaticFeature[] = []
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let clientOptions: lsclient.LanguageClientOptions = {
      documentSelector: ['css'],
      initializationOptions: {}
    }
    let client = new lsclient.LanguageClient('css', 'Test Language Server', serverOptions, clientOptions)
    let called = false
    class SimpleStaticFeature implements StaticFeature {
      public method = 'method'
      public fillClientCapabilities(capabilities): void {
        // Optionally add capabilities your feature supports
        capabilities.experimental = capabilities.experimental || {}
        capabilities.experimental.simpleStaticFeature = true
      }
      public preInitialize(): void {
        called = true
      }
      public initialize(): void {
      }
      public getState(): FeatureState {
        return { kind: 'static' }
      }
      public dispose(): void {
      }
    }
    features.push(new SimpleStaticFeature())
    client.registerFeatures(features)
    await client.start()
    assert.strictEqual(called, true)
    await client.stop()
  })

  it('should not throw as command', async t => {
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      command: 'not_exists',
      options: { shell: false },
      args: [serverModule, '--stdio']
    }
    let clientOptions: lsclient.LanguageClientOptions = {
      documentSelector: ['css'],
      initializationOptions: {}
    }
    let client = new lsclient.LanguageClient('css', 'Test Language Server', serverOptions, clientOptions)
    await assert.rejects(async () => {
      await client.start()
    }, /failed/)
    await assert.rejects(client['$start'](), /failed/)
  })

  it('should logMessage', async t => {
    let output = ''
    let outputChannel = {
      name: 'empty',
      content: '',
      append: (value: string) => {
        output += value
      },
      appendLine: (value: string) => {
        output += value + '\n'
      },
      clear: () => {},
      show: () => {},
      hide: () => {},
      dispose: () => {}
    }
    shared.updateConfiguration('css.trace.server.verbosity', 'verbose', disposables)
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = await testLanguageServer(serverOptions, {
      outputChannel,
      initializationOptions: { trace: true }
    })
    await shared.waitValue(() => output.includes('verbose info'), true)
    await client.stop()
  })

  it('should use console for messages', async t => {
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = await testLanguageServer(serverOptions)
    let fn = t.mock.fn()
    t.mock.method(console, 'log', () => {
      fn()
    })
    t.mock.method(console, 'error', () => {
      fn()
    })
    client.switchConsole()
    client.info('message', { info: 'info' })
    client.warn('message', { info: 'info' })
    client.error('message', { info: 'info' })
    client.info('message', { info: 'info' })
    client.switchConsole()
    await client.stop()
    assert.ok(fn.mock.calls.length > 0)
  })

  it('should check version on apply workspaceEdit', async t => {
    let uri = URI.file(import.meta.filename)
    await workspace.loadFile(uri.toString())
    let clientOptions: lsclient.LanguageClientOptions = {
      documentSelector: [{ scheme: 'file' }],
      initializationOptions: {},
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    let res
    client.onNotification('result', p => {
      res = p
    })
    let disposable = client.start()
    await disposable
    await client.sendNotification('edits')
    await shared.waitValue(() => {
      return res
    }, { applied: false })
    disposable.dispose()
    await client.stop()
  })

  it('should apply simple workspaceEdit', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {
      initializationOptions: {},
    }
    let serverOptions: lsclient.ServerOptions = inProcessEventServer()
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    let res
    client.onNotification('result', p => {
      res = p
    })
    await client.start()
    await client.sendNotification('simpleEdit')
    await shared.waitValue(() => {
      return res != null
    }, true)
    assert.deepStrictEqual(res, { applied: true })
    await client.stop()
  })

  it('should handle error on initialize', async t => {
    let client: lsclient.LanguageClient
    let progressOnInitialization = false
    async function startServer(handler: InitializationFailedHandler | undefined, key = 'throwError'): Promise<lsclient.LanguageClient> {
      let clientOptions: lsclient.LanguageClientOptions = {
        initializationFailedHandler: handler,
        progressOnInitialization,
        initializationOptions: {
          [key]: true
        },
        connectionOptions: {
          maxRestartCount: 1
        }
      }
      let serverOptions: lsclient.ServerOptions = inProcessEventServer()
      client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
      await client.start()
      return client
    }
    let messageReturn = {}
    let spy = t.mock.method(window, 'showErrorMessage', () => {
      return Promise.resolve(messageReturn as any)
    })
    let n = 0
    await assert.rejects(startServer(() => {
      n++
      return n == 1
    }), { code: 1, message: 'message' })
    await shared.waitValue(() => {
      return n
    }, 2)
    await shared.waitValue(() => client.state, lsclient.State.Stopped)
    await assert.rejects(startServer(undefined), { code: 1, message: 'message' })
    await shared.waitValue(() => client.state, lsclient.State.Stopped)

    await assert.rejects(startServer(undefined, 'normalThrow'), /normal throw error/)
    await shared.waitValue(() => client.state, lsclient.State.Stopped)
    progressOnInitialization = true
    await assert.rejects(async () => {
      client = await startServer(undefined, 'utf8')
    }, /Unsupported position encoding/)
    await shared.waitValue(() => client.state, lsclient.State.Stopped)
    await client.stop()
  })

  it('should attach extension name', async t => {
    let clientOptions: lsclient.LanguageClientOptions = {}
    let serverModule = path.join(import.meta.dirname, './server/eventServer.js')
    let serverOptions: lsclient.ServerOptions = {
      module: serverModule,
      transport: lsclient.TransportKind.ipc
    }
    let client = new lsclient.LanguageClient('html', 'Test Language Server', serverOptions, clientOptions)
    let registry = Registry.as<extension.IExtensionRegistry>(extension.Extensions.ExtensionContribution)
    let filepath = path.join(os.tmpdir(), 'single')
    registry.registerExtension('single', { name: 'single', directory: os.tmpdir(), filepath })
    client['stack'] = `\n\n${filepath}:1:1`
    let obj = {}
    client.attachExtensionName(obj)
    assert.strictEqual(typeof client.getExtensionName(), 'string')
    assert.strictEqual(obj['__extensionName'], 'single')
    registry.unregistExtension('single')
    await client.dispose()
  })

  describe('server start failure', () => {
    it('should reject start when a pipe server exits before connecting', async t => {
      let serverOptions: lsclient.ServerOptions = {
        module: path.join(import.meta.dirname, './server/exitServer.js'),
        transport: lsclient.TransportKind.pipe
      }
      let client = new lsclient.LanguageClient('pipe-exit', 'Test Language Server', serverOptions, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      await assert.rejects(client.start(), /exited/)
      await client.dispose()
    })

    it('should reject start when a socket server exits before connecting', async t => {
      let serverOptions: lsclient.ServerOptions = {
        command: 'node',
        args: ['-e', 'process.exit(1)', '--'],
        transport: {
          kind: lsclient.TransportKind.socket,
          port: 19381
        }
      }
      let client = new lsclient.LanguageClient('socket-exit', 'Test Language Server', serverOptions, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      await assert.rejects(client.start(), /exited/)
      await client.dispose()
    })

    it('should reject start when a pipe server never connects', async t => {
      let nativeSetTimeout = global.setTimeout
      let timerSpy = t.mock.method(global, 'setTimeout', ((callback, timeout, ...args) => {
        // Shorten only the test-mode CONNECT_TIMEOUT watchdog. The spawned
        // process intentionally never connects, so wall-clock time adds no
        // coverage here.
        return nativeSetTimeout(callback, timeout === 2000 ? 20 : timeout, ...args)
      }) as typeof setTimeout)
      let serverOptions: lsclient.ServerOptions = {
        command: 'node',
        args: ['-e', 'setInterval(() => {}, 1000)', '--'],
        transport: lsclient.TransportKind.pipe
      }
      let client = new lsclient.LanguageClient('pipe-timeout', 'Test Language Server', serverOptions, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      try {
        await assert.rejects(client.start(), /Timed out/)
      } finally {
        try {
          await client.dispose()
        } finally {
        }
      }
    })

    it('should reject start when module runtime is not found', async t => {
      let serverOptions: lsclient.ServerOptions = {
        module: path.join(import.meta.dirname, './server/testServer.js'),
        runtime: path.join(import.meta.dirname, './server/not-found-node'),
        transport: lsclient.TransportKind.stdio
      }
      let client = new lsclient.LanguageClient('bad-runtime', 'Test Language Server', serverOptions, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      await assert.rejects(client.start(), /ENOENT|spawn/)
      await client.dispose()
    })

    it('should reject start when command is not found', async t => {
      let serverOptions: lsclient.ServerOptions = {
        command: path.join(import.meta.dirname, './server/not-found-command'),
        options: { shell: false },
        args: ['--stdio'],
        transport: lsclient.TransportKind.stdio
      }
      let client = new lsclient.LanguageClient('bad-command', 'Test Language Server', serverOptions, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      await assert.rejects(client.start(), /ENOENT|spawn/)
      await client.dispose()
    })

    it('should still start a valid server after a failed start', async t => {
      let bad = new lsclient.LanguageClient('bad-runtime', 'Test Language Server', {
        module: path.join(import.meta.dirname, './server/testServer.js'),
        runtime: path.join(import.meta.dirname, './server/not-found-node'),
        transport: lsclient.TransportKind.stdio
      }, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      await assert.rejects(bad.start(), /ENOENT|spawn/)
      let good = new lsclient.LanguageClient('css', 'Test Language Server', {
        module: path.join(import.meta.dirname, './server/testServer.js'),
        transport: lsclient.TransportKind.stdio
      }, {
        documentSelector: ['css'],
        initializationOptions: {}
      })
      await good.start()
      assert.notStrictEqual(good.initializeResult, undefined)
      await good.dispose()
      await bad.dispose()
    })
  })
})
