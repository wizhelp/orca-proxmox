// The command guard in the worker: its settings, what it knows of the estate (kept in plugin
// storage so it answers right after a restart), the `agent.tool.before` hook, and the log line and
// notification for every block. The decision itself is pure (hook.ts) and never waits on anything
// but the plugin's own settings, so it answers well within Orca's 2 s.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { ConnectionConfig, EstateSnapshot } from '../model'
import { decide, excerpt, type GuardConfig, type GuardDecision, type ToolEvent } from './hook'
import { buildIndex, EMPTY_INDEX, type GuardIndex } from './places'
import { DEFAULT_RULES_TEXT, parseRules } from './rules'

export const GUARD_INDEX_KEY = 'commandGuard.index'
export const RESET_RULES_COMMAND = 'proxmox.resetCommandGuardRules'

export type GuardDeps = {
  log: (text: string) => void
  /** Masks known secrets and token-like text, then cuts to `max`. */
  scrub: (text: string, max: number) => string
  now: () => number
  /** Reads the estate in the background (the guard knows nothing yet). */
  refresh: () => void
}

export type CommandGuard = {
  /** A new estate read: what the guard knows from now on. */
  estate(snap: EstateSnapshot, connections: readonly ConnectionConfig[]): void
}

/** The settings as the guard uses them; anything unexpected falls back to the default. */
export function guardConfig(raw: Record<string, unknown>): GuardConfig & { rulesText: string; problems: string[] } {
  const rulesText = typeof raw.commandGuardRules === 'string' ? raw.commandGuardRules : DEFAULT_RULES_TEXT
  const { rules, problems } = parseRules(rulesText)
  return {
    enabled: raw.commandGuard === true,
    mode: raw.commandGuardMode === 'warn' ? 'warn' : 'block',
    everywhere: raw.commandGuardEverywhere === true,
    rules,
    rulesText,
    problems
  }
}

function isIndex(value: unknown): value is GuardIndex {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.builtAt === 'number' && !!v.names && typeof v.names === 'object' && Array.isArray(v.guests) && !!v.orcaHosts && typeof v.orcaHosts === 'object' && !!v.workspaces && typeof v.workspaces === 'object'
}

/** One notification per rule, target and outcome in this window. */
const NOTIFY_QUIET_MS = 30_000
/** At most one background read a minute when the guard knows nothing yet. */
const REFRESH_QUIET_MS = 60_000

export function startCommandGuard(orca: OrcaWorkerApi, deps: GuardDeps): CommandGuard {
  let config: ReturnType<typeof guardConfig> = guardConfig({})
  let index: GuardIndex = EMPTY_INDEX
  /** The index without its time, to tell a changed estate; and what storage holds. */
  let indexJson = ''
  let storedJson = ''
  let loggedProblems = ''
  let loggedState = ''
  let lastRefresh = -Infinity
  const notified = new Map<string, number>()

  const loadConfig = async () => {
    try {
      config = guardConfig((await orca.settings.get()) as Record<string, unknown>)
    } catch (error) {
      deps.log(`Command guard: could not read its settings (${error instanceof Error ? error.message : String(error)}); it stays as it was`)
      return
    }
    const state = config.enabled ? `on (${config.mode === 'warn' ? 'warn only' : 'blocking'}, ${config.rules.length} rules${config.everywhere ? ', everywhere' : ''})` : 'off'
    if (state !== loggedState) {
      if (loggedState || config.enabled) deps.log(`Command guard: ${state}`)
      loggedState = state
    }
    const problems = config.problems.join('; ')
    if (config.enabled && problems && problems !== loggedProblems) deps.log(`Command guard rules: ${problems}`)
    loggedProblems = problems
  }
  let ready = loadConfig()
  orca.settings.onDidChange?.(() => {
    ready = loadConfig()
  })

  const loadIndex = (async () => {
    try {
      const stored = await orca.storage.get(GUARD_INDEX_KEY)
      // An estate read since the worker started wins over the stored one.
      if (isIndex(stored) && index === EMPTY_INDEX) {
        index = stored
        indexJson = storedJson = JSON.stringify({ ...stored, builtAt: 0 })
      }
    } catch {
      // Nothing stored or storage unavailable: the next estate read fills it.
    }
  })()

  const notify = (title: string, body: string) => {
    if (!orca.host.has('notifications.show')) return
    void orca.host.call('notifications.show', { title, body: deps.scrub(body, 300) }).catch(() => undefined)
  }

  const report = (event: ToolEvent, decision: Exclude<GuardDecision, { action: 'pass' }>) => {
    const { hit } = decision
    const command = deps.scrub(excerpt(hit.command, 200), 200)
    const agent = excerpt(String(event.agent || 'agent'), 40)
    const what = {
      deny: 'blocked',
      warn: 'would block (warn only)',
      report: `would block, but ${agent} does not wait for Orca, so it was not stopped:`
    }[decision.action]
    deps.log(`Command guard: ${what} "${command}" (rule ${hit.rule}) on ${hit.target}; agent ${agent}, tool ${excerpt(String(event.tool), 40)}`)
    const key = `${decision.action}|${hit.rule}|${hit.target}`
    const now = deps.now()
    if ((notified.get(key) ?? -Infinity) > now - NOTIFY_QUIET_MS) return
    notified.set(key, now)
    if (notified.size > 200) notified.clear()
    const title = decision.action === 'deny' ? 'Proxmox: command blocked' : decision.action === 'warn' ? 'Proxmox: risky command (warn only)' : 'Proxmox: risky command not stopped'
    const tail = decision.action === 'deny' ? '' : decision.action === 'warn' ? ' It ran: the guard only warns.' : ` ${agent} does not wait for Orca's answer, so it ran.`
    notify(title, `${agent} ran "${command}" on ${hit.target} (rule ${hit.rule}).${tail}`)
  }

  if (typeof orca.hooks?.on === 'function') {
    orca.hooks.on('agent.tool.before', async (event) => {
      await ready
      if (!config.enabled) return
      await loadIndex
      if (index.builtAt === 0) {
        const now = deps.now()
        if (now - lastRefresh > REFRESH_QUIET_MS) {
          lastRefresh = now
          deps.log('Command guard: no estate read yet, so only "everywhere" checks apply; reading it now')
          deps.refresh()
        }
      }
      const decision = decide(event as ToolEvent, config, index)
      if (decision.action === 'pass') return
      // Decided: the log line and notification never hold the answer up.
      report(event as ToolEvent, decision)
      if (decision.action === 'deny') return { deny: deps.scrub(decision.reason, 600) }
    })
  }

  orca.commands.register(RESET_RULES_COMMAND, async () => {
    await orca.settings.set('commandGuardRules', DEFAULT_RULES_TEXT)
    deps.log('Command guard: rules reset to the defaults')
    return 'The command guard rules are the defaults again.'
  })

  return {
    estate(snap, connections) {
      const next = buildIndex(snap, connections, deps.now())
      // The Orca inventory could not be read this time: where Orca runs has not changed for that.
      if (snap.orca?.error && !snap.orca.hosts.length) {
        next.orcaHosts = index.orcaHosts
        next.workspaces = index.workspaces
      }
      const json = JSON.stringify({ ...next, builtAt: 0 })
      index = json === indexJson ? { ...index, builtAt: next.builtAt } : next
      indexJson = json
      // Kept only while the guard is on: it is what answers right after a restart.
      if (config.enabled && json !== storedJson) {
        storedJson = json
        void orca.storage.set(GUARD_INDEX_KEY, next as unknown as JsonValue).catch(() => {
          storedJson = ''
        })
      }
    }
  }
}
