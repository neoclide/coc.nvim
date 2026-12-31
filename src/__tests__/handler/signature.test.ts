import { getCurrentPlugin } from '../../attach'
import * as shared from '../sharedUtil'
import commands from '../../commands'
import events from '../../events'
import Signature from '../../handler/signature'
import languages from '../../languages'
import { disposeAll } from '../../util'
import workspace from '../../workspace'
import { Neovim } from '@chemzqm/neovim'
import { Disposable, ParameterInformation, Range, SignatureInformation } from 'vscode-languageserver-protocol'
import type SignatureType from '../../handler/signature'


let nvim: Neovim
let signature: SignatureType
let disposables: Disposable[] = []

before(async () => {
  nvim = workspace.nvim
  signature = getCurrentPlugin().getHandler().signature
})

afterEach(async () => {
  disposeAll(disposables)
  disposables = []
})

describe('signatureHelp', () => {

  describe('triggerSignatureHelp', () => {
    it('should show signature by api', async t => {
      let res = await signature.triggerSignatureHelp()
      assert.strictEqual(res, false)
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo()', 'my signature')],
            activeParameter: null,
            activeSignature: null
          }
        }
      }))
      await shared.createDocument()
      await nvim.input('foo')
      await commands.executeCommand('editor.action.triggerParameterHints')
      let win = await shared.getFloat()
      assert.notStrictEqual(win, undefined)
      let lines = await shared.getWinLines(win.id)
      assert.match(lines[2], new RegExp('my signature'))
    })

    it('should load configuration', async t => {
      await nvim.command(`edit +setl\\ buftype=nofile tree`)
      signature.loadConfiguration()
    })

    it('should use 0 when activeParameter is undefined', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo(a)', 'my signature', { label: 'a' })],
            activeParameter: undefined,
            activeSignature: null
          }
        }
      }, []))
      await shared.createDocument()
      await nvim.input('foo')
      await shared.doAction('showSignatureHelp')
      await signature.triggerSignatureHelp()
      let win = await shared.getFloat()
      assert.notStrictEqual(win, undefined)
      let buf = await win.buffer
      let hls = await buf.getHighlights(-1 as any)
      assert.strictEqual(hls.length, 2)
      assert.strictEqual(hls[0].hlGroup, 'CocFloatActive')
    })

    it('should not highlight parameter when activeParameter is null', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo(a)', 'my signature', { label: 'a' })],
            activeParameter: null,
            activeSignature: null
          }
        }
      }, []))
      await shared.createDocument()
      await nvim.input('foo')
      await shared.doAction('showSignatureHelp')
      await signature.triggerSignatureHelp()
      let win = await shared.getFloat()
      assert.notStrictEqual(win, undefined)
      let buf = await win.buffer
      let hls = await buf.getHighlights(-1 as any)
      assert.strictEqual(hls.some(h => h.hlGroup === 'CocFloatActive'), false)
    })

    it('should not highlight parameter when signature activeParameter is null', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [{
              label: 'foo(a)',
              documentation: 'my signature',
              parameters: [{ label: 'a' }],
              activeParameter: null
            }],
            activeParameter: 0,
            activeSignature: null
          }
        }
      }, []))
      await shared.createDocument()
      await nvim.input('foo')
      await shared.doAction('showSignatureHelp')
      await signature.triggerSignatureHelp()
      let win = await shared.getFloat()
      assert.notStrictEqual(win, undefined)
      let buf = await win.buffer
      let hls = await buf.getHighlights(-1 as any)
      assert.strictEqual(hls.some(h => h.hlGroup === 'CocFloatActive'), false)
    })

    it('should trigger by space', async t => {
      let promise = new Promise(resolve => {
        disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
          provideSignatureHelp: (_doc, _position) => {
            resolve(undefined)
            return {
              signatures: [SignatureInformation.create('foo()', 'my signature')],
              activeParameter: null,
              activeSignature: null
            }
          }
        }, [' ']))
      })
      await shared.createDocument()
      await nvim.input('i')
      await shared.wait(30)
      await nvim.input(' ')
      await promise
    })

    it('should show signature help with param label as string', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [
              SignatureInformation.create('foo()', 'my signature'),
              SignatureInformation.create('foo', 'my signature', ParameterInformation.create('a', 'description')),
            ],
            activeParameter: 0,
            activeSignature: 1
          }
        }
      }, []))
      await shared.createDocument()
      await nvim.input('foo')
      await signature.triggerSignatureHelp()
      let win = await shared.getFloat()
      assert.notStrictEqual(win, undefined)
      let lines = await shared.getWinLines(win.id)
      assert.match(lines.join('\n'), /description/)
    })
  })

  describe('events', () => {
    function registProvider(): void {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo(x, y)', 'my signature')],
            activeParameter: 0,
            activeSignature: 0
          }
        }
      }, ['(', ',']))
    }

    it('should trigger signature help on TextInsert', async t => {
      registProvider()
      await shared.createDocument()
      await nvim.input('ifoo')
      await nvim.input('(')
      await shared.waitValue(async () => {
        let win = await shared.getFloat()
        return win != null
      }, true)
      let win = await shared.getFloat()
      let lines = await shared.getWinLines(win.id)
      assert.match(lines[2], new RegExp('my signature'))
    })

    it('should trigger signature help on PlaceholderJump', async t => {
      let called = 0
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          called += 1
          return {
            signatures: [SignatureInformation.create('foo(x, y)', 'my signature')],
            activeParameter: 0,
            activeSignature: 0
          }
        }
      }, ['(', ',']))
      let doc = await shared.createDocument()
      Object.assign((workspace as any)._env, { jumpAutocmd: true })
      await events.fire('PlaceholderJump', [doc.bufnr, { charbefore: ' ', range: Range.create(0, 0, 0, 0) }])
      Object.assign((workspace as any)._env, { jumpAutocmd: false })
      await events.fire('PlaceholderJump', [doc.bufnr, { charbefore: '', range: Range.create(0, 0, 0, 0) }])
      await events.fire('PlaceholderJump', [doc.bufnr + 1, { charbefore: '(', range: Range.create(0, 0, 0, 0) }])
      assert.strictEqual(called, 0)
      await nvim.input('ifoo(b)')
      await events.fire('PlaceholderJump', [doc.bufnr, { charbefore: '(', range: Range.create(0, 5, 0, 6) }])
      assert.strictEqual(called, 1)
    })

    it('should cancel trigger on InsertLeave', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: async (_doc, _position, token) => {
          return new Promise(resolve => {
            let timer = setTimeout(() => {
              resolve({
                signatures: [SignatureInformation.create('foo()', 'my signature')],
                activeParameter: null,
                activeSignature: null
              })
            }, 1000)
            token.onCancellationRequested(() => {
              clearTimeout(timer)
              resolve(undefined)
            })
          })
        }
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('foo')
      let p = signature.triggerSignatureHelp()
      await shared.wait(20)
      await nvim.command('stopinsert')
      await nvim.call('feedkeys', [String.fromCharCode(27), 'in'])
      let res = await p
      assert.strictEqual(res, false)
    })

    it('should not close signature on type', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo()', 'my signature')],
            activeParameter: null,
            activeSignature: null
          }
        }
      }, ['( ,']))
      let doc = await shared.createDocument()
      await nvim.input('foo(')
      await doc.synchronize()
      await nvim.input('bar')
      await doc.synchronize()
      await shared.waitFloat()
      let win = await shared.getFloat()
      let lines = await shared.getWinLines(win.id)
      assert.match(lines[2], new RegExp('my signature'))
    })

    it('should close signature float when empty signatures returned', async t => {
      let empty = false
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          if (empty) return undefined
          return {
            signatures: [SignatureInformation.create('foo()', 'my signature')],
            activeParameter: null,
            activeSignature: null
          }
        }
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('foo(')
      let winid = await shared.waitFloat()
      let win = nvim.createWindow(winid)
      empty = true
      await signature.triggerSignatureHelp()
      await shared.waitValue(() => nvim.call('coc#float#valid', [win.id]), 0)
      let res = await nvim.call('coc#float#valid', [win.id])
      assert.strictEqual(res, 0)
    })

    it('should close float on cursor moved', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo()', 'my signature')],
            activeParameter: null,
            activeSignature: null
          }
        }
      }, ['(', ',']))
      const show = async () => {
        await shared.createDocument()
        await nvim.input('i')
        await nvim.call('append', [1, 'bar'])
        await nvim.input('(')
        await shared.waitValue(async () => {
          let win = await shared.getFloat()
          return win != null
        }, true)
      }
      await show()
      await nvim.call('cursor', [2, 1])
      await shared.waitValue(async () => {
        let win = await shared.getFloat()
        return win == null
      }, true)
      await nvim.input('<esc>')
      await show()
      await nvim.input(')')
      await shared.waitValue(async () => {
        let win = await shared.getFloat()
        return win == null
      }, true)
    })
  })

  describe('float window', () => {
    it('should align signature window to top', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo()', 'my signature')],
            activeParameter: null,
            activeSignature: null
          }
        }
      }, ['(', ',']))
      await shared.createDocument()
      let buf = await nvim.buffer
      await buf.setLines(['', '', '', '', ''], { start: 0, end: -1, strictIndexing: true })
      await nvim.call('cursor', [5, 1])
      await nvim.input('foo(')
      let winid = await shared.waitFloat()
      let win = nvim.createWindow(winid)
      let lines = await shared.getWinLines(win.id)
      assert.match(lines[2], new RegExp('my signature'))
      let res = await nvim.call('GetFloatCursorRelative', [win.id]) as any
      assert.ok(res.row < 0)
    })

    it('should show parameter docs', async t => {
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo(a, b)', 'my signature',
              ParameterInformation.create('a', 'foo'),
              ParameterInformation.create([7, 8], 'bar'))],
            activeParameter: 1,
            activeSignature: null
          }
        }
      }, ['(', ',']))
      await shared.createDocument()
      let buf = await nvim.buffer
      await buf.setLines(['', '', '', '', ''], { start: 0, end: -1, strictIndexing: true })
      await nvim.call('cursor', [5, 1])
      await nvim.input('foo(a,')
      let winid = await shared.waitFloat()
      let win = nvim.createWindow(winid)
      let lines = await shared.getWinLines(win.id)
      assert.match(lines.join('\n'), new RegExp('bar'))
    })
  })

  describe('configurations', () => {
    let { configurations } = workspace
    afterEach(() => {
      configurations.updateMemoryConfig({
        'signature.target': 'float',
        'signature.hideOnTextChange': false,
        'signature.enable': true,
        'signature.triggerSignatureWait': 500
      })
    })

    it('should cancel signature on timeout', async t => {
      configurations.updateMemoryConfig({ 'signature.triggerSignatureWait': 50 })
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position, token) => {
          return new Promise(resolve => {
            token.onCancellationRequested(() => {
              clearTimeout(timer)
              resolve(undefined)
            })
            let timer = setTimeout(() => {
              resolve({
                signatures: [SignatureInformation.create('foo()', 'my signature')],
                activeParameter: null,
                activeSignature: null
              })
            }, 200)
          })
        }
      }, ['(', ',']))
      await shared.createDocument()
      await signature.triggerSignatureHelp()
      let win = await shared.getFloat()
      assert.strictEqual(win, undefined)
      configurations.updateMemoryConfig({ 'signature.triggerSignatureWait': 100 })
    })

    it('should hide signature window on text change', async t => {
      configurations.updateMemoryConfig({ 'signature.hideOnTextChange': true })
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          let s = SignatureInformation.create('foo()', 'my signature')
          s.parameters = undefined
          return {
            signatures: [s],
            activeParameter: 0,
            activeSignature: null
          }
        }
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('ifoo(')
      let winid = await shared.waitFloat()
      await nvim.input('x')
      await shared.waitValue(() => nvim.call('coc#float#valid', [winid]), 0)
      let res = await nvim.call('coc#float#valid', [winid])
      assert.strictEqual(res, 0)
      configurations.updateMemoryConfig({ 'signature.hideOnTextChange': false })
    })

    it('should disable signature help trigger', async t => {
      configurations.updateMemoryConfig({ 'signature.enable': false })
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo()', 'my signature')],
            activeParameter: null,
            activeSignature: null
          }
        }
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('foo')
      await nvim.input('(')
      await shared.wait(30)
      let win = await shared.getFloat()
      assert.strictEqual(win, undefined)
    })

    it('should refresh a manually opened signature while automatic show is disabled', async t => {
      configurations.updateMemoryConfig({ 'signature.enable': false })
      let requests = 0
      let finishRequest: (() => void) | undefined
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (document, position) => {
          requests++
          let prefix = document.getText(Range.create(position.line, 0, position.line, position.character))
          let result = {
            signatures: [SignatureInformation.create('foo(a, b)', undefined,
              ParameterInformation.create('a', 'first parameter'),
              ParameterInformation.create('b', 'second parameter'))],
            activeParameter: prefix.includes(',') ? 1 : 0,
            activeSignature: 0
          }
          if (prefix.endsWith('slow,')) {
            return new Promise(resolve => {
              finishRequest = () => resolve(result)
            })
          }
          return result
        }
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('<Esc>')
      let buf = await nvim.buffer
      await buf.setLines(['', '', '', ''], { start: 0, end: -1, strictIndexing: true })
      await nvim.call('cursor', [4, 1])
      await nvim.input('ifoo(')
      await shared.waitValue(() => nvim.call('getline', ['.']), 'foo(')
      await shared.wait(50)
      assert.strictEqual(requests, 0)
      assert.strictEqual(await shared.getFloat(), undefined)

      await shared.doAction('showSignatureHelp')
      let winid = await shared.waitFloat()
      assert.match((await shared.getWinLines(winid)).join('\n'), /first parameter/)
      assert.strictEqual(requests, 1)

      await nvim.input('a,')
      await shared.waitValue(async () => {
        let win = await shared.getFloat()
        return win ? (await shared.getWinLines(win.id)).join('\n').includes('second parameter') : false
      }, true)
      assert.strictEqual(requests, 2)

      await nvim.call('coc#float#close_all')
      await nvim.input('b,')
      await shared.waitValue(() => nvim.call('getline', ['.']), 'foo(a,b,')
      await shared.wait(50)
      assert.strictEqual(requests, 2)
      assert.strictEqual(await shared.getFloat(), undefined)

      await shared.doAction('showSignatureHelp')
      await shared.waitFloat()
      await nvim.input('slow,')
      await shared.waitValue(() => finishRequest != null, true)
      await nvim.call('coc#float#close_all')
      finishRequest!()
      await shared.wait(50)
      assert.strictEqual(await shared.getFloat(), undefined)
    })

    it('should not recreate a signature closed inside the refresh call', async t => {
      configurations.updateMemoryConfig({ 'signature.enable': false })
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: () => ({
          signatures: [SignatureInformation.create('foo(a, b)')]
        })
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('<Esc>ifoo(')
      await shared.waitValue(() => nvim.call('getline', ['.']), 'foo(')
      await shared.doAction('showSignatureHelp')
      let winid = await shared.waitFloat()
      await nvim.exec(`
        function! CocTestCloseBeforeSignatureUpdate(winid, bufnr, lines, config) abort
          let g:coc_test_closed_signature = coc#float#valid(a:winid)
          call coc#float#close(a:winid)
          return coc#dialog#create_cursor_float(a:winid, a:bufnr, a:lines, a:config)
        endfunction
      `)
      let call = nvim.call.bind(nvim)
      let refresh: Promise<unknown> | undefined
      t.mock.method(nvim, 'call', (name: string, args: unknown[], notify?: boolean) => {
        if (name === 'coc#dialog#create_cursor_float' && args[0] === winid) {
          refresh = call('CocTestCloseBeforeSignatureUpdate', args)
          return refresh
        }
        return notify ? call(name, args, true) : call(name, args)
      })
      try {
        await nvim.input('value,')
        await shared.waitValue(() => refresh != null, true)
        await refresh
        assert.strictEqual(await nvim.getVar('coc_test_closed_signature'), 1)
        assert.strictEqual(await shared.getFloat(), undefined)
      } finally {
        await nvim.command('delfunction CocTestCloseBeforeSignatureUpdate | unlet! g:coc_test_closed_signature')
      }
    })

    it('should only restore a signature hidden by the current completion popup', async t => {
      configurations.updateMemoryConfig({ 'signature.enable': false })
      let requests = 0
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: () => {
          requests++
          return { signatures: [SignatureInformation.create('foo(a, b)')] }
        }
      }, ['(', ',']))
      await shared.createDocument()
      await nvim.input('<Esc>')
      let buf = await nvim.buffer
      await buf.setLines(Array<string>(12).fill(''), { start: 0, end: -1, strictIndexing: true })
      await nvim.call('cursor', [8, 1])
      await nvim.input('ifoo(')
      await shared.waitValue(() => nvim.call('getline', ['.']), 'foo(')
      let openSignature = async () => {
        await shared.doAction('showSignatureHelp')
        return await shared.waitFloat()
      }
      let overlapSignature = () => events.fire('MenuPopupChanged', [{ row: 2 }, 7])
      let original = await openSignature()
      assert.strictEqual(requests, 1)
      await nvim.input('<Esc>')
      await shared.waitValue(() => nvim.call('coc#float#valid', [original]), 0)
      await nvim.input('a')
      await shared.waitValue(() => nvim.call('mode'), 'i')
      await overlapSignature()
      await shared.wait(30)
      assert.strictEqual(requests, 1)
      assert.strictEqual(await shared.getFloat(), undefined)

      await openSignature()
      await nvim.call('coc#float#close_all')
      await overlapSignature()
      await shared.wait(30)
      assert.strictEqual(requests, 2)
      assert.strictEqual(await shared.getFloat(), undefined)

      if (await nvim.call('has', ['nvim-0.10'])) {
        let hidden = await openSignature()
        let requestsBeforeMenu = requests
        await nvim.call('nvim_win_set_config', [hidden, { hide: true }])
        await overlapSignature()
        assert.strictEqual(requests, requestsBeforeMenu)
        assert.strictEqual(await nvim.call('coc#float#valid', [hidden]), 0)
      }

      original = await openSignature()
      let requestsAfterRestore = requests + 1
      await overlapSignature()
      assert.strictEqual(requests, requestsAfterRestore)
      assert.notStrictEqual(await shared.waitFloat(), original)

      configurations.updateMemoryConfig({ 'signature.hideOnTextChange': true })
      await overlapSignature()
      assert.strictEqual(requests, requestsAfterRestore)
      assert.strictEqual(await shared.getFloat(), undefined)
    })

    it('should echo simple signature help', async t => {
      let idx = 0
      let activeSignature = null
      configurations.updateMemoryConfig({ 'signature.target': 'echo' })
      disposables.push(languages.registerSignatureHelpProvider([{ scheme: 'file' }], {
        provideSignatureHelp: (_doc, _position) => {
          return {
            signatures: [SignatureInformation.create('foo(a, b)', 'my signature',
              ParameterInformation.create('a', 'foo'),
              ParameterInformation.create([7, 8], 'bar')),
            SignatureInformation.create('a'.repeat(workspace.env.columns + 10))
            ],
            activeParameter: idx,
            activeSignature
          }
        }
      }, []))
      await shared.createDocument()
      await nvim.input('foo(')
      await signature.triggerSignatureHelp()
      await shared.waitValue(async () => /\(a, b\)/.test(await shared.getCmdline()), true)
      await nvim.input('a,')
      idx = 1
      await signature.triggerSignatureHelp()
      await shared.waitValue(async () => /foo\(a, b\)/.test(await shared.getCmdline()), true)
      activeSignature = 1
      await signature.triggerSignatureHelp()
      await shared.waitValue(async () => (await shared.getCmdline()).includes('aaaaaa'), true)
    })

    it('should echo signature without match', async t => {
      let signatureHelp = {
        signatures: [SignatureInformation.create('foo(a, b)', 'my signature',
          ParameterInformation.create('c', 'foo'),
          ParameterInformation.create([7, 8], 'bar')),
        SignatureInformation.create('a'.repeat(workspace.env.columns + 10))
        ],
        activeParameter: 0,
        activeSignature: null
      }
      signature.echoSignature(signatureHelp)
      await shared.wait(20)
      let line = await shared.getCmdline()
      assert.match(line, new RegExp('foo'))
      signatureHelp.signatures[0].parameters = undefined
      signature.echoSignature(signatureHelp)
    })
  })
})
