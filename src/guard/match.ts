// The command guard's matcher: which simple commands a command line runs, where they run, and
// whether one of them breaks a rule there. Pure and synchronous, so a hook answers in
// milliseconds.
//
// It sees through the obvious: sudo, doas, env, nice, timeout, nohup, xargs and similar wrappers;
// full paths; quoting; `bash -c`, `sh -c`, `su -c`, `eval` and `watch`; ; && || | chains and
// newlines; $(…) and backticks; here documents and `echo … |` fed to a shell; `ssh host "cmd"`
// (the command then runs on that host); `pct exec` and `qm guest exec` (inside that guest); and
// shell variables set earlier in the same command line. It cannot see what scripts, aliases,
// functions or files contain, or values computed at run time. It is a guard against mistakes, not a
// sandbox; Proxmox permissions stay the real boundary.
import { findGuest, guestPlace, hostOf, isLoopback, lookupPlace, placeLabel, safeName, type GuardIndex, type GuardPlace } from './places'
import type { GuardRule } from './rules'
import { parseScript, type SimpleCommand } from './shell'

/** Where a command runs: a known place, or somewhere the plugin does not know (`host` when named). */
export type Where = { place: GuardPlace | null; host?: string }

export type GuardContext = {
  index: GuardIndex
  rules: readonly GuardRule[]
  /** Where the agent's own shell runs. */
  here: Where
  /** Also check commands on machines the plugin does not place on Proxmox. */
  everywhere?: boolean
}

export type GuardHit = {
  rule: string
  /** `node pve-node-1`, `guest 101 (web-1) on node pve-node-1`, … */
  target: string
  /** The simple command that matched, as the rule saw it. */
  command: string
}

/** A simple command ready for the rules, and where it runs. */
export type Exec = { words: string[]; where: Where }

/** Nested shells, ssh and substitutions read; deeper ones are not looked into. */
const MAX_DEPTH = 16
/** Simple commands read from one command line; far more than any real one has. */
const MAX_COMMANDS = 100_000
/** Rules see at most this much of one command. */
const MAX_LINE = 8192

/** The first rule a command line breaks where it runs, or null. */
export function checkCommand(text: string, ctx: GuardContext): GuardHit | null {
  if (!ctx.rules.length || typeof text !== 'string' || !text.trim()) return null
  const execs = collectExecs(text, ctx.here, ctx.index)
  for (const exec of execs) {
    const hit = checkExec(exec, ctx)
    if (hit) return hit
  }
  return null
}

function checkExec(exec: Exec, ctx: GuardContext): GuardHit | null {
  const line = normalize(exec.words).slice(0, MAX_LINE)
  if (!line) return null
  // An API call reaches the host in its URL; a loopback URL is where the command runs.
  let where = exec.where
  const url = urlHost(exec.words)
  if (url && !isLoopback(url)) {
    const place = lookupPlace(ctx.index, url)
    where = place ? { place } : exec.where.place ? exec.where : { place: null, host: url }
  }
  if (!where.place && !ctx.everywhere) return null
  for (const rule of ctx.rules) {
    rule.pattern.lastIndex = 0
    const m = rule.pattern.exec(line)
    if (!m) continue
    if (rule.nodesOnly && where.place?.kind !== 'node') continue
    let target = where.place ? placeLabel(where.place) : where.host ? `${safeName(hostOf(where.host))}, which the Proxmox plugin does not know` : 'a machine the Proxmox plugin does not place on Proxmox'
    const vmidText = m.groups?.running
    if (vmidText !== undefined) {
      const vmid = Number(vmidText)
      const guest = Number.isSafeInteger(vmid) ? findGuest(ctx.index, vmid, where.place) : undefined
      // Known to be stopped: stopping it again harms nothing.
      if (guest && !guest.running) continue
      target = guest ? placeLabel(guestPlace(guest)) : `VMID ${safeName(vmidText)} on ${target}`
    }
    return { rule: rule.name, target, command: line }
  }
  return null
}

/** `qm destroy 101`: the words with the command's path taken off. */
export function normalize(words: readonly string[]): string {
  if (!words.length) return ''
  return [basename(words[0]), ...words.slice(1)].join(' ')
}

function basename(word: string): string {
  return word.replace(/^.*\//, '')
}

/** The host of the first http(s) URL among an HTTP client's words. */
function urlHost(words: readonly string[]): string | undefined {
  const name = basename(words[0] ?? '')
  if (!/^(curl|wget|http|https|httpie|xh)$/.test(name)) return undefined
  for (const w of words.slice(1)) {
    const m = /^(?:https?:\/\/)?(\[[^\]]+\]|[A-Za-z0-9.-]+)(?::\d+)?(?:\/|$)/.exec(w)
    if (m && /^https?:\/\//i.test(w)) return m[1].replace(/^\[|\]$/g, '').toLowerCase()
  }
  return undefined
}

// ---- What a command line runs ----

/** Every simple command `text` runs (substitutions, shells, ssh and wrappers opened), and where. */
export function collectExecs(text: string, here: Where, index: GuardIndex): Exec[] {
  const out: Exec[] = []
  walk(text, here, index, 0, out, new Map())
  return out
}

function walk(text: string, where: Where, index: GuardIndex, depth: number, out: Exec[], vars: Map<string, string>): void {
  if (depth > MAX_DEPTH || out.length > MAX_COMMANDS) return
  const script = parseScript(text)
  for (const sub of script.substitutions) walk(sub, where, index, depth + 1, out, vars)
  for (const command of script.commands) {
    if (out.length > MAX_COMMANDS) return
    runCommand(command, where, index, depth, out, vars)
  }
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time', 'coproc', 'exec', 'builtin', 'nohup', 'setsid', 'unbuffer', 'caffeinate', 'catchsegv', 'eatmydata', 'torsocks', 'proxychains', 'proxychains4', 'tsocks', 'fakeroot'])
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash', 'fish', 'rbash'])
/** A remote command that is only a shell reading its script from standard input. */
const REMOTE_SHELL = /^(sudo( -\S+)*( --)? )?(\S*\/)?(sh|bash|dash|zsh|ksh|ash)( -[a-zA-Z]*s?[a-zA-Z]*| -o \S+)*( --)?$/
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

/**
 * Wrappers that run the rest of their words as a command: the short options that take a value
 * (also when attached, `-uroot`), the long ones that do when not written `--opt=value`, and how
 * many words follow the options before the command (`timeout 10 cmd`).
 */
const WRAPPERS: Record<string, { short: string; long?: string[]; operands?: number }> = {
  sudo: { short: 'ughpCDrtUTR', long: ['user', 'group', 'host', 'prompt', 'close-from', 'chdir', 'role', 'type', 'other-user', 'command-timeout', 'chroot'] },
  doas: { short: 'uC' },
  run0: { short: 'uDgx', long: ['user', 'group', 'chdir', 'unit', 'property', 'description', 'slice', 'setenv', 'nice'] },
  pkexec: { short: '', long: ['user'] },
  runuser: { short: 'ugGlw', long: ['user', 'group', 'supp-group', 'whitelist-environment'] },
  env: { short: 'uCPa', long: ['unset', 'chdir', 'split-string', 'argv0', 'default-signal', 'ignore-signal', 'block-signal'] },
  nice: { short: 'n', long: ['adjustment'] },
  ionice: { short: 'cnpPu', long: ['class', 'classdata', 'pid', 'pgid', 'uid'] },
  chrt: { short: 'T', long: ['sched-runtime', 'sched-deadline', 'sched-period'], operands: 1 },
  taskset: { short: '', operands: 1 },
  timeout: { short: 'sk', long: ['signal', 'kill-after'], operands: 1 },
  stdbuf: { short: 'ioe', long: ['input', 'output', 'error'] },
  flock: { short: 'wEc', long: ['timeout', 'conflict-exit-code'], operands: 1 },
  chroot: { short: '', long: ['userspec', 'groups'], operands: 1 },
  'systemd-run': { short: 'pEMHu', long: ['unit', 'property', 'description', 'slice', 'uid', 'gid', 'nice', 'working-directory', 'setenv', 'machine', 'host', 'on-calendar', 'on-active'] },
  'systemd-inhibit': { short: '', long: ['what', 'who', 'why', 'mode'] },
  xargs: { short: 'adEeIiLlnPs', long: ['arg-file', 'delimiter', 'eof', 'replace', 'max-lines', 'max-args', 'max-procs', 'max-chars', 'process-slot-var'] },
  sshpass: { short: 'pfdeP' },
  command: { short: '' },
  busybox: { short: '' },
  strace: { short: 'eoOpPsSuUXabI', long: ['output', 'trace', 'signal', 'user'] },
  ltrace: { short: 'eoOpuaAsSnLlx', long: ['output'] }
}

function runCommand(command: SimpleCommand, where: Where, index: GuardIndex, depth: number, out: Exec[], vars: Map<string, string>): void {
  let words = command.words.map((w) => expand(w, vars))
  const stdin = command.input ?? command.piped
  // Unwrapped in a loop over an index, so a long `sudo sudo …` chain costs one pass.
  let at = 0
  for (;;) {
    // Leading keywords and assignments (`FOO=1 qm …`, `if qm …; then`).
    for (;;) {
      while (at < words.length && KEYWORDS.has(words[at])) at += 1
      const assignment = at < words.length ? ASSIGNMENT.exec(words[at]) : null
      if (!assignment) break
      vars.set(assignment[1], assignment[2])
      at += 1
    }
    if (at >= words.length) return
    // `export Q=qm`, `local Q=qm`, `declare -x Q=qm`, `readonly Q=qm`.
    if (['export', 'local', 'declare', 'typeset', 'readonly'].includes(words[at])) {
      for (const w of words.slice(at + 1)) {
        const a = ASSIGNMENT.exec(w)
        if (a) vars.set(a[1], a[2])
      }
      return
    }
    const first = basename(words[at])
    // `command -v qm` only looks a command up.
    if (first === 'command' && /^-[vV]+$/.test(words[at + 1] ?? '')) return
    // `su -c 'cmd' [user]`, `su - root -c 'cmd'`, `flock /lock -c 'cmd'`, `runuser -c 'cmd'`.
    if (first === 'su' || first === 'flock' || first === 'runuser') {
      const c = valueOf(words, at, ['-c', '--command'])
      if (c !== undefined) return walk(c, where, index, depth + 1, out, vars)
      if (first === 'su') {
        if (stdin !== undefined) return walk(stdin, where, index, depth + 1, out, vars)
        out.push({ words: words.slice(at), where })
        return
      }
    }
    if (first in WRAPPERS) {
      const next = afterWrapper(first, words, at)
      if (!next) {
        out.push({ words: words.slice(at), where })
        return
      }
      ;({ words, at } = next)
      continue
    }
    if (first === 'ip' && words[at + 1] === 'netns' && words[at + 2] === 'exec' && words.length > at + 4) {
      at += 4
      continue
    }
    break
  }
  words = words.slice(at)
  const name = basename(words[0])

  // `bash -c 'script'`, `bash -s <<EOF`, `echo cmd | sh`.
  if (SHELLS.has(name)) {
    const { script, operand } = shellScript(words)
    if (script !== undefined) return walk(script, where, index, depth + 1, out, vars)
    if (!operand && stdin !== undefined) return walk(stdin, where, index, depth + 1, out, vars)
    out.push({ words, where })
    return
  }
  if (name === 'eval') return walk(words.slice(1).join(' '), where, index, depth + 1, out, vars)
  if (name === 'watch') {
    const rest = words.slice(skipOptions(words, 1, 'nq', ['interval', 'differences', 'chgexit', 'errexit', 'beep', 'color', 'equexit', 'exec', 'no-title', 'no-wrap', 'precise']))
    if (rest.length) return walk(rest.join(' '), where, index, depth + 1, out, vars)
  }
  if (name === 'find') {
    // `find … -exec cmd {} ;` and `-execdir`, `-ok`, `-okdir`.
    let i = words.findIndex((w) => /^-(exec|execdir|ok|okdir)$/.test(w))
    while (i >= 0) {
      const end = words.findIndex((w, k) => k > i && (w === ';' || w === '+'))
      const inner = words.slice(i + 1, end < 0 ? words.length : end)
      if (inner.length) runCommand({ words: inner }, where, index, depth + 1, out, vars)
      i = words.findIndex((w, k) => k > (end < 0 ? words.length : end) && /^-(exec|execdir|ok|okdir)$/.test(w))
    }
    out.push({ words, where })
    return
  }
  if (name === 'ssh' || name === 'autossh') {
    const ssh = sshCommand(words.slice(1))
    if (ssh) {
      const place = lookupPlace(index, ssh.host)
      const host = hostOf(ssh.host)
      const remote: Where = isLoopback(host) ? where : { place: place ?? null, host }
      if (ssh.command !== undefined) {
        walk(ssh.command, remote, index, depth + 1, out, vars)
        // `ssh host bash -s <<EOF` and `echo cmd | ssh host sudo sh`: the input is the script.
        if (stdin !== undefined && REMOTE_SHELL.test(ssh.command.trim())) walk(stdin, remote, index, depth + 1, out, vars)
        return
      }
      if (stdin !== undefined) return walk(stdin, remote, index, depth + 1, out, vars)
    }
    out.push({ words, where })
    return
  }
  // `pct exec 101 -- cmd`, `qm guest exec 101 -- cmd`: inside that guest.
  if ((name === 'pct' && (words[1] === 'exec' || words[1] === 'enter')) || (name === 'qm' && words[1] === 'guest' && words[2] === 'exec')) {
    const at = name === 'pct' ? 2 : 3
    const vmid = Number(words[at])
    const guest = Number.isSafeInteger(vmid) ? findGuest(index, vmid, where.place) : undefined
    const unknown: GuardPlace = { kind: 'guest', name: '', remote: where.place?.remote, node: where.place?.node }
    if (Number.isSafeInteger(vmid)) unknown.vmid = vmid
    const inside: Where = guest ? { place: guestPlace(guest) } : { place: where.place ? unknown : null }
    let rest = words.slice(at + 1)
    while (rest.length && rest[0].startsWith('-') && rest[0] !== '--') rest = rest.slice(rest[0].includes('=') || !/^--(timeout|pass-stdin)$/.test(rest[0]) ? 1 : 2)
    if (rest[0] === '--') rest = rest.slice(1)
    if (rest.length) {
      runCommand({ words: rest }, inside, index, depth + 1, out, vars)
      return
    }
    if (words[1] === 'enter' && stdin !== undefined) return walk(stdin, inside, index, depth + 1, out, vars)
  }
  out.push({ words, where })
}

/** `$NAME` and `${NAME}` replaced where the command line set NAME earlier. */
function expand(word: string, vars: Map<string, string>): string {
  if (!vars.size || !word.includes('$')) return word
  return word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a: string | undefined, b: string | undefined) => {
    const value = vars.get((a ?? b)!)
    return value === undefined ? all : value
  })
}

/**
 * Where the command a wrapper runs starts, once its options and operands are skipped; undefined
 * when it runs none. `env -S` splits its value into new words.
 */
function afterWrapper(name: string, words: string[], at: number): { words: string[]; at: number } | undefined {
  const spec = WRAPPERS[name]
  if (name === 'env') {
    for (let i = at + 1; i < words.length; i += 1) {
      const w = words[i]
      const split = (value: string, from: number) => {
        const out = [...value.split(/\s+/).filter(Boolean), ...words.slice(from)]
        return out.length ? { words: out, at: 0 } : undefined
      }
      if (w === '-S' || w === '--split-string') return split(words[i + 1] ?? '', i + 2)
      if (/^-S./.test(w)) return split(w.slice(2), i + 1)
      if (w.startsWith('--split-string=')) return split(w.slice(15), i + 1)
      // NAME=value words are left for the caller, which reads them as assignments.
      if (w === '--' || ASSIGNMENT.test(w)) return i + (w === '--' ? 1 : 0) < words.length ? { words, at: i + (w === '--' ? 1 : 0) } : undefined
      if (w.startsWith('-')) {
        if (spec.short.includes(w.slice(-1)) && w.length === 2) i += 1
        else if (w.startsWith('--') && !w.includes('=') && spec.long?.includes(w.slice(2))) i += 1
        continue
      }
      return { words, at: i }
    }
    return undefined
  }
  // The mask, priority, duration, lock file or directory before the command.
  const next = skipOptions(words, at + 1, spec.short, spec.long) + (spec.operands ?? 0)
  return next < words.length ? { words, at: next } : undefined
}

/** The index after leading options (and the values of those that take one), from `from`; past `--`. */
function skipOptions(words: string[], from: number, short: string, long: string[] = []): number {
  let i = from
  while (i < words.length) {
    const w = words[i]
    if (w === '--') return i + 1
    if (!w.startsWith('-') || w === '-') break
    if (w.startsWith('--')) {
      i += !w.includes('=') && long.includes(w.slice(2)) ? 2 : 1
      continue
    }
    // A cluster: `-nE`, `-uroot` (value attached), `-u root`.
    let takesNext = false
    for (let k = 1; k < w.length; k += 1) {
      if (short.includes(w[k])) {
        takesNext = k === w.length - 1
        break
      }
    }
    i += takesNext ? 2 : 1
  }
  return i
}

/** The value of the first of `flags` (`-c value`, `-cvalue`, `--command=value`). */
function valueOf(words: string[], at: number, flags: string[]): string | undefined {
  for (let i = at + 1; i < words.length; i += 1) {
    const w = words[i]
    for (const f of flags) {
      if (w === f) return words[i + 1]
      if (f.startsWith('--') && w.startsWith(`${f}=`)) return w.slice(f.length + 1)
    }
    // `-lc 'cmd'`: c in a short-option cluster.
    if (/^-[a-zA-Z]*c$/.test(w) && !w.startsWith('--')) return words[i + 1]
  }
  return undefined
}

/** A shell's `-c` script; `operand` when it runs a script file instead (unreadable here). */
function shellScript(words: string[]): { script?: string; operand: boolean } {
  let hasC = false
  /** `-s`: the script comes on standard input even when arguments follow. */
  let hasS = false
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i]
    if (w === '--' || w === '-') {
      const next = words[i + 1]
      if (hasC && next !== undefined) return { script: next, operand: true }
      return { operand: next !== undefined && !hasS }
    }
    if (/^[-+]o$/.test(w) || /^[-+]O$/.test(w) || w === '--rcfile' || w === '--init-file') {
      i += 1
      continue
    }
    if (w.startsWith('--')) {
      if (w === '--command') hasC = true
      continue
    }
    if (/^[-+][a-zA-Z]+$/.test(w)) {
      if (w.startsWith('-') && w.includes('c')) hasC = true
      if (w.startsWith('-') && w.includes('s')) hasS = true
      // `-euo pipefail`: a cluster ending in o or O takes the next word.
      if (/[oO]$/.test(w)) i += 1
      continue
    }
    return hasC ? { script: w, operand: true } : { operand: !hasS }
  }
  return { operand: false }
}

/** `ssh [options] [user@]host [command…]`: the host and the remote command, if any. */
export function sshCommand(args: string[]): { host: string; command?: string } | undefined {
  const takes = 'BbcDEeFIiJLlmOoPpQRSWw'
  let noCommand = false
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i]
    if (w === '--') {
      const host = args[i + 1]
      if (!host) return undefined
      const rest = args.slice(i + 2)
      return { host, command: rest.length && !noCommand ? rest.join(' ') : undefined }
    }
    if (w.startsWith('-') && w.length > 1) {
      for (let k = 1; k < w.length; k += 1) {
        const flag = w[k]
        if (flag === 'N' || flag === 'W' || flag === 's') noCommand = true
        if (takes.includes(flag)) {
          if (k === w.length - 1) i += 1
          break
        }
      }
      continue
    }
    const rest = args.slice(i + 1)
    return { host: w, command: rest.length && !noCommand ? rest.join(' ') : undefined }
  }
  return undefined
}

