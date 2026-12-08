// Writes the estate file for agents (features/estate-file.ts) to a fixed, per-user folder beside
// the worker's key file: atomically (a temporary file, then a rename), mode 0600 where the OS has
// modes, and only when its content changed or the heartbeat is due.
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { contentKey, estateFileMarkdown, estateJson, HEARTBEAT_MS, type EstateFileInput } from './features/estate-file'
import { keyFile } from './vault'

/**
 * The folder: `<config>/orca-proxmox-visualizer/estate`, where `<config>` is
 * `~/Library/Application Support` (macOS), `%LOCALAPPDATA%` (Windows) or `$XDG_CONFIG_HOME`
 * (else `~/.config`). Its own folder, so an agent can be allowed to read it without the key file.
 */
export function estateDir(): string {
  return join(dirname(keyFile()), 'estate')
}

export const ESTATE_FILES = { markdown: 'estate.md', json: 'estate.json' } as const

export type EstateFileFs = {
  mkdir: (path: string) => Promise<void>
  /** Writes a new file (never an existing one) with mode 0600. */
  writeNew: (path: string, data: string) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  remove: (path: string) => Promise<void>
}

export const nodeEstateFs: EstateFileFs = {
  mkdir: async (path) => {
    await mkdir(path, { recursive: true, mode: 0o700 })
    await chmod(path, 0o700).catch(() => undefined)
  },
  writeNew: async (path, data) => {
    await writeFile(path, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    // The umask may have taken bits away, never added: make sure it is exactly 0600.
    await chmod(path, 0o600).catch(() => undefined)
  },
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, { force: true })
}

export class EstateFileWriter {
  private lastKey: string | undefined
  private lastWrite = 0
  /** One write at a time; a newer one waits for the one in flight. */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly deps: {
      dir: () => string
      fs?: EstateFileFs
      log: (message: string) => void
    }
  ) {}

  private get fs(): EstateFileFs {
    return this.deps.fs ?? nodeEstateFs
  }

  /** Where the files are. */
  paths(): { dir: string; markdown: string; json: string } {
    const dir = this.deps.dir()
    return { dir, markdown: join(dir, ESTATE_FILES.markdown), json: join(dir, ESTATE_FILES.json) }
  }

  /** Writes both files when their content changed or the heartbeat is due; true when it wrote. */
  update(input: EstateFileInput): Promise<boolean> {
    const run = this.chain.then(() => this.write(input))
    this.chain = run.catch(() => undefined)
    return run
  }

  private async write(input: EstateFileInput): Promise<boolean> {
    const json = estateJson(input)
    const key = contentKey(json)
    if (key === this.lastKey && input.now - this.lastWrite < HEARTBEAT_MS) return false
    const markdown = estateFileMarkdown(input, json)
    const { dir, markdown: mdPath, json: jsonPath } = this.paths()
    try {
      await this.fs.mkdir(dir)
      // JSON first: an agent that finds the Markdown newer than the JSON reads a pair being written.
      await this.atomic(jsonPath, `${JSON.stringify(json, null, 2)}\n`)
      await this.atomic(mdPath, markdown)
    } catch (error) {
      // Logged once per kind of failure, not on every refresh.
      const message = `Could not write the estate file in ${dir}: ${error instanceof Error ? error.message : String(error)}`
      if (message !== this.lastError) this.deps.log(message)
      this.lastError = message
      return false
    }
    if (this.lastKey === undefined || this.lastError) this.deps.log(`Estate file for agents written: ${mdPath} and ${ESTATE_FILES.json}`)
    this.lastError = undefined
    this.lastKey = key
    this.lastWrite = input.now
    return true
  }

  private lastError: string | undefined

  private async atomic(path: string, data: string): Promise<void> {
    const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await this.fs.writeNew(temp, data)
      await this.fs.rename(temp, path)
    } catch (error) {
      await this.fs.remove(temp).catch(() => undefined)
      throw error
    }
  }

  /** The setting was turned off: the files go, so no agent reads an estate that is no longer kept. */
  async remove(): Promise<void> {
    await this.chain
    const { markdown, json } = this.paths()
    const had = this.lastKey !== undefined
    this.lastKey = undefined
    this.lastWrite = 0
    await this.fs.remove(markdown).catch(() => undefined)
    await this.fs.remove(json).catch(() => undefined)
    if (had) this.deps.log('Estate file for agents removed (turned off in Settings)')
  }
}
