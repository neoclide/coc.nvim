/*
 * Used for prompt popup on vim
 */
const readline = require("readline")
const wasm = new WebAssembly.Module(require('fs').readFileSync(require.resolve('./strwidth.wasm')))
const { memory, malloc, strWidth, setAmbw } = new WebAssembly.Instance(wasm, { env: {} }).exports
setAmbw(process.argv[4] === 'double' ? 1 : 0)
const ptr = malloc(8)
const bytes = Buffer.from(memory.buffer, ptr, 8)

function charWidth(ch) {
  if (ch >= ' ' && ch <= '~') return 1
  // Vim counts a combining mark on its own as one cell. Give it a base.
  bytes.write('x' + ch + '\0')
  return strWidth(ptr) - 1
}

const rl = readline.createInterface({
  input: process.stdin,
  // Omit output so readline edits the line without wrapping the one-row terminal.
  terminal: true,
  escapeCodeTimeout: 0,
  prompt: ''
})

let value = process.argv[2]
let placeholder = process.argv[3]
let left = 0
let overflow = ''
let segmenter
if (value) {
  rl.write(value)
}

function render() {
  const hint = !rl.line && placeholder
  const text = (hint || rl.line).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  // Clip at grapheme boundaries, but keep readline's UTF-16 cursor position.
  const chars = /[^\x20-\x7e]/.test(text)
    ? Array.from((segmenter ??= new Intl.Segmenter()).segment(text), part => part.segment)
    : text.split('')
  const cols = [0]
  let col = 0
  let cursor = 0
  let cursorCol = 0
  let index = 0
  for (const char of chars) {
    for (const ch of char) {
      col += charWidth(ch)
      index += ch.length
      if (index <= rl.cursor) cursorCol = col
    }
    cols.push(col)
    if (index <= rl.cursor) cursor++
  }

  // Keep the last terminal column free for the caret and avoid autowrap.
  const width = (process.stdout.columns || 80) - 1
  left = Math.min(left, cursor)
  while (left > 0 && cols[chars.length] - cols[left - 1] <= width) left--
  const caretEnd = cols[cursor + 1] ?? cols[cursor]
  while (left < cursor && caretEnd - cols[left] > width) left++
  let end = left
  while (end < chars.length && cols[end + 1] - cols[left] <= width) end++

  const visible = chars.slice(left, end).join('')
  const line = hint ? '\x1b[90m' + visible + '\x1b[39m' : visible
  process.stdout.write('\r\x1b[K' + line + '\x1b[' + (cursorCol - cols[left] + 1) + 'G')
  const next = hint ? '' : (left > 0 ? 'L' : '') + (end < chars.length ? 'R' : '')
  if (next !== overflow) {
    overflow = next
    send(['scroll', overflow])
  }
}

render()
process.stdout.on('resize', render)
rl.on('line', input => {
  send(['confirm', input])
  process.exit()
})

let original_ttyWrite = rl._ttyWrite
rl._ttyWrite = function (code, key) {
  if (key.name === 'enter') {
    send(['send', '<C-j>'])
    return ''
  }
  const previous = rl.line
  original_ttyWrite.apply(rl, arguments)
  if (rl.line || key.name === 'backspace' || key.name === 'delete' || (key.ctrl && ['u', 'k', 'w', 'h'].includes(key.name))) {
    placeholder = ''
  }
  render()
  if (previous !== rl.line) send(['change', rl.line])
}

function createSequences(str) {
  return '\x1b]51;' + str + '\x07'
}

function send(args) {
  process.stdout.write(createSequences(JSON.stringify(['call', 'CocPopupCallback', args])))
}

process.stdin.on('keypress', (e, key) => {
  if (key) {
    let k = getKey(key)
    if (k == '<bs>') {
      return
    }
    if (k == '<esc>') {
      send(['exit', ''])
      process.exit()
    }
    if (k) {
      send(['send', k])
      return
    }
  }
})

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
