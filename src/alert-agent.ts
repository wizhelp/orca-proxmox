// Starts the alert agent (see features/alert-agent.ts for the rules and the prompt): checks the
// settings, the cooldown and the cap, revalidates the workspace, records the launch in storage
// before starting it (so a restart never starts it twice) and logs every launch and skip.
// Dependencies are passed in, so tests drive it.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { EstateSnapshot } from './model'
import type { AlertAgentAnswer } from './protocol'
import type { Alert } from './features/alerts'
import {
  AGENT_SETTING_KEYS,
  buildAgentPrompt,
  launchesToday,
  parseAgentSettings,
  decide,
  promptData,
  readAgentState,
  recordLaunch,
  SKIP_TEXT,
  TITLE_MAX,
  type AgentSettings,
  type AgentState,
  type EstateContext
} from './features/alert-agent'

export type Workspace = { id: string; name: string; project?: string | null }

export type AlertAgentDeps = {
  settings: () => Promise<AgentSettings>
  readState: () => Promise<unknown>
  writeState: (state: AgentState) => Promise<void>
  /** Whether this Orca can list workspaces and launch agents (host API, capabilities). */
  canLaunch: () => boolean
  /** `workspace.list`, or null when it cannot be read. */
  workspaces: () => Promise<Workspace[] | null>
  launch: (params: { workspaceId: string; agent: string; prompt: string }) => Promise<{ terminalId?: string }>
  notify: (title: string, body: string) => Promise<void>
  log: (message: string) => void
  /** The estate file another feature keeps for agents, when it exists. */
  estateFile?: () => Promise<string | undefined>
  /** Secrets known to the worker, kept out of the prompt. */
  secrets?: () => Iterable<string>
  now?: () => number
}

export class AlertAgent {
  constructor(private readonly deps: AlertAgentDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  async state(): Promise<AgentState> {
    return readAgentState(await this.deps.readState().catch(() => null))
  }

  /**
   * The alerts of one refresh (as notified, before bundling) and the estate they came from.
   * Never throws: a failure is logged.
   */
  async handle(alerts: readonly Alert[], snapshot: EstateSnapshot | null): Promise<void> {
    try {
      await this.run(alerts, snapshot)
    } catch (error) {
      this.deps.log(`Alert agent: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async run(alerts: readonly Alert[], snapshot: EstateSnapshot | null): Promise<void> {
    if (!alerts.length) return
    const settings = await this.deps.settings()
    if (!settings.enabled) return
    const now = this.now()
    let state = await this.state()
    const { launch, skipped } = decide(state, alerts, settings, now)
    const secrets = [...(this.deps.secrets?.() ?? [])]
    const label = (a: Alert) => promptData(a.title, 120, secrets)
    for (const s of skipped) this.deps.log(`Alert agent skipped "${label(s.alert)}": ${SKIP_TEXT[s.reason]}.`)
    if (skipped.some((s) => s.reason === 'no-workspace')) {
      await this.notifyOnce(state, 'no-workspace', 'Proxmox alert agent: no workspace', 'Choose the workspace for alert agents in the Proxmox panel (Settings) or with the palette command.')
      return
    }
    if (!launch.length) return

    if (!this.deps.canLaunch()) {
      this.deps.log('Alert agent not started: this Orca cannot launch agents for plugins (agent.launch or workspace.list is missing, or not granted).')
      await this.notifyOnce(state, 'unavailable', 'Proxmox alert agent unavailable', 'This Orca cannot start agents for plugins. Update Orca, or approve the plugin’s agent access, to use alert agents.')
      return
    }
    const list = await this.deps.workspaces().catch(() => null)
    if (!list || !list.some((w) => w.id === settings.workspaceId)) {
      this.deps.log(`Alert agent not started: ${list ? 'the chosen workspace no longer exists' : 'the workspace list could not be read'}.`)
      if (list) await this.notifyOnce(state, `gone:${settings.workspaceId}`, 'Proxmox alert agent: workspace gone', 'The workspace chosen for alert agents no longer exists. Choose another one in the Proxmox panel (Settings).')
      return
    }

    const estatePath = await this.deps.estateFile?.().catch(() => undefined)
    const estate: EstateContext = estatePath ? { path: estatePath } : snapshot ? { snapshot } : null
    const prompt = buildAgentPrompt({ alerts: launch, estate, now, secrets })
    const record = { at: now, keys: launch.map((a) => a.key), kinds: launch.map((a) => a.kind), title: promptData(launch[0].title, TITLE_MAX, secrets), agent: settings.agent, workspaceId: settings.workspaceId }
    // Recorded first: a worker stopped while the agent starts does not start it again.
    state = recordLaunch(state, record)
    await this.deps.writeState(state)
    try {
      const { terminalId } = await this.deps.launch({ workspaceId: settings.workspaceId, agent: settings.agent, prompt })
      // It works: a later problem is notified again.
      const { notified: _, ...rest } = state
      state = { ...rest, launches: state.launches.map((l) => (l === record && terminalId ? { ...l, terminalId } : l)) }
      await this.deps.writeState(state).catch(() => undefined)
      this.deps.log(`Alert agent started (${settings.agent}) for ${launch.length === 1 ? `"${label(launch[0])}"` : `${launch.length} alerts: ${launch.map(label).join('; ')}`}.`)
    } catch (error) {
      const message = promptData(error instanceof Error ? error.message : String(error), 200, secrets)
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : ''
      // Not started: the alerts may start one when they fire again.
      state = { ...state, launches: state.launches.filter((l) => l !== record) }
      await this.deps.writeState(state).catch(() => undefined)
      this.deps.log(`Alert agent could not start: ${code ? `${code}: ` : ''}${message}`)
      if (code === 'unknown_method' || code === 'capability_denied' || code === 'not_permitted') {
        await this.notifyOnce(state, 'unavailable', 'Proxmox alert agent unavailable', 'This Orca cannot start agents for plugins. Update Orca, or approve the plugin’s agent access, to use alert agents.')
      }
    }
  }

  /** Notifies `reason` unless it was the last one notified (reset by the next launch). */
  private async notifyOnce(state: AgentState, reason: string, title: string, body: string): Promise<void> {
    if (state.notified === reason) return
    await this.deps.writeState({ ...state, notified: reason }).catch(() => undefined)
    await this.deps.notify(title, body).catch((e: unknown) => this.deps.log(`Notification: ${String(e)}`))
  }
}

// ---- wiring into the worker ----

export const ALERT_AGENT_STATE_KEY = 'alertAgent.state'
export const ALERT_AGENT_COMMAND = 'proxmox.alertAgentWorkspace'

/** Whether this Orca has the host methods and the plugin was granted what they need. */
export function agentHostReady(orca: Pick<OrcaWorkerApi, 'host' | 'grantedCapabilities'>): boolean {
  const granted = orca.grantedCapabilities ?? []
  return orca.host.has('agent.launch') && orca.host.has('workspace.list') && granted.includes('agent:launch') && granted.includes('workspace:read')
}

/**
 * Registers the panel requests and the palette command, and answers the alerts the background
 * loop raises. `estateFile`: the file another feature keeps for agents, when it exists.
 */
export function registerAlertAgent(
  orca: OrcaWorkerApi,
  opts: { log: (message: string) => void; notify: (title: string, body: string) => Promise<void>; secrets: () => Iterable<string>; estateFile?: () => Promise<string | undefined> }
): AlertAgent {
  const settings = async () => parseAgentSettings((await orca.settings.get()) as Record<string, unknown>)
  const workspaces = async (): Promise<Workspace[] | null> => {
    if (!orca.host.has('workspace.list')) return null
    const { workspaces } = await orca.host.call('workspace.list')
    return workspaces.map((w) => ({ id: w.id, name: w.name, project: w.project ?? null }))
  }
  const agent = new AlertAgent({
    settings,
    readState: () => orca.storage.get(ALERT_AGENT_STATE_KEY),
    writeState: (state) => orca.storage.set(ALERT_AGENT_STATE_KEY, state as unknown as JsonValue),
    canLaunch: () => agentHostReady(orca),
    workspaces,
    launch: (params) => orca.host.call('agent.launch', params),
    notify: opts.notify,
    log: opts.log,
    secrets: opts.secrets,
    ...(opts.estateFile ? { estateFile: opts.estateFile } : {})
  })

  const answer = async (): Promise<AlertAgentAnswer> => {
    const s = await settings()
    const available = agentHostReady(orca)
    const list = available ? await workspaces().catch(() => null) : null
    const state = await agent.state()
    const name = (w: Workspace) => promptData(w.name, 80)
    return {
      enabled: s.enabled,
      kinds: s.kinds,
      agent: s.agent,
      cooldownHours: s.cooldownHours,
      dailyCap: s.dailyCap,
      available,
      workspaceId: s.workspaceId,
      workspaceName: (() => {
        const w = list?.find((x) => x.id === s.workspaceId)
        return w ? name(w) : null
      })(),
      workspaces: (list ?? []).slice(0, 200).map((w) => ({ id: w.id, name: name(w), ...(w.project ? { project: promptData(w.project, 80) } : {}) })),
      recent: state.launches.slice(0, 10).map((l) => ({ at: l.at, title: l.title, kinds: l.kinds, agent: l.agent, alerts: l.keys.length })),
      today: launchesToday(state, Date.now())
    }
  }
  const choose = async (workspaceId: string): Promise<void> => {
    if (workspaceId) {
      const list = await workspaces()
      if (!list?.some((w) => w.id === workspaceId)) throw new Error('That workspace is not listed by Orca.')
    }
    await orca.settings.set(AGENT_SETTING_KEYS.workspaceId, workspaceId)
    opts.log(workspaceId ? 'Alert agents will start in the chosen workspace.' : 'No workspace is chosen for alert agents any more.')
  }

  orca.panels.handle('alertAgent.get', () => answer())
  orca.panels.handle('alertAgent.setWorkspace', async (input) => {
    const id = typeof input?.workspaceId === 'string' ? input.workspaceId : ''
    if (id.length > 300) throw new Error('Invalid workspace id.')
    await choose(id)
    return answer()
  })
  // The palette: the workspace in front becomes the one alert agents start in.
  orca.commands.register(ALERT_AGENT_COMMAND, async () => {
    if (!agentHostReady(orca)) return 'This Orca cannot start agents for plugins: update Orca, or approve the plugin’s agent access.'
    const context = await orca.host.call('workspace.readContext')
    const id = context?.workspaceId
    const list = await workspaces()
    const match = id ? list?.find((w) => w.id === id) : undefined
    if (!match) return 'Focus a workspace first, or choose one in the Proxmox panel (Settings, Alert agents).'
    await choose(match.id)
    return `Alert agents will start in ${promptData(match.name, 80)}.`
  })
  return agent
}
