// Settings, "Alert agents" (opt-in): whether they are on, the workspace they start in (chosen
// here from Orca's workspace list) and the agents started lately. The rest of the options are
// in Orca's Settings, like the other plugin options.
import type { AlertAgentAnswer } from '../protocol'
import { actions, failure } from './app'
import { h } from './dom'
import { button, chip, select } from './parts'

let answer: AlertAgentAnswer | null = null
let loading = false
let error: string | null = null
let busy = false

async function load(): Promise<void> {
  if (loading) return
  loading = true
  try {
    answer = await orca.plugin.request('alertAgent.get')
    error = null
  } catch (e) {
    error = failure(e)
  } finally {
    loading = false
    actions.render()
  }
}

async function choose(workspaceId: string): Promise<void> {
  busy = true
  actions.render()
  try {
    answer = await orca.plugin.request('alertAgent.setWorkspace', { workspaceId })
    error = null
  } catch (e) {
    error = failure(e)
  } finally {
    busy = false
    actions.render()
  }
}

const KIND_LABEL: Record<string, string> = {
  backupFailed: 'backup failed',
  backupStale: 'backup stale',
  diskFull: 'disk almost full',
  guestStopped: 'guest stopped',
  connectionDown: 'connection down',
  remoteOffline: 'remote unreachable',
  certExpiring: 'certificate expiring',
  quorumLost: 'cluster quorum lost'
}

/** The fold's body; loads on first show, again with Reload. */
export function alertAgentBody(): (HTMLElement | null)[] {
  if (!answer && !loading && !error) void load()
  const a = answer
  const intro = h(
    'p',
    { class: 'muted small' },
    'Off by default. When an alert of the chosen kinds fires, Orca starts an agent in the workspace below that investigates read-only and ends with a short report. Turn it on and pick the kinds, agent, cooldown and daily cap in Orca: Settings → Plugins → Proxmox.'
  )
  if (!a) return [intro, error ? h('div', { class: 'bad-text small', role: 'status' }, error) : h('div', { class: 'muted small' }, 'Loading…')]
  const options = [{ value: '', label: 'No workspace' }, ...a.workspaces.map((w) => ({ value: w.id, label: w.project ? `${w.project} / ${w.name}` : w.name }))]
  if (a.workspaceId && !a.workspaces.some((w) => w.id === a.workspaceId)) options.push({ value: a.workspaceId, label: 'Chosen workspace (no longer listed)' })
  return [
    intro,
    h(
      'div',
      { class: 'toolbar' },
      chip(a.enabled ? 'on' : 'off', a.enabled ? 'ok' : 'plain'),
      a.enabled ? h('span', { class: 'small' }, `${a.kinds.map((k) => KIND_LABEL[k] ?? k).join(', ') || 'no kinds'}; ${a.agent}; ${a.cooldownHours} h cooldown; ${a.today}/${a.dailyCap} today`) : null
    ),
    a.available
      ? h(
          'div',
          { class: 'toolbar' },
          select('alert-agent-workspace', 'Workspace for alert agents', a.workspaceId, options, (v) => void choose(v), false),
          button('Reload', () => void load(), { icon: 'refresh', variant: 'ghost', iconOnly: true, title: 'Reload the workspaces', disabled: busy || loading })
        )
      : h('div', { class: 'warn-text small' }, 'This Orca cannot start agents for plugins: update Orca, or approve the plugin’s agent access.'),
    a.workspaceId && a.available && !a.workspaceName ? h('div', { class: 'warn-text small' }, 'The chosen workspace is no longer listed: choose another one.') : null,
    error ? h('div', { class: 'bad-text small', role: 'status' }, error) : null,
    a.recent.length
      ? h(
          'ul',
          { class: 'options small' },
          a.recent.map((l) => h('li', null, `${new Date(l.at).toLocaleString()}: ${l.title}${l.alerts > 1 ? ` (+${l.alerts - 1})` : ''} — ${l.agent}`))
        )
      : h('div', { class: 'muted small' }, 'No alert agent started yet.')
  ]
}
