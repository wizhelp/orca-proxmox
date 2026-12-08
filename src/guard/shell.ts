// A small POSIX-shell reader for the command guard: splits a command line into simple commands
// and their words, the way bash would before running them. Pure and synchronous.
//
// It understands quoting ('…', "…", $'…', backslashes), comments, the separators ; & && || | |&
// and newlines, ( ) { } groups, redirections (dropped, but their targets are not words), here
// documents and here strings (kept as the command's input), and $(…), `…`, <(…) and >(…), whose
// text is read as commands too. It does not expand variables, globs, aliases or functions: it is
// a filter for obvious mistakes, not a sandbox (see README, "Command guard").

export type SimpleCommand = {
  /** The words, unquoted: `sudo "qm" destroy 101` -> ['sudo', 'qm', 'destroy', '101']. */
  words: string[]
  /** Text given on standard input by a here document or here string. */
  input?: string
  /** What the command before it in a pipeline prints, when that is plain: echo, printf, or cat of its input. */
  piped?: string
}

export type Script = {
  commands: SimpleCommand[]
  /** The text of every $(…), `…`, <(…) and >(…), to read as commands where they run. */
  substitutions: string[]
}

const OPERATOR = new Set([';', '&', '|', '(', ')', '\n', '<', '>'])
const BLANK = new Set([' ', '\t', '\r'])

/** Reads `text` into simple commands; never throws, unterminated quotes run to the end. */
export function parseScript(text: string): Script {
  const commands: SimpleCommand[] = []
  const substitutions: string[] = []
  let words: string[] = []
  let input: string | undefined
  /** Here documents whose bodies start at the next newline: their delimiter and `<<-`. */
  let pendingDocs: { delimiter: string; strip: boolean; command: SimpleCommand | null }[] = []
  let pipeFrom: SimpleCommand | null = null
  let current: SimpleCommand | null = null
  /** Each command and the one piped into it; `piped` is filled once here documents are read. */
  const pipes: [SimpleCommand, SimpleCommand][] = []
  let i = 0
  const n = text.length

  const finish = (pipe: boolean) => {
    if (words.length || input !== undefined) {
      const command: SimpleCommand = { words }
      if (input !== undefined) command.input = input
      if (pipeFrom) pipes.push([pipeFrom, command])
      commands.push(command)
      current = command
      for (const doc of pendingDocs) if (!doc.command) doc.command = command
    }
    pipeFrom = pipe ? current : null
    current = null
    words = []
    input = undefined
  }

  /** The matching close of a $( or <( that starts at `start` (just after the open paren). */
  const closeParen = (start: number): number => {
    let depth = 1
    let j = start
    while (j < n) {
      const c = text[j]
      if (c === '\\') {
        j += 2
        continue
      }
      if (c === "'") {
        const end = text.indexOf("'", j + 1)
        j = end < 0 ? n : end + 1
        continue
      }
      if (c === '"') {
        j = skipDouble(text, j + 1)
        continue
      }
      if (c === '(') depth += 1
      else if (c === ')') {
        depth -= 1
        if (depth === 0) return j
      }
      j += 1
    }
    return n
  }

  /** One word from `i`; also records substitutions found in it. */
  const readWord = (): string => {
    let out = ''
    while (i < n) {
      const c = text[i]
      if (BLANK.has(c) || OPERATOR.has(c)) break
      if (c === '\\') {
        if (text[i + 1] === '\n') {
          i += 2
          continue
        }
        out += text[i + 1] ?? ''
        i += 2
        continue
      }
      if (c === "'") {
        const end = text.indexOf("'", i + 1)
        out += text.slice(i + 1, end < 0 ? n : end)
        i = end < 0 ? n : end + 1
        continue
      }
      if (c === '$' && text[i + 1] === "'") {
        const { value, next } = ansiC(text, i + 2)
        out += value
        i = next
        continue
      }
      if (c === '"') {
        i += 1
        while (i < n && text[i] !== '"') {
          const d = text[i]
          if (d === '\\' && i + 1 < n) {
            const e = text[i + 1]
            if (e === '\n') {
              i += 2
              continue
            }
            out += '$`"\\'.includes(e) ? e : `\\${e}`
            i += 2
            continue
          }
          if (d === '$' && text[i + 1] === '(') {
            const end = closeParen(i + 2)
            substitutions.push(text.slice(i + 2, end))
            out += '$(…)'
            i = end + 1
            continue
          }
          if (d === '`') {
            const end = backtickEnd(text, i + 1)
            substitutions.push(text.slice(i + 1, end))
            out += '$(…)'
            i = end + 1
            continue
          }
          out += d
          i += 1
        }
        i += 1
        continue
      }
      if (c === '$' && text[i + 1] === '(') {
        const end = closeParen(i + 2)
        substitutions.push(text.slice(i + 2, end))
        out += '$(…)'
        i = end + 1
        continue
      }
      if (c === '`') {
        const end = backtickEnd(text, i + 1)
        substitutions.push(text.slice(i + 1, end))
        out += '$(…)'
        i = end + 1
        continue
      }
      out += c
      i += 1
    }
    return out
  }

  /** Reads the bodies of the pending here documents, starting just after a newline. */
  const readDocs = () => {
    for (const doc of pendingDocs) {
      const lines: string[] = []
      while (i < n) {
        let end = text.indexOf('\n', i)
        if (end < 0) end = n
        let line = text.slice(i, end)
        i = end + 1
        if (doc.strip) line = line.replace(/^\t+/, '')
        if (line.replace(/\r$/, '') === doc.delimiter) break
        lines.push(line)
      }
      const body = lines.join('\n')
      const target = doc.command
      if (target) target.input = target.input === undefined ? body : `${target.input}\n${body}`
      else input = input === undefined ? body : `${input}\n${body}`
    }
    pendingDocs = []
  }

  while (i < n) {
    const c = text[i]
    if (BLANK.has(c)) {
      i += 1
      continue
    }
    if (c === '\\' && text[i + 1] === '\n') {
      i += 2
      continue
    }
    if (c === '#') {
      // A comment starts only at the beginning of a word.
      const end = text.indexOf('\n', i)
      i = end < 0 ? n : end
      continue
    }
    if (c === '\n') {
      finish(false)
      i += 1
      if (pendingDocs.length) readDocs()
      continue
    }
    if (c === ';' || c === '&' || c === '(' || c === ')') {
      // `&>` and `&>>` redirect; `&&` and `&` end a command.
      if (c === '&' && text[i + 1] === '>') {
        i += text[i + 2] === '>' ? 3 : 2
        skipBlanks()
        readWord()
        continue
      }
      finish(false)
      i += c === '&' && text[i + 1] === '&' ? 2 : c === ';' && text[i + 1] === ';' ? 2 : 1
      continue
    }
    if (c === '|') {
      if (text[i + 1] === '|') {
        finish(false)
        i += 2
        continue
      }
      finish(true)
      i += text[i + 1] === '&' ? 2 : 1
      continue
    }
    if (c === '<' || c === '>') {
      if (text[i + 1] === '(') {
        const end = closeParen(i + 2)
        substitutions.push(text.slice(i + 2, end))
        i = end + 1
        continue
      }
      // A file-descriptor number right before the operator belongs to it (`2>`).
      if (words.length && /^\d+$/.test(words[words.length - 1]) && i > 0 && !BLANK.has(text[i - 1])) words.pop()
      if (text.startsWith('<<<', i)) {
        i += 3
        skipBlanks()
        const value = readWord()
        input = input === undefined ? value : `${input}\n${value}`
        continue
      }
      if (text.startsWith('<<', i)) {
        const strip = text[i + 2] === '-'
        i += strip ? 3 : 2
        skipBlanks()
        const delimiter = readWord()
        pendingDocs.push({ delimiter, strip, command: null })
        continue
      }
      // < > >> >| <> >& <&, then the target word.
      i += 1
      while (i < n && (text[i] === '>' || text[i] === '|' || text[i] === '&' || text[i] === '<')) i += 1
      skipBlanks()
      readWord()
      continue
    }
    words.push(readWord())
  }
  finish(false)
  if (pendingDocs.length) readDocs()
  for (const [from, to] of pipes) {
    const text = printedBy(from)
    if (text !== undefined) to.piped = text
  }
  return { commands, substitutions }

  function skipBlanks() {
    while (i < n && BLANK.has(text[i])) i += 1
  }
}

function skipDouble(text: string, from: number): number {
  let j = from
  while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
  return j + 1
}

function backtickEnd(text: string, from: number): number {
  let j = from
  while (j < text.length && text[j] !== '`') j += text[j] === '\\' ? 2 : 1
  return Math.min(j, text.length)
}

/** $'…' with the common escapes; answers the value and the index after the closing quote. */
function ansiC(text: string, from: number): { value: string; next: number } {
  let out = ''
  let j = from
  while (j < text.length && text[j] !== "'") {
    const c = text[j]
    if (c !== '\\') {
      out += c
      j += 1
      continue
    }
    const e = text[j + 1] ?? ''
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v' }
    if (e in simple) {
      out += simple[e]
      j += 2
      continue
    }
    const hex = /^x([0-9a-fA-F]{1,2})/.exec(text.slice(j + 1, j + 4))
    if (hex) {
      out += String.fromCharCode(parseInt(hex[1], 16))
      j += 1 + hex[0].length
      continue
    }
    const oct = /^[0-7]{1,3}/.exec(text.slice(j + 1, j + 4))
    if (oct) {
      out += String.fromCharCode(parseInt(oct[0], 8))
      j += 1 + oct[0].length
      continue
    }
    out += e
    j += 2
  }
  return { value: out, next: j + 1 }
}

/** What `echo …`, `printf …` or `cat` (of a here document) prints, to read when piped to a shell. */
function printedBy(command: SimpleCommand): string | undefined {
  const words = command.words
  const name = (words[0] ?? '').replace(/^.*\//, '')
  if (name === 'cat' && words.length === 1) return command.input
  if (name !== 'echo' && name !== 'printf') return undefined
  const args = words.slice(1).filter((w, k) => !(k === 0 && /^-[neE]+$/.test(w)))
  return args.join(' ').replace(/\\n/g, '\n')
}

/** Quotes words so parseScript reads them back as the same words (for argv-style tool input). */
export function quoteWords(words: readonly string[]): string {
  return words.map((w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ')
}
