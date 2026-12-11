import { EventEmitter } from 'events'
import { createRequire } from 'module'
import path from 'path'
import { PassThrough } from 'stream'
import { pluginRoot } from '../../util/constants'

const require = createRequire(import.meta.url)
const prompt = require(path.join(pluginRoot, 'bin/prompt.js')) as {
  codePointWidth: (cp: number) => number
  stringWidth: (str: string) => number
  truncateByWidth: (str: string, maxWidth: number) => string
  renderLineState: (state: {
    text: string
    cursor: number
    cols: number
    viewCol: number
    borderMode: boolean
    hasPlaceholder: boolean
    placeholder: string
  }) => { output: string, viewCol: number, scrollState: string }
  createPrompt: (options: {
    input: PassThrough
    output: MockOutput
    value?: string
    placeholder?: string
    borderMode?: boolean
    onExit?: () => void
  }) => { rl: { line: string, cursor: number }, render: () => void, dispose: () => void }
}

class MockOutput extends EventEmitter {
  public columns: number
  public chunks: string[] = []
  constructor(columns = 80) {
    super()
    this.columns = columns
  }
  public write(chunk: string): boolean {
    this.chunks.push(chunk)
    return true
  }
  public allOutput(): string {
    return this.chunks.join('')
  }
  public events(): [string, string][] {
    const out = this.allOutput()
    const prefix = '\x1b]51;'
    const res: [string, string][] = []
    let idx = 0
    while ((idx = out.indexOf(prefix, idx)) !== -1) {
      const start = idx + prefix.length
      const end = out.indexOf('\x07', start)
      if (end === -1) break
      const payload = JSON.parse(out.slice(start, end)) as [string, string, [string, string]]
      assert.strictEqual(payload[0], 'call')
      assert.strictEqual(payload[1], 'CocPopupCallback')
      res.push(payload[2])
      idx = end + 1
    }
    return res
  }
}

describe('bin/prompt.js', () => {
  describe('width helpers', () => {
    it('computes widths for ASCII, control, CJK, combining marks, and emoji', () => {
      assert.strictEqual(prompt.codePointWidth(0), 0)
      assert.strictEqual(prompt.codePointWidth(0x1b), 0)
      assert.strictEqual(prompt.codePointWidth(0x7f), 0)
      assert.strictEqual(prompt.codePointWidth('a'.codePointAt(0)!), 1)
      assert.strictEqual(prompt.codePointWidth('你'.codePointAt(0)!), 2)
      assert.strictEqual(prompt.codePointWidth(0x0301), 0)
      assert.strictEqual(prompt.codePointWidth('😀'.codePointAt(0)!), 2)

      assert.strictEqual(prompt.stringWidth('abc'), 3)
      assert.strictEqual(prompt.stringWidth('你好a'), 5)
      assert.strictEqual(prompt.stringWidth('e\u0301'), 1)
      assert.strictEqual(prompt.stringWidth('😀x'), 3)
    })

    it('truncates by display width without splitting surrogate pairs or combining marks', () => {
      assert.strictEqual(prompt.truncateByWidth('abcdef', 4), 'abcd')
      assert.strictEqual(prompt.truncateByWidth('你好世界', 5), '你好')
      assert.strictEqual(prompt.truncateByWidth('e\u0301x', 1), 'e\u0301')
      assert.strictEqual(prompt.truncateByWidth('😀😀', 3), '😀')
    })
  })

  describe('renderLineState', () => {
    it('renders short text without horizontal scrolling', () => {
      const res = prompt.renderLineState({
        text: 'hello',
        cursor: 5,
        cols: 20,
        viewCol: 0,
        borderMode: true,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(res.viewCol, 0)
      assert.strictEqual(res.scrollState, '')
      assert.strictEqual(res.output, '\rhello\x1b[K\x1b[6G')
    })

    it('truncates overflowing placeholder to single line', () => {
      const res = prompt.renderLineState({
        text: '',
        cursor: 0,
        cols: 8,
        viewCol: 3,
        borderMode: true,
        hasPlaceholder: true,
        placeholder: '0123456789'
      })
      assert.strictEqual(res.viewCol, 0)
      assert.strictEqual(res.scrollState, '')
      assert.strictEqual(res.output, '\r\x1b[90m0123456\x1b[39m\x1b[K\r')
    })

    it('scrolls horizontally in border mode and reports L / R / LR / empty states', () => {
      const text = '0123456789abcdefghij'
      const atEnd = prompt.renderLineState({
        text,
        cursor: text.length,
        cols: 12,
        viewCol: 0,
        borderMode: true,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(atEnd.scrollState, 'L')
      assert.strictEqual(atEnd.viewCol, 10)
      assert.strictEqual(atEnd.output, '\rabcdefghij\x1b[K\x1b[11G')

      const atStart = prompt.renderLineState({
        text,
        cursor: 0,
        cols: 12,
        viewCol: atEnd.viewCol,
        borderMode: true,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(atStart.scrollState, 'R')
      assert.strictEqual(atStart.viewCol, 0)
      assert.strictEqual(atStart.output, '\r0123456789a\x1b[K\x1b[1G')

      const atMiddle = prompt.renderLineState({
        text,
        cursor: 14,
        cols: 12,
        viewCol: atStart.viewCol,
        borderMode: true,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(atMiddle.scrollState, 'LR')
      assert.strictEqual(atMiddle.viewCol, 4)
      assert.strictEqual(atMiddle.output, '\r456789abcde\x1b[K\x1b[11G')
    })

    it('pulls viewport back when trailing text is deleted', () => {
      const res = prompt.renderLineState({
        text: '0123456789abcde',
        cursor: 15,
        cols: 12,
        viewCol: 10,
        borderMode: true,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(res.viewCol, 5)
      assert.strictEqual(res.scrollState, 'L')
      assert.strictEqual(res.output, '\r56789abcde\x1b[K\x1b[11G')
    })

    it('renders inline « and » indicators when borderMode is disabled', () => {
      const text = '0123456789abcdefghij'
      const atEnd = prompt.renderLineState({
        text,
        cursor: text.length,
        cols: 12,
        viewCol: 0,
        borderMode: false,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(atEnd.scrollState, 'L')
      assert.ok(atEnd.output.includes('\x1b[1;33m\u00ab\x1b[0m'))
      assert.ok(!atEnd.output.includes('\u00bb'))

      const atStart = prompt.renderLineState({
        text,
        cursor: 0,
        cols: 12,
        viewCol: atEnd.viewCol,
        borderMode: false,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(atStart.scrollState, 'R')
      assert.ok(!atStart.output.includes('\u00ab'))
      assert.ok(atStart.output.includes('\x1b[1;33m\u00bb\x1b[0m'))
    })

    it('pads half-cell when a wide CJK char straddles the left viewport edge', () => {
      // '你好世界测试' => 6 chars, 12 display cols. cols=8 => maxVis=7.
      // At cursor 6 (col 12): viewCol = 12 - 7 + 1 = 6 => starts on char index 3 ('界').
      // Shift viewCol to 1 (straddling '你' cols 0..2): emits 1 space for remaining half of '你'.
      const res = prompt.renderLineState({
        text: '你好世界测试',
        cursor: 2,
        cols: 8,
        viewCol: 1,
        borderMode: true,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(res.viewCol, 1)
      assert.strictEqual(res.scrollState, 'LR')
      assert.strictEqual(res.output, '\r 好世界\x1b[K\x1b[4G')
    })

    it('handles ultra-narrow terminals safely without crashing', () => {
      const res = prompt.renderLineState({
        text: 'abcdef',
        cursor: 3,
        cols: 1,
        viewCol: 0,
        borderMode: false,
        hasPlaceholder: false,
        placeholder: ''
      })
      assert.strictEqual(res.output, '\rd\x1b[K\x1b[1G')
    })
  })

  describe('createPrompt', () => {
    let origTerm: string | undefined
    beforeEach(() => {
      origTerm = process.env.TERM
      process.env.TERM = 'xterm-256color'
    })
    afterEach(() => {
      if (origTerm === undefined) {
        delete process.env.TERM
      } else {
        process.env.TERM = origTerm
      }
    })

    it('emits scroll events only on state transitions and on terminal resize', () => {
      const input = new PassThrough()
      const output = new MockOutput(12)
      let exited = false
      const session = prompt.createPrompt({
        input,
        output,
        value: '0123456789abcdefghij',
        borderMode: true,
        onExit: () => { exited = true }
      })

      input.write('\x01')          // <C-a> -> R
      input.write('\x01')          // still R (no duplicate)
      input.write('\x05')          // <C-e> -> L
      input.write('\x1b[D'.repeat(12)) // middle -> LR
      output.columns = 40
      output.emit('resize')        // fits completely -> ''
      input.write('\r')

      assert.strictEqual(exited, true)
      const events = output.events()
      const scrolls = events.filter(([type]) => type === 'scroll').map(([, val]) => val)
      assert.deepStrictEqual(scrolls, ['L', 'R', 'L', 'LR', ''])
      assert.ok(events.some(([type, val]) => type === 'confirm' && val === '0123456789abcdefghij'))
      assert.strictEqual(output.listenerCount('resize'), 0)
      session.dispose()
    })

    it('preserves placeholder, <C-j>, <Esc>, and term_sendkeys replacement semantics', async () => {
      // Confirm with active placeholder -> ''
      const in1 = new PassThrough()
      const out1 = new MockOutput(20)
      let exit1 = false
      prompt.createPrompt({
        input: in1,
        output: out1,
        placeholder: 'hint',
        borderMode: true,
        onExit: () => { exit1 = true }
      })
      assert.ok(out1.allOutput().includes('\x1b[90mhint\x1b[39m'))
      in1.write('\n') // <C-j> must not confirm
      assert.strictEqual(exit1, false)
      in1.write('\r')
      assert.strictEqual(exit1, true)
      assert.deepStrictEqual(
        out1.events().filter(([t]) => t === 'send' || t === 'confirm'),
        [['send', '<C-j>'], ['confirm', '']]
      )

      // Placeholder cleared by <C-u><C-k>newVal, then exited with <Esc>
      const in2 = new PassThrough()
      const out2 = new MockOutput(20)
      let exit2 = false
      prompt.createPrompt({
        input: in2,
        output: out2,
        placeholder: 'hint',
        borderMode: false,
        onExit: () => { exit2 = true }
      })
      in2.write('\x15\x0bhello')
      in2.write('\x1b')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.strictEqual(exit2, true)
      const ev2 = out2.events()
      assert.ok(ev2.some(([t, v]) => t === 'change' && v === 'hello'))
      assert.ok(ev2.some(([t, v]) => t === 'exit' && v === ''))
      assert.ok(!ev2.some(([t]) => t === 'scroll'))
    })
  })
})
