import workspace from '../../workspace'
import * as shared from '../sharedUtil'
import { Neovim } from '@chemzqm/neovim'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { CancellationTokenSource, Disposable } from 'vscode-languageserver-protocol'
import events from '../../events'
import QuickPick from '../../model/quickpick'
import { QuickPickItem } from '../../types'
import { disposeAll } from '../../util'
import window from '../../window'
export type Item = QuickPickItem | string

let nvim: Neovim
let disposables: Disposable[] = []
let ns: number
before(async () => {
  nvim = workspace.nvim
  ns = await nvim.createNamespace('coc-input-box')
})

function historyFile(): string {
  return path.join(process.env.COC_DATA_HOME ?? os.tmpdir(), 'input_history')
}

afterEach(async () => {
  disposeAll(disposables)
  disposables = []
})

async function getTitleLine(): Promise<string> {
  let winids = await nvim.call('coc#float#get_float_win_list') as number[]
  let winid = Math.min(...winids)
  let id = await nvim.call('coc#float#get_related', [winid, 'border']) as number
  let win = nvim.createWindow(id)
  let buf = await win.buffer
  let lines = await buf.lines
  return lines[0]
}

describe('InputBox', () => {
  it('should request input', async t => {
    let winid = await nvim.call('win_getid')
    let p = window.requestInput('Name')
    await shared.waitFloat()
    await nvim.input('bar<enter>')
    let res = await p
    let curr = await nvim.call('win_getid')
    assert.strictEqual(curr, winid)
    assert.strictEqual(res, 'bar')
  })

  it('should use input method of vim', async t => {
    shared.updateConfiguration('coc.preferences.promptInput', false)
    let defaultValue = 'default'
    let p = window.requestInput('Name', defaultValue)
    await shared.wait(50)
    await nvim.input('<enter>')
    let res = await p
    assert.strictEqual(res, defaultValue)
  })

  it('should return empty string when input empty', async t => {
    let p = window.requestInput('Name')
    await shared.wait(30)
    await nvim.input('<enter>')
    let res = await p
    assert.strictEqual(res, '')
  })

  it('should emit change event', async t => {
    let input = await window.createInputBox('', '', {})
    disposables.push(input)
    let curr: string
    input.onDidChange(text => {
      curr = text
    })
    await nvim.input('abc')
    await shared.waitValue((() => {
      return curr
    }), 'abc')
    input.title = 'foo'
    assert.strictEqual(input.title, 'foo')
    input.loading = true
    assert.strictEqual(input.loading, true)
    input.borderhighlight = 'WarningMsg'
    assert.strictEqual(input.borderhighlight, 'WarningMsg')
  })

  it('should not check bufnr for events', async t => {
    let input = await window.createInputBox('', undefined, {})
    disposables.push(input)
    let bufnr = input.bufnr
    let called = false
    input.onDidChange(() => {
      called = true
    })
    await events.fire('BufWinLeave', [bufnr + 1])
    await events.fire('PromptInsert', ['', bufnr + 1])
    await events.fire('TextChangedI', [bufnr + 1, {
      lnum: 1,
      col: 1,
      line: '',
      changedtick: 0,
      pre: ''
    }])
    assert.strictEqual(called, false)
    assert.notStrictEqual(input.bufnr, undefined)
    assert.notStrictEqual(input.dimension, undefined)
  })

  it('should change input value', async t => {
    let input = await window.createInputBox('', undefined, {})
    disposables.push(input)
    let called = false
    input.onDidChange(() => {
      called = true
    })
    input.value = 'foo'
    await shared.waitValue(async () => {
      let lines = await nvim.call('getbufline', [input.bufnr, 1]) as string[]
      return lines[0]
    }, 'foo')
    assert.strictEqual(called, true)
    assert.strictEqual(input.value, 'foo')
  })

  it('should show and hide placeHolder', async t => {
    let input = await window.createInputBox('title', undefined, { placeHolder: 'placeHolder' })
    disposables.push(input)
    let buf = nvim.createBuffer(input.bufnr)
    let markers = await buf.getExtMarks(ns, 0, -1, { details: true })
    assert.strictEqual(markers.length, 1)
    let blocks = markers[0][3].virt_text
    assert.deepStrictEqual(blocks, [['placeHolder', 'CocInputBoxVirtualText']])
    await nvim.input('a')
    await shared.waitValue(async () => {
      let markers = await buf.getExtMarks(ns, 0, -1, { details: true })
      return markers.length
    }, 0)
  })

  it('should navigate persisted input history by <up> and <down>', async t => {
    fs.writeFileSync(historyFile(), 'newest\nolder\n')
    let input = await window.createInputBox('title', undefined, {})
    disposables.push(input)
    await nvim.input('<up>')
    await shared.waitValue(() => input.value, 'newest')
    await nvim.input('<up>')
    await shared.waitValue(() => input.value, 'older')
    // clamped at the oldest entry
    await nvim.input('<up>')
    await shared.wait(30)
    assert.strictEqual(input.value, 'older')
    await nvim.input('<down>')
    await shared.waitValue(() => input.value, 'newest')
    // moving past the newest entry restores the text typed before navigation
    await nvim.input('<down>')
    await shared.waitValue(() => input.value, '')
  })

  it('should keep quickpick navigation for <up> and <down> in list mode', async t => {
    fs.writeFileSync(historyFile(), 'newest\nolder\n')
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one' }, { label: 'two' }]
    disposables.push(quickpick)
    await quickpick.show()
    await nvim.input('<down>')
    await shared.waitValue(() => quickpick.currIndex, 1)
    await nvim.input('<up>')
    await shared.waitValue(() => quickpick.currIndex, 0)
    // the input value is unchanged by list navigation
    assert.strictEqual(quickpick.inputBox.value, '')
    await nvim.input('<esc>')
  })

  it('should persist confirmed input to history', async t => {
    // re-enable the float input: an earlier test switched it to vim's input()
    shared.updateConfiguration('coc.preferences.promptInput', true)
    let file = historyFile()
    fs.rmSync(file, { force: true })
    let p = window.requestInput('Name')
    await shared.waitFloat()
    await nvim.input('bar<enter>')
    let res = await p
    assert.strictEqual(res, 'bar')
    await shared.waitValue(() => {
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined
    }, 'bar\n')
  })

  it('should not persist cancelled or too short input', async t => {
    shared.updateConfiguration('coc.preferences.promptInput', true)
    let file = historyFile()
    fs.rmSync(file, { force: true })
    let p = window.requestInput('Name')
    await shared.waitFloat()
    await nvim.input('cancelled<esc>')
    let res = await p
    assert.strictEqual(res, null)
    p = window.requestInput('Name')
    await shared.waitFloat()
    await nvim.input('a<enter>')
    res = await p
    assert.strictEqual(res, 'a')
    await shared.wait(50)
    assert.ok(!fs.existsSync(file))
  })

  it('should ignore <up> when history is empty', async t => {
    fs.rmSync(historyFile(), { force: true })
    let input = await window.createInputBox('title', 'typed', {})
    disposables.push(input)
    await nvim.input('<up>')
    await shared.wait(30)
    assert.strictEqual(input.value, 'typed')
  })

  it('should ignore <down> before navigating back', async t => {
    fs.writeFileSync(historyFile(), 'newest\nolder\n')
    let input = await window.createInputBox('title', 'typed', {})
    disposables.push(input)
    await nvim.input('<down>')
    await shared.wait(30)
    assert.strictEqual(input.value, 'typed')
  })

  it('should swallow history save failures', async t => {
    shared.updateConfiguration('coc.preferences.promptInput', true)
    let file = historyFile()
    // block writes: the history file path is a directory
    fs.rmSync(file, { force: true })
    fs.mkdirSync(file)
    t.after(() => fs.rmSync(file, { force: true, recursive: true }))
    let p = window.requestInput('Name')
    await shared.waitFloat()
    await nvim.input('bar<enter>')
    let res = await p
    assert.strictEqual(res, 'bar')
    await shared.wait(50)
    assert.ok(fs.statSync(file).isDirectory())
  })
})

describe('QuickPick', () => {
  it('should not thrown when window not shown', async t => {
    let q = new QuickPick(nvim)
    q.items = undefined
    assert.strictEqual(q.winid, undefined)
    assert.deepStrictEqual(q.activeItems, [])
    q.title = 'title'
    assert.strictEqual(q.title, 'title')
    q.loading = true
    assert.strictEqual(q.loading, true)
    q.value = 'value'
    assert.strictEqual(q.value, 'value')
    assert.strictEqual(q.buffer, undefined)
    assert.strictEqual(q.currIndex, 0)
    q.setCursor(0)
    q.filterItems('a')
    q.showFilteredItems()
    q.toggePicked(0)
    q.dispose()
  })

  it('should show picker items on filter', async t => {
    let q = new QuickPick(nvim, {})
    q.items = [{
      label: 'foo',
      picked: true
    }, {
      label: 'bar',
      picked: true
    }, {
      label: 'asdf',
      picked: false
    }]
    q.canSelectMany = true
    await q.show()
    await nvim.input('f')
    await shared.waitValue(() => {
      return q.activeItems.length
    }, 2)
    assert.strictEqual(q.value, 'f')
    assert.strictEqual(q.selectedItems.length, 2)
    assert.notStrictEqual(q.inputBox, undefined)
    await nvim.input('<C-space>')
    await shared.waitValue(() => {
      return q.selectedItems.length
    }, 1)
    q.showFilteredItems()
    await events.fire('BufWinLeave', [q.buffer.id])
    q.dispose()
  })
})

describe('showQuickPick', () => {
  async function testQuickPick(items: Item[], canPickMany: boolean, cancel: boolean, res: any) {
    let p = window.showQuickPick(items, { canPickMany })
    await shared.waitFloat()
    await nvim.input('b')
    await nvim.input('<C-space>')
    await shared.wait(50)
    if (cancel) {
      await nvim.input('<esc>')
    } else {
      await nvim.input('<cr>')
    }
    let result = await p
    if (res == null) {
      assert.strictEqual(result, res)
    } else {
      assert.deepStrictEqual(res, res)
    }
  }

  it('should resolve for empty list', async t => {
    let res = await window.showQuickPick([], { title: 'title' })
    assert.strictEqual(res, undefined)
  })

  it('should close an open quick pick on cancellation and release the dialog lock', async () => {
    const source = new CancellationTokenSource()
    const pending = window.showQuickPick(['foo', 'bar'], {}, source.token)
    const win = nvim.createWindow(await shared.waitPromptWin())
    await shared.waitValue(async () => (await nvim.call('coc#float#get_float_win_list') as number[]).length, 2)
    source.cancel()
    await shared.waitValue(() => win.valid, false)
    assert.strictEqual(await pending, undefined)
    assert.strictEqual(await shared.getFloat(), undefined)
    const next = window.showQuickPick(['next'])
    await shared.waitPromptWin()
    await nvim.input('<cr>')
    assert.strictEqual(await next, 'next')
  })

  it('should resolve undefined when token cancelled', async t => {
    let tokenSource = new CancellationTokenSource()
    let token = tokenSource.token
    tokenSource.cancel()
    let res = await window.showQuickPick(['foo', 'bar'], undefined, token)
    assert.strictEqual(res, undefined)
    await shared.wait(20)
    tokenSource = new CancellationTokenSource()
    token = tokenSource.token
    let p = window.showQuickPick(['foo', 'bar'], undefined, token)
    tokenSource.cancel()
    res = await p
    assert.strictEqual(res, undefined)
  })

  it('should show quickfix with items or texts', async t => {
    await testQuickPick(['foo', 'bar'], false, false, 'bar')
    await testQuickPick(['foo', 'bar'], true, false, ['bar'])
    await testQuickPick(['foo', 'bar'], false, true, undefined)
    let items: QuickPickItem[] = [{ label: 'foo', description: 'desc' }, { label: 'bar', picked: true }]
    await testQuickPick(items, false, false, { label: 'bar', picked: true })
    await testQuickPick(items, true, false, [{ label: 'bar', picked: true }])
  })

  it('should use title option', async t => {
    let p = window.showQuickPick(['foo', 'bar'], { title: 'title' })
    await shared.waitFloat()
    let line = await getTitleLine()
    assert.match(line, new RegExp('title'))
    await nvim.input('<esc>')
    await p
  })

  it('should match on description', async t => {
    let items: QuickPickItem[] = [{ label: 'foo', description: 'desc' }, { label: 'bar', picked: true }]
    let p = window.showQuickPick(items, { matchOnDescription: true })
    await shared.waitFloat()
    await nvim.input('d')
    await shared.wait(20)
    await nvim.input('<cr>')
    let res = await p
    assert.notStrictEqual(res, undefined)
  })
})

describe('QuickPick configuration', () => {
  afterEach(() => {
    workspace.configurations.reset()
  })

  it('should respect width of quickpick', async t => {
    shared.updateConfiguration('dialog.maxWidth', null)
    let quickpick = await window.createQuickPick()
    disposables.push(quickpick)
    quickpick.items = [{ label: 'foo' }, { label: 'bar' }]
    quickpick.width = 50
    quickpick.value = ''
    await quickpick.show()
    let win = nvim.createWindow(quickpick.winid)
    let width = await win.width
    assert.strictEqual(width, 50)
  })

  it('should scroll by <C-f> and <C-b>', async t => {
    shared.updateConfiguration('dialog.maxHeight', 2)
    let quickpick = await window.createQuickPick()
    quickpick.value = ''
    quickpick.items = [{ label: 'one' }, { label: 'two' }, { label: 'three' }]
    disposables.push(quickpick)
    await quickpick.show()
    let winid = quickpick.winid
    await nvim.input('<C-f>')
    await shared.wait(20)
    await nvim.input('<C-f>')
    await shared.waitValue(async () => {
      let info = await nvim.call('getwininfo', [winid])
      return info[0].topline
    }, 2)
    await nvim.input('<C-b>')
    await nvim.input('<C-x>')
    await shared.wait(20)
    await nvim.input('<C-b>')
    await shared.waitValue(async () => {
      let info = await nvim.call('getwininfo', [winid])
      return info[0].topline
    }, 1)
  })

  it('should respect configurations', async t => {
    shared.updateConfiguration('dialog.maxWidth', 30)
    shared.updateConfiguration('dialog.rounded', false)
    shared.updateConfiguration('dialog.floatHighlight', 'Normal')
    shared.updateConfiguration('dialog.floatBorderHighlight', 'Normal')
    shared.updateConfiguration('dialog.maxHeight', 2)
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one' }, { label: 'two' }, { label: 'three' }]
    await quickpick.show()
    let winids = await nvim.call('coc#float#get_float_win_list') as number[]
    let winid = Math.max(...winids)
    let win = nvim.createWindow(winid)
    let h = await win.height
    assert.strictEqual(h, 2)
    await nvim.input('<esc>')
  })

})

describe('createQuickPick', () => {
  it('should throw when unable to open input window', async t => {
    let fn = nvim.call
    nvim.call = (...args: any) => {
      if (args[0] === 'coc#dialog#create_prompt_win') return undefined
      return fn.apply(nvim, args)
    }
    disposables.push(Disposable.create(() => {
      nvim.call = fn
    }))
    let fun = async () => {
      let quickpick = await window.createQuickPick({
        items: [{ label: 'foo' }, { label: 'bar' }],
      })
      await quickpick.show()
    }
    await assert.rejects(fun(), /Unable to open/)
  })

  it('should throw when unable to open list window', async t => {
    let fn = nvim.call
    let spy = t.mock.method(nvim, 'call', (...args: any) => {
      if (args[0] === 'coc#dialog#create_list') return undefined
      return fn.apply(nvim, args)
    })
    let fun = async () => {
      let quickpick = await window.createQuickPick({
        items: [{ label: 'foo' }, { label: 'bar' }],
      })
      disposables.push(quickpick)
      await quickpick.show()
    }
    await assert.rejects(fun(), /Unable to open/)
    await nvim.call('feedkeys', [String.fromCharCode(27), 'in'])
  })

  it('should respect initial value', async t => {
    let q = await window.createQuickPick()
    q.items = [{ label: 'foo' }, { label: 'bar' }]
    q.value = 'value'
    await q.show()
    let winids = await nvim.call('coc#float#get_float_win_list') as number[]
    let winid = Math.min(...winids)
    let buf = await (nvim.createWindow(winid)).buffer
    let lines = await buf.lines
    assert.strictEqual(lines[0], 'value')
    await nvim.input('<esc>')
  })

  it('should change current line by <C-j> and <C-k>', async t => {
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one'.repeat(30) }, { label: 'two' }, { label: 'three' }]
    await quickpick.show()
    disposables.push(quickpick)
    let win = nvim.createWindow(quickpick.winid)
    let height = await win.height
    assert.strictEqual(height, 4)
    await nvim.input('<C-j>')
    await shared.wait(20)
    await nvim.input('<C-j>')
    await shared.waitValue(() => {
      return quickpick.currIndex
    }, 2)
    await nvim.input('<C-k>')
    await shared.wait(20)
    await nvim.input('<C-k>')
    await shared.waitValue(() => {
      return quickpick.currIndex
    }, 0)
  })

  it('should toggle selected item by <C-space>', async t => {
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one' }, { label: 'two' }, { label: 'three' }]
    await quickpick.show()
    disposables.push(quickpick)
    await nvim.input('<C-space>')
    await shared.wait(20)
    await nvim.input('<C-k>')
    await shared.wait(20)
    await nvim.input('<C-space>')
    await shared.waitValue(() => {
      return quickpick.selectedItems.length
    }, 0)
  })

  it('should not handle events from other buffer', async t => {
    let quickpick = await window.createQuickPick({
      items: [{ label: 'one' }, { label: 'two' }, { label: 'three' }],
    })
    await quickpick.show()
    disposables.push(quickpick)
    await events.fire('BufWinLeave', [quickpick.buffer.id + 1])
    await events.fire('PromptKeyPress', [quickpick.buffer.id + 1, 'C-f'])
    assert.strictEqual(quickpick.currIndex, 0)
  })

  it('should change title', async t => {
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one' }, { label: 'two' }]
    quickpick.title = 'from'
    disposables.push(quickpick)
    quickpick.title = 'to'
    assert.strictEqual(quickpick.title, 'to')
    await quickpick.show()
    let line = await getTitleLine()
    assert.match(line, /to/)
  })

  it('should change loading', async t => {
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one' }, { label: 'two' }]
    disposables.push(quickpick)
    await quickpick.show()
    quickpick.loading = true
    assert.strictEqual(quickpick.loading, true)
    quickpick.loading = false
    assert.strictEqual(quickpick.loading, false)
  })

  it('should change items', async t => {
    let quickpick = await window.createQuickPick()
    quickpick.items = [{ label: 'one' }, { label: 'two' }]
    await quickpick.show()
    disposables.push(quickpick)
    quickpick.onDidChangeValue(val => {
      if (val == '>') {
        quickpick.items = [{ label: 'three' }]
      }
    })
    await nvim.input('>')
    await shared.waitValue(async () => {
      let lines = await quickpick.buffer.lines
      return lines
    }, ['three'])
  })

  it('should change activeItems', async t => {
    let quickpick = await window.createQuickPick<QuickPickItem>()
    quickpick.items = [{ label: 'one' }]
    disposables.push(quickpick)
    await quickpick.show()
    quickpick.onDidChangeValue(val => {
      if (val == 'f') {
        quickpick.activeItems = [{ label: 'foo', description: 'description' }, { label: 'foot' }, { label: 'bar' }]
      }
    })
    await nvim.input('f')
    await shared.waitValue(async () => {
      let lines = await quickpick.buffer.lines
      return lines
    }, ['foo description', 'foot', 'bar'])
  })

  it('should check InputListSelect', async t => {
    const createQuickPick = async () => {
      let quickpick = await window.createQuickPick<QuickPickItem>()
      quickpick.items = [{ label: 'one' }]
      disposables.push(quickpick)
      await quickpick.show()
      return quickpick
    }
    for (let val of [-1, 1]) {
      let quickpick = await createQuickPick()
      let called = false
      quickpick.onDidFinish(() => {
        called = true
      })
      await events.fire('InputListSelect', [val])
      await shared.waitValue(() => {
        return called
      }, true)
    }
  })
})
