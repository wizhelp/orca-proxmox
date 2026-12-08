// What deserves an Orca notification between two refreshes, debounced. Pure: the worker keeps the
// state between calls and shows the alerts.
import type { EstateSnapshot, SourceError } from '../model'
import { diskWarnings } from './capacity'
import { isBackupTask, taskLabel } from './insights'
import { CERT_ALERT_DAYS, certDate, certDays, certText } from './health'

export type AlertKind = 'remoteOffline' | 'guestStopped' | 'backupFailed' | 'backupStale' | 'diskFull' | 'connectionDown' | 'backOnline' | 'certExpiring' | 'quorumLost'

export type Alert = { kind: AlertKind; key: string; title: string; body: string }

/** What the detector remembers: how many refreshes in a row each problem was seen, and what was told. */
export type AlertState = {
  /** Problem key -> consecutive refreshes it was seen. */
  seen: Record<string, number>
  /** Problem keys already notified; cleared when the problem goes away. */
  told: string[]
  /** Guests seen running last time, to notice one that stops. */
  running: string[]
  /** Newest task start seen (kept for states saved before `done`). */
  tasksSince: number
  /** UPIDs of the listed tasks already seen finished: a task is judged once, when it ends. */
  done?: string[]
  /** Whether a first snapshot was seen: the first one only sets the baseline. */
  primed: boolean
  /** The configuration (connectionScope) this state belongs to. */
  scope?: string
  /** The connection itself failing: failed refreshes in a row, since when, and whether it was told. */
  down?: DownState
}

export type DownState = { failures: number; since: number; told: boolean }

export const EMPTY_ALERT_STATE: AlertState = { seen: {}, told: [], running: [], tasksSince: 0, done: [], primed: false }

/** Refreshes in a row a problem must be seen before it is told (a blip is not an outage). */
const CONFIRM = 2

/** A disk this full, or full within this many days at the recent rate, is an alert. */
export const DISK_FULL = 0.9
export const DISK_FULL_DAYS = 3
/** A disk already told stays told until its use falls below this (no alert per wobble around 90 %). */
const DISK_FULL_CLEAR = 0.85

const percent = (share: number) => `${Math.round(share * 100)} %`

export function detectAlerts(state: AlertState, snap: EstateSnapshot, muted: Partial<Record<AlertKind, boolean>> = {}): { alerts: Alert[]; state: AlertState } {
  const problems = new Map<string, Alert>()
  for (const r of snap.remotes) {
    if (!r.online) problems.set(`remote|${r.id}`, { kind: 'remoteOffline', key: `remote|${r.id}`, title: `${r.id} is unreachable`, body: 'PDM cannot reach this remote; the Proxmox panel shows why.' })
  }
  const runningNow = new Set(snap.guests.filter((g) => g.status === 'running').map((g) => g.key))
  const onlineRemotes = new Set(snap.remotes.filter((r) => r.online).map((r) => r.id))
  // A guest that was running and now is not (on a remote that is still reachable).
  const stoppedNow = [...state.running, ...Object.keys(state.seen).filter((k) => k.startsWith('stopped|')).map((k) => k.slice(8))]
  for (const key of new Set(stoppedNow)) {
    const g = snap.guests.find((x) => x.key === key)
    if (!g || runningNow.has(key) || !onlineRemotes.has(g.remote)) continue
    problems.set(`stopped|${key}`, { kind: 'guestStopped', key: `stopped|${key}`, title: `${g.type === 'qemu' ? 'VM' : 'CT'} ${g.name} (${g.vmid}) stopped`, body: `It was running on ${g.remote}/${g.node}; now it is ${g.status}.` })
  }
  for (const g of snap.guests) {
    // A backup that went stale; guests never backed up are not news.
    if (g.template || g.backupState !== 'stale') continue
    {
      problems.set(`stale|${g.key}`, { kind: 'backupStale', key: `stale|${g.key}`, title: `Backup of ${g.name} (${g.vmid}) is stale`, body: `No backup in the last ${snap.backups.staleHours} h${g.lastBackupWhere ? `; the newest is in ${g.lastBackupWhere}` : ''}.` })
    }
  }

  for (const w of diskWarnings(snap)) {
    const key = `disk|${w.key}`
    const soon = w.fullInDays !== undefined && w.fullInDays <= DISK_FULL_DAYS
    if (!(w.usage >= DISK_FULL || soon || (state.told.includes(key) && w.usage >= DISK_FULL_CLEAR))) continue
    const when = w.fullInDays !== undefined ? `, full in about ${Math.max(1, Math.round(w.fullInDays))} day${Math.round(w.fullInDays) > 1 ? 's' : ''} at the recent rate` : ''
    problems.set(key, { kind: 'diskFull', key, title: `${w.label} is ${percent(w.usage)} full`, body: `${percent(w.usage)} used${when}; free space before writes fail.` })
  }

  // A certificate expiring within a week (or expired), told once until it is renewed.
  for (const h of snap.hosts) {
    if (!h.cert || !h.node || certDays(h.cert, snap.fetchedAt) >= CERT_ALERT_DAYS) continue
    const key = `cert|${h.key}`
    const name = h.remoteType === 'pbs' ? h.remote : `${h.remote}/${h.node}`
    problems.set(key, { kind: 'certExpiring', key, title: `Certificate of ${name} ${certText(h.cert, snap.fetchedAt)}`, body: `Its API certificate is valid until ${certDate(h.cert)}; renew it before clients refuse the connection.` })
  }
  // A PVE cluster without quorum (confirmed over two refreshes): its nodes refuse most changes.
  for (const r of snap.remotes) {
    if (!r.online || !r.quorum || r.quorum.quorate) continue
    const key = `quorum|${r.id}`
    problems.set(key, { kind: 'quorumLost', key, title: `${r.id} lost quorum`, body: 'The cluster reports no quorum: guests keep running, but starting, migrating and changing them is refused until enough nodes are back.' })
  }

  const alerts: Alert[] = []
  const seen: Record<string, number> = {}
  const told = new Set(state.told)
  for (const [key, alert] of problems) {
    seen[key] = (state.seen[key] ?? 0) + 1
    // Stale backups and certificates need no confirmation: they come from slow scans, not a single refresh.
    const confirmed = alert.kind === 'backupStale' || alert.kind === 'certExpiring' || seen[key] >= CONFIRM
    if (state.primed && confirmed && !told.has(key)) {
      told.add(key)
      if (!muted[alert.kind]) alerts.push(alert)
    }
  }
  for (const key of [...told]) {
    if (problems.has(key) || key.startsWith('task|')) continue
    told.delete(key)
    // A remote that was told unreachable and is back: say so (when both notices are wanted).
    const remote = key.startsWith('remote|') ? snap.remotes.find((r) => r.id === key.slice(7)) : undefined
    if (remote?.online && !muted.remoteOffline && !muted.backOnline) {
      alerts.push({ kind: 'backOnline', key: `up|${remote.id}`, title: `${remote.id} is reachable again`, body: 'PDM reaches this remote again.' })
    }
  }

  // Failed backup tasks, each once, when they finish: by UPID, not by start time, so a backup
  // seen running on one refresh and failed on the next is still told. Two failing in the same
  // second are two UPIDs, so two alerts.
  const tasks = snap.tasks ?? []
  const newest = tasks.reduce((m, t) => Math.max(m, t.start), state.tasksSince)
  const finished = tasks.filter((t) => t.state !== 'running')
  // States from before `done`: tasks that started before the old watermark count as handled.
  const done = new Set(state.done ?? finished.filter((t) => t.start <= state.tasksSince).map((t) => t.key))
  for (const t of finished) {
    if (done.has(t.key)) continue
    done.add(t.key)
    if (!state.primed || !isBackupTask(t) || t.state !== 'failed') continue
    const key = `task|${t.key}`
    if (told.has(key)) continue
    told.add(key)
    if (!muted.backupFailed) alerts.push({ kind: 'backupFailed', key, title: `${taskLabel(t)} failed on ${t.remote}`, body: `${t.id ? `Guest ${t.id}: ` : ''}the task ended with an error; the Proxmox panel's Tasks tab shows it.` })
  }
  // Keep the told list short: task keys only matter while the task can still show up.
  const taskKeys = new Set(tasks.map((t) => `task|${t.key}`))
  const keep = [...told].filter((k) => !k.startsWith('task|') || taskKeys.has(k))

  return {
    alerts,
    // Only UPIDs still listed: one that dropped off the list cannot come back.
    state: { seen, told: keep, running: [...runningNow], tasksSince: newest, done: finished.map((t) => t.key).filter((k) => done.has(k)), primed: true }
  }
}

/** Failed refreshes in a row before the connection itself is told down (a blip is not an outage). */
export const DOWN_CONFIRM = 2

/**
 * Error kinds that mean the connection is set up but its data does not arrive. Missing or
 * invalid settings are what the panel asks about; they are not an outage.
 */
export function isOutage(error: SourceError): boolean {
  return error.kind !== 'not-configured' && error.kind !== 'invalid-config' && error.kind !== 'secrets-unavailable'
}

/** One failed refresh of the connection itself: count it, and tell once it is confirmed. */
export function connectionFailed(down: DownState | undefined, error: SourceError, now: number, muted: Partial<Record<AlertKind, boolean>> = {}): { alert?: Alert; down: DownState } {
  const next: DownState = { failures: (down?.failures ?? 0) + 1, since: down?.since ?? now, told: down?.told ?? false }
  if (next.told || next.failures < DOWN_CONFIRM) return { down: next }
  next.told = true
  if (muted.connectionDown) return { down: next }
  const body = [error.message.replace(/\.?$/, '.'), error.hint].filter(Boolean).join(' ')
  return { down: next, alert: { kind: 'connectionDown', key: 'connection', title: 'Proxmox connection down', body } }
}

/** A refresh worked again: the notice that the connection is back, when its outage was told. */
export function connectionRecovered(down: DownState | undefined, now: number, muted: Partial<Record<AlertKind, boolean>> = {}): Alert | undefined {
  if (!down?.told || muted.connectionDown || muted.backOnline) return undefined
  return { kind: 'backOnline', key: 'connection-up', title: 'Proxmox connection back', body: `Refreshes work again after ${down.failures} failed in a row (down ${duration(now - down.since)}).` }
}

/** `40 s`, `12 min`, `3 h 5 min`. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

/** Many alerts at once become one summary, so a big outage is one notification, not twenty. */
export function bundle(alerts: Alert[], max = 3): Alert[] {
  if (alerts.length <= max) return alerts
  return [
    {
      kind: alerts[0].kind,
      key: 'bundle',
      title: `${alerts.length} Proxmox alerts`,
      body: alerts
        .slice(0, 5)
        .map((a) => a.title)
        .join('; ') + (alerts.length > 5 ? '; …' : '')
    }
  ]
}
