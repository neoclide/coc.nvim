/*
 * Used for prompt popup on vim
 */
const readline = require('readline')
const { Writable } = require('stream')

function codePointWidth(cp) {
  if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) {
    return 0
  }
  if (cp < 0x7f) {
    return 1
  }
  // Combining diacritical marks, zero-width chars, variation selectors
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0
  }
  // East Asian Wide / Fullwidth and common Emoji ranges
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa00 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

function stringWidth(str) {
  let width = 0
  for (let i = 0; i < str.length;) {
    const cp = str.codePointAt(i)
    width += codePointWidth(cp)
    i += cp > 0xffff ? 2 : 1
  }
  return width
}

function truncateByWidth(str, maxWidth) {
  let out = ''
  let width = 0
  for (let i = 0; i < str.length;) {
    const cp = str.codePointAt(i)
    const step = cp > 0xffff ? 2 : 1
    const cw = codePointWidth(cp)
    if (cw === 0) {
      if (width > 0) {
        out += str.slice(i, i + step)
      }
      i += step
      continue
    }
    if (width + cw > maxWidth) {
      break
    }
    out += str.slice(i, i + step)
    width += cw
    i += step
  }
  return out
}

function renderLineState(state) {
  const {
    text,
    cursor,
    cols,
    borderMode,
    hasPlaceholder,
    placeholder
  } = state
  const safeCols = cols > 0 ? cols : 80
  const maxVis = safeCols > 1 ? safeCols - 1 : 1

  if (hasPlaceholder && placeholder) {
    const visiblePh = truncateByWidth(placeholder, maxVis)
    return {
      output: '\r\x1b[90m' + visiblePh + '\x1b[39m\x1b[K\r',
      viewCol: 0,
      scrollState: ''
    }
  }

  const clampedCursor = Math.max(0, Math.min(cursor, text.length))
  const totalW = stringWidth(text)
  const cursorCol = stringWidth(text.slice(0, clampedCursor))
  const useInline = !borderMode && safeCols >= 4 && totalW > maxVis

  let viewCol = state.viewCol || 0
  if (!useInline && totalW <= maxVis) {
    viewCol = 0
  } else {
    const leftMargin = useInline ? 1 : 0
    const rightMargin = useInline ? 1 : 0
    if (cursorCol < viewCol + (viewCol > 0 ? leftMargin : 0)) {
      viewCol = Math.max(0, cursorCol - leftMargin)
    }
    if (cursorCol >= viewCol + maxVis - rightMargin) {
      viewCol = cursorCol - (maxVis - rightMargin) + 1
    }
    const maxViewCol = Math.max(0, Math.max(totalW, cursorCol + 1) - maxVis)
    if (viewCol > maxViewCol) {
      viewCol = maxViewCol
    }
    if (viewCol < 0) {
      viewCol = 0
    }
  }

  const overflowLeft = viewCol > 0
  const overflowRight = viewCol + maxVis < totalW
  const scrollState = (overflowLeft ? 'L' : '') + (overflowRight ? 'R' : '')

  const hasLeft = useInline && overflowLeft
  const hasRight = useInline && overflowRight
  const contentStartCol = viewCol + (hasLeft ? 1 : 0)
  const contentBudget = Math.max(0, maxVis - (hasLeft ? 1 : 0) - (hasRight ? 1 : 0))

  let out = '\r'
  if (hasLeft) {
    out += '\x1b[1;33m\u00ab\x1b[0m'
  }

  let col = 0
  let drawn = 0
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)
    const step = cp > 0xffff ? 2 : 1
    const cw = codePointWidth(cp)
    if (cw === 0) {
      if (drawn > 0) {
        out += text.slice(i, i + step)
      }
      i += step
      continue
    }
    if (col + cw <= contentStartCol) {
      col += cw
      i += step
      continue
    }
    if (col < contentStartCol) {
      // Wide char straddling the left edge: pad remaining column with space
      const rem = (col + cw) - contentStartCol
      const pad = Math.min(rem, contentBudget - drawn)
      if (pad > 0) {
        out += ' '.repeat(pad)
        drawn += pad
      }
      col += cw
      i += step
      continue
    }
    if (drawn + cw > contentBudget) {
      break
    }
    out += text.slice(i, i + step)
    drawn += cw
    col += cw
    i += step
  }

  if (hasRight) {
    if (drawn < contentBudget) {
      out += ' '.repeat(contentBudget - drawn)
    }
    out += '\x1b[1;33m\u00bb\x1b[0m'
  }

  const screenCol = Math.max(1, Math.min(safeCols, (cursorCol - viewCol) + 1))
  out += '\x1b[K\x1b[' + screenCol + 'G'

  return {
    output: out,
    viewCol,
    scrollState
  }
}

function createSequences(str) {
  return '\x1b]51;' + str + '\x07'
}

function getKey(key) {
  if (key.ctrl === true) {
    if (key.name == 'n') {
      return '<C-n>'
    }
    if (key.name == 'p') {
      return '<C-p>'
    }
    if (key.name == 'j') {
      return '<C-j>'
    }
    if (key.name == 'k') {
      return '<C-k>'
    }
    if (key.name == 'f') {
      return '<C-f>'
    }
    if (key.name == 't') {
      return '<C-t>'
    }
    if (key.name == 'b') {
      return '<C-b>'
    }
    if (key.sequence == '\x00') {
      return '<C-@>'
    }
  }
  if (key.sequence == '\u001b') {
    return '<esc>'
  }
  if (key.sequence == '\r') {
    return '<cr>'
  }
  if (key.sequence == '\t') {
    return key.shift ? '<s-tab>' : '<tab>'
  }
  if (key.name == 'up') {
    return '<up>'
  }
  if (key.name == 'down') {
    return '<down>'
  }
  return ''
}

function createPrompt(options) {
  const input = options.input
  const output = options.output
  const value = options.value || ''
  const placeholder = options.placeholder || ''
  const borderMode = Boolean(options.borderMode)
  const onExit = options.onExit || (() => {})

  const mutedOutput = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    }
  })
  mutedOutput.columns = 1000000

  const rl = readline.createInterface({
    input,
    output: mutedOutput,
    terminal: true,
    escapeCodeTimeout: 0,
    prompt: ''
  })

  let clear = !value && Boolean(placeholder)
  let viewCol = 0
  let lastScrollState = null
  let exited = false

  function send(args) {
    output.write(createSequences(JSON.stringify(['call', 'CocPopupCallback', args])))
  }

  function render() {
    if (exited) {
      return
    }
    const cols = typeof output.columns === 'number' && output.columns > 0 ? output.columns : 80
    const res = renderLineState({
      text: rl.line,
      cursor: rl.cursor,
      cols,
      viewCol,
      borderMode,
      hasPlaceholder: clear,
      placeholder
    })
    viewCol = res.viewCol
    if (borderMode && res.scrollState !== lastScrollState) {
      lastScrollState = res.scrollState
      send(['scroll', res.scrollState])
    }
    output.write(res.output)
  }

  function cleanup() {
    if (exited) {
      return
    }
    exited = true
    input.off('keypress', onKeypress)
    if (typeof output.off === 'function') {
      output.off('resize', onResize)
    }
    rl.close()
  }

  function finish() {
    cleanup()
    onExit()
  }

  if (value) {
    rl.write(value)
  }

  const originalTtyWrite = rl._ttyWrite
  rl._ttyWrite = function (code, key) {
    if (exited) {
      return ''
    }
    if (key && key.name === 'enter') {
      send(['send', '<C-j>'])
      return ''
    }
    const prevLine = rl.line
    originalTtyWrite.apply(rl, arguments)
    if (exited) {
      return
    }
    if (clear) {
      const isEditKey = Boolean(
        rl.line.length > 0 ||
        (key && (
          key.name === 'backspace' ||
          key.name === 'delete' ||
          (key.ctrl && (key.name === 'u' || key.name === 'k' || key.name === 'w' || key.name === 'h'))
        ))
      )
      if (isEditKey) {
        clear = false
      }
    }
    render()
    if (rl.line !== prevLine) {
      send(['change', clear ? '' : rl.line])
    }
  }

  rl.on('line', inputLine => {
    if (exited) {
      return
    }
    send(['confirm', clear ? '' : inputLine])
    finish()
  })

  rl.on('close', () => {
    cleanup()
  })

  function onKeypress(_e, key) {
    if (exited || !key) {
      return
    }
    const k = getKey(key)
    if (k == '<bs>') {
      return
    }
    if (k == '<esc>') {
      send(['exit', ''])
      finish()
      return
    }
    if (k) {
      send(['send', k])
    }
  }

  function onResize() {
    render()
  }

  input.on('keypress', onKeypress)
  if (typeof output.on === 'function') {
    output.on('resize', onResize)
  }

  render()

  return {
    rl,
    render,
    dispose: cleanup
  }
}

if (require.main === module) {
  createPrompt({
    input: process.stdin,
    output: process.stdout,
    value: process.argv[2],
    placeholder: process.argv[3],
    borderMode: process.argv[4] === 'border',
    onExit: () => process.exit()
  })
}

module.exports = {
  codePointWidth,
  stringWidth,
  truncateByWidth,
  renderLineState,
  createSequences,
  getKey,
  createPrompt
}
