// What the worker does on its own while the plugin is enabled, panel open or not: keep the
// status-bar item current and raise alerts. Dependencies are passed in, so tests drive it.
import type { EstateResponse, EstateSnapshot, ErrorKind, PluginSettings, SourceError } from './model'
import { bundle, connectionFailed, connectionRecovered, detectAlerts, duration, EMPTY_ALERT_STATE, isOutage, type Alert, type AlertKind, type AlertState } from './features/alerts'
import { statusLine, type StatusLine } from './features/insights'

export type BackgroundDeps = {
  /** The estate as the panel would get it (cached refreshes are fine). */
  load: () => Promise<EstateResponse>
  settings: () => Promise<PluginSettings>
  statusBar: (line: StatusLine & { visible: boolean }) => Promise<void>
  notify: (title: string, body: string) => Promise<void>
  readState: () => Promise<AlertState | null>
  writeState: (state: AlertState) => Promise<void>
  log: (message: string) => void
  /** The clock, for how long the connection was down; Date.now when absent. */
  now?: () => number
  /** Every alert notified in one round, before bundling, with the estate it came from (the alert agent). */
  raised?: (alerts: Alert[], snapshot: EstateSnapshot | null) => Promise<void>
}

/** Seconds between background refreshes while the connection keeps failing: 30 s, 1, 2, 5, 10 min. */
export const BACKOFF_SECONDS = [30, 60, 120, 300, 600] as const

/** Failures that waiting helps with: the network, a server that does not answer, its certificate. */
const BACKOFF_KINDS = new Set<ErrorKind>(['unreachable', 'timeout', 'tls'])

export function mutedKinds(settings: PluginSettings): Partial<Record<AlertKind, boolean>> {
  return {
    remoteOffline: !settings.alertRemoteOffline,
    guestStopped: !settings.alertGuestStopped,
    backupFailed: !settings.alertBackupFailed,
    backupStale: !settings.alertBackupStale,
    diskFull: !settings.alertDiskFull,
    connectionDown: !settings.alertConnectionDown,
    backOnline: !settings.alertBackOnline,
    certExpiring: !settings.alertCertExpiring,
    quorumLost: !settings.alertQuorumLost
  }
}

export class Background {
  private state: AlertState | null = null
  /** `fetchedAt` of the last snapshot judged: a cached read of it is no new observation. */
  private judged: number | undefined
  /** A refresh failed since the last judged snapshot. */
  private gap = false
  /** Failed refreshes in a row that waiting may fix (unreachable, timeout, TLS): how far to back off. */
  private backoff = 0
  /** Bumped by reset(): a tick that started before it judges nothing. */
  private epoch = 0

  constructor(private readonly deps: BackgroundDeps) {}

  /** The connection changed: start over from a fresh baseline. */
  reset(): void {
    this.state = null
    this.judged = undefined
    this.gap = false
    this.backoff = 0
    this.epoch += 1
  }

  /**
   * Someone wants the estate now (the panel is open, or a refresh was forced): stop backing off.
   * True when the loop was backing off, so its next tick can be brought forward.
   */
  wake(): boolean {
    const was = this.backoff > 0
    this.backoff = 0
    return was
  }

  /** Seconds until the next tick: the refresh interval, or longer while the connection keeps failing. */
  delaySeconds(refreshSeconds: number): number {
    const base = Math.max(30, refreshSeconds)
    if (!this.backoff) return base
    return Math.max(base, BACKOFF_SECONDS[Math.min(this.backoff, BACKOFF_SECONDS.length) - 1])
  }

  /** One round: read the estate, update the status bar, tell what changed. */
  async tick(): Promise<void> {
    const epoch = this.epoch
    const settings = await this.deps.settings()
    const answer = await this.deps.load()
    // The connection changed while this refresh ran: its answer belongs to the old one.
    if (epoch !== this.epoch) return
    const snap = answer.state === 'ok' ? answer.snapshot : answer.state === 'error' ? (answer.lastGood ?? null) : null
    const error = answer.state === 'error' ? answer.error.message : answer.state === 'unconfigured' ? 'Not set up yet: open the Proxmox panel.' : undefined
    const line = statusLine(answer.state === 'ok' ? snap : null, error)
    await this.deps.statusBar({ ...line, visible: settings.statusBar }).catch((e: unknown) => this.deps.log(`Status bar: ${String(e)}`))
    const muted = mutedKinds(settings)
    if (answer.state !== 'ok') {
      if (answer.state !== 'error') return
      this.gap = true
      this.backoff = BACKOFF_KINDS.has(answer.error.kind) ? this.backoff + 1 : 0
      if (!isOutage(answer.error)) return
      // Each tick is one refresh that failed: a failure counts once, however long the wait before it.
      const prior = await this.prior()
      const { alert, down } = connectionFailed(prior.down, answer.error, this.now(), muted)
      if (epoch !== this.epoch) return
      this.state = { ...prior, down }
      await this.deps.writeState(this.state).catch(() => undefined)
      if (alert) {
        await this.tell([alert])
        await this.raise([alert], answer.lastGood ?? null)
      }
      return
    }
    this.backoff = 0
    const fresh = answer.snapshot
    if (fresh.fetchedAt === this.judged) return
    this.judged = fresh.fetchedAt

    let prior = await this.prior()
    // State of another configuration (another estate, or the same one saved again): a new baseline.
    if (prior.scope !== undefined && prior.scope !== fresh.connectionId) prior = EMPTY_ALERT_STATE
    const back = connectionRecovered(prior.down, this.now(), muted)
    // After a failed refresh the "seen twice in a row" count starts over: an outage is confirmed
    // by two consecutive measured snapshots, never across a gap.
    if (this.gap) {
      prior = { ...prior, seen: Object.fromEntries(Object.keys(prior.seen).map((k) => [k, 0])) }
      this.gap = false
    }
    const { alerts, state } = detectAlerts(prior, fresh, muted)
    if (epoch !== this.epoch) return
    this.state = { ...state, scope: fresh.connectionId }
    await this.deps.writeState(this.state).catch(() => undefined)
    await this.tell(back ? [back, ...alerts] : alerts)
    await this.raise(alerts, fresh)
  }

  private async raise(alerts: Alert[], snapshot: EstateSnapshot | null): Promise<void> {
    if (!alerts.length || !this.deps.raised) return
    await this.deps.raised(alerts, snapshot).catch((e: unknown) => this.deps.log(`Alert agent: ${String(e)}`))
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private async prior(): Promise<AlertState> {
    return this.state ?? (await this.deps.readState().catch(() => null)) ?? EMPTY_ALERT_STATE
  }

  private async tell(alerts: Alert[]): Promise<void> {
    for (const alert of bundle(alerts)) {
      await this.deps.notify(alert.title, alert.body).catch((e: unknown) => this.deps.log(`Notification: ${String(e)}`))
    }
  }
}

/**
 * The refresh log line: a failure is logged when it starts or changes (another kind or message),
 * not on every refresh that repeats it, and once more when refreshes work again.
 */
export class FailureLog {
  private readonly failing = new Map<string, { kind: ErrorKind; message: string; since: number }>()

  constructor(
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now
  ) {}

  /** A refresh of `scope` (from `where`) failed. */
  failed(scope: string, where: string, error: SourceError): void {
    const last = this.failing.get(scope)
    if (last && last.kind === error.kind && last.message === error.message) return
    this.failing.set(scope, { kind: error.kind, message: error.message, since: last?.since ?? this.now() })
    this.log(`Refresh from ${where} failed: ${error.kind}: ${error.message}${last ? '' : error.hint ? ` (${error.hint})` : ''}`)
  }

  /** A refresh of `scope` worked. */
  ok(scope: string, where: string): void {
    const last = this.failing.get(scope)
    if (!last) return
    this.failing.delete(scope)
    this.log(`Refresh from ${where} works again, after failing for ${duration(this.now() - last.since)}`)
  }

  /** The configuration changed: what failed before is not news about the new one. */
  clear(): void {
    this.failing.clear()
  }
}
