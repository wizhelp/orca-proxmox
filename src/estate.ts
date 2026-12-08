// Builds an EstateSnapshot from a source: inventory every refresh, PBS snapshot lists and (for
// Orca awareness) node networks and guest configs on their own slower cadence, since they are the
// expensive part; concurrent callers share one refresh.
//
// Certificates, subscriptions, quorum and datastore job runs (health.ts) are read on the backup
// cadence too, but in the background: a refresh never waits for them, it shows the last read.
//
// Everything is scoped to one saved configuration (connectionScope): a refresh still running for
// a configuration that was replaced is aborted, and whatever it returns is never cached.
import { connectionScope, type ConnectionConfig, type DiskUnknown, type EstateSnapshot, type Guest, type PluginSettings, type Task } from './model'
import { attachBackups } from './proxmox/backups'
import { refreshGuestDisks, withDiskUsage, type DiskEntry } from './proxmox/agent'
import type { BackupScan, EstateSource, Inventory, MetricsScan, NetworkScan } from './proxmox/source'
import { emptyHealth, HealthGate, jobsFromTasks, type HealthScan } from './proxmox/health'

/** `fetchedAt`: the last attempt (paces the next); `scannedAt`: when `scan` was read. */
type BackupCache = { scope: string; fetchedAt: number; scannedAt?: number; scan?: BackupScan; error?: string }
type NetworkCache = { scope: string; fetchedAt: number; scan?: NetworkScan }
type MetricsCache = { scope: string; fetchedAt: number; scan?: MetricsScan; tasks?: Task[] }
type UpdatesCache = { scope: string; fetchedAt: number; hosts: Record<string, number> }
/** `fetchedAt`: the last read started (paces the next); `readAt`: when `scan` last arrived. */
type HealthCache = { scope: string; fetchedAt: number; readAt?: number; scan: HealthScan; error?: string }

/** RRD history has a point a minute: reading it more often adds nothing. */
const METRICS_EVERY_MS = 60 * 1000

/** A refresh of a configuration that was replaced meanwhile. */
export class StaleRefreshError extends Error {
  constructor() {
    super('The connection changed during the refresh.')
  }
}

export class EstateService {
  private backups: BackupCache | undefined
  private network: NetworkCache | undefined
  private metrics: MetricsCache | undefined
  private updates: UpdatesCache | undefined
  private health: HealthCache | undefined
  /** The health read in flight, if any; refreshes never wait for it. */
  private healthRead: Promise<void> | undefined
  /** Refused health calls, not asked again for 6 h: for one scope. */
  private gate: { scope: string; gate: HealthGate } | undefined
  private inflight: { scope: string; promise: Promise<EstateSnapshot> } | undefined
  private last: EstateSnapshot | undefined
  /** VM disk use from guest agents, per guest, and remotes that cannot answer: for one scope. */
  private disks: { scope: string; cache: Map<string, DiskEntry>; blocked: Map<string, { until: number; reason: DiskUnknown }> } | undefined
  /**
   * Every cluster remote seen readable under this configuration, with its server's own name: a
   * remote that is down now still claims the backups its name points at (backups.ts).
   */
  private seen: { scope: string; remotes: Map<string, { alias?: string; direct: boolean }> } | undefined
  /** Bumped by reset(): a build started under an older generation keeps nothing. */
  private generation = 0
  private abort = new AbortController()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (text: string) => void = () => undefined
  ) {}

  /** Settles when the health read in flight (if any) has landed; for tests and shutdown. */
  async whenHealthRead(): Promise<void> {
    await this.healthRead
  }

  /** The newest snapshot built, for showing beside an error. */
  get lastGood(): EstateSnapshot | undefined {
    return this.last
  }

  /** The cached snapshot when younger than `maxAgeMs`, else a fresh one. */
  async get(
    source: EstateSource,
    connection: ConnectionConfig,
    settings: PluginSettings,
    options: { force?: boolean; maxAgeMs: number }
  ): Promise<EstateSnapshot> {
    const scope = connectionScope(connection)
    const last = this.last
    if (!options.force && last && last.connectionId === scope && this.now() - last.fetchedAt < options.maxAgeMs) {
      return last
    }
    if (this.inflight && this.inflight.scope === scope) return this.inflight.promise
    const promise = this.build(source, connection, settings, options.force ?? false, this.generation, this.abort.signal)
    this.inflight = { scope, promise }
    try {
      return await promise
    } finally {
      if (this.inflight?.promise === promise) this.inflight = undefined
    }
  }

  /** Forget everything and abort the refresh in flight, e.g. after the connection changed. */
  /**
   * Who may own a backup, decided from what this configuration has shown, not from who answered
   * this refresh: the names of every cluster remote seen (and its server's own name), which of
   * them cannot be read now, and whether a source is down whose remotes were never seen at all.
   */
  private claimants(scope: string, inventory: Inventory): { aliases: Record<string, string>; unavailableRemotes: string[]; unknownSources: boolean } {
    if (this.seen?.scope !== scope) this.seen = { scope, remotes: new Map() }
    const seen = this.seen.remotes
    for (const r of inventory.remotes) if (r.online && r.type !== 'pbs') seen.set(r.id, { alias: r.alias, direct: !!r.direct })
    const online = new Set(inventory.remotes.filter((r) => r.online).map((r) => r.id))
    const unavailable = new Set<string>()
    let unknownSources = false
    for (const r of inventory.remotes) {
      if (r.online || r.type === 'pbs') continue
      if (r.direct && r.backupSource) {
        // A PDM connection that could not be read: its remotes are the PDM remotes seen before.
        const before = [...seen].filter(([id, m]) => !m.direct && !online.has(id)).map(([id]) => id)
        if (before.length === 0) unknownSources = true
        for (const id of before) unavailable.add(id)
      } else {
        // A cluster down now (listed offline by PDM, or a direct connection that failed); never
        // seen readable, its server's own name is unknown.
        if (r.direct && !seen.has(r.id)) unknownSources = true
        unavailable.add(r.id)
      }
    }
    // Seen before, missing now.
    for (const id of seen.keys()) if (!online.has(id) && !inventory.remotes.some((r) => r.id === id)) unavailable.add(id)
    const aliases: Record<string, string> = {}
    for (const [id, m] of seen) if (m.alias) aliases[id] = m.alias
    for (const r of inventory.remotes) if (r.alias) aliases[r.id] = r.alias
    return { aliases, unavailableRemotes: [...unavailable], unknownSources }
  }

  reset(): void {
    this.generation += 1
    this.abort.abort(new StaleRefreshError())
    this.abort = new AbortController()
    this.backups = undefined
    this.network = undefined
    this.metrics = undefined
    this.updates = undefined
    this.health = undefined
    this.healthRead = undefined
    this.gate = undefined
    this.disks = undefined
    this.seen = undefined
    this.last = undefined
    this.inflight = undefined
  }

  /**
   * Starts a health read when one is due (the backup cadence) and none is in flight; never waited
   * for. What it reads replaces what was read before, item by item: an item whose read failed for
   * another reason keeps its last value.
   */
  private startHealth(source: EstateSource, inventory: Inventory, scope: string, force: boolean, settings: PluginSettings, generation: number, signal: AbortSignal): void {
    if (!source.fetchHealth || this.healthRead) return
    const prev = this.health?.scope === scope ? this.health : undefined
    if (!force && prev && this.now() - prev.fetchedAt < settings.backupRefreshMinutes * 60 * 1000) return
    if (this.gate?.scope !== scope) this.gate = { scope, gate: new HealthGate(() => this.now(), (text) => this.log(text)) }
    const started = this.now()
    this.health = { scope, fetchedAt: started, readAt: prev?.readAt, scan: prev?.scan ?? emptyHealth(), error: prev?.error }
    const read = source
      .fetchHealth(inventory, this.gate.gate, signal)
      .then(
        (scan) => {
          if (generation !== this.generation) return
          this.health = { scope, fetchedAt: started, readAt: this.now(), scan: mergeHealth(prev?.scan, scan) }
        },
        (error: unknown) => {
          if (generation !== this.generation) return
          const text = error instanceof Error ? error.message : String(error)
          if (text !== prev?.error) this.log(`Certificates, subscriptions and quorum could not be read: ${text}`)
          this.health = { scope, fetchedAt: started, readAt: prev?.readAt, scan: prev?.scan ?? emptyHealth(), error: text }
        }
      )
      .finally(() => {
        if (this.healthRead === read) this.healthRead = undefined
      })
    this.healthRead = read
  }

  /** The last health read onto the inventory; datastore jobs it lacks come from the task list. When it was read. */
  private applyHealth(inventory: Inventory, scope: string, warnings: string[]): number | undefined {
    const health = this.health?.scope === scope ? this.health : undefined
    const scan = health?.scan
    if (scan) warnings.push(...scan.warnings)
    for (const host of inventory.hosts) {
      const h = scan?.hosts[host.key]
      if (h?.cert) {
        if ('value' in h.cert) host.cert = h.cert.value
        else host.certUnreadable = h.cert.unreadable
      }
      if (h?.subscription) {
        if ('value' in h.subscription) host.subscription = h.subscription.value
        else host.subscriptionUnreadable = h.subscription.unreadable
      }
    }
    for (const remote of inventory.remotes) {
      const q = scan?.remotes[remote.id]?.quorum
      // A direct PVE reads its quorum with every inventory: that is fresher.
      if (!q || remote.quorum || !remote.online) continue
      if ('value' in q) remote.quorum = q.value
      else remote.quorumUnreadable = q.unreadable
    }
    const fromTasks = jobsFromTasks(this.metrics?.scope === scope ? (this.metrics.tasks ?? []) : [])
    for (const store of inventory.datastores) {
      const read = scan?.datastores[store.key]?.jobs
      const known = read && 'value' in read ? read.value : {}
      const tasks = fromTasks[store.key] ?? {}
      const jobs = { ...tasks, ...known }
      if (Object.keys(jobs).length) store.jobs = jobs
      else if (read && 'unreadable' in read) store.jobsUnreadable = read.unreadable
    }
    return health?.readAt
  }

  private async build(
    source: EstateSource,
    connection: ConnectionConfig,
    settings: PluginSettings,
    force: boolean,
    generation: number,
    signal: AbortSignal
  ): Promise<EstateSnapshot> {
    const scope = connectionScope(connection)
    /** Throws once the configuration was replaced, so nothing of an old one is kept. */
    const live = () => {
      if (generation !== this.generation) throw new StaleRefreshError()
    }
    const inventory = await source.fetchInventory({ maxAgeSeconds: settings.refreshSeconds, signal })
    live()
    const warnings = [...inventory.warnings]
    this.startHealth(source, inventory, scope, force, settings, generation, signal)

    const cached = this.backups?.scope === scope ? this.backups : undefined
    const due = force || !cached || this.now() - cached.fetchedAt >= settings.backupRefreshMinutes * 60 * 1000
    let backups: BackupCache = cached ?? { scope, fetchedAt: this.now() }
    if (due) {
      try {
        const scan = await source.fetchBackups(inventory, signal)
        live()
        backups = { scope, fetchedAt: this.now(), scannedAt: this.now(), scan }
      } catch (error) {
        live()
        // Keep the previous scan on a failure: an old answer beats none.
        backups = { scope, fetchedAt: this.now(), scannedAt: cached?.scannedAt, scan: cached?.scan, error: error instanceof Error ? error.message : String(error) }
      }
      this.backups = backups
    }
    if (backups.scan) warnings.push(...backups.scan.warnings)

    const met = this.metrics?.scope === scope ? this.metrics : undefined
    if (force || !met || this.now() - met.fetchedAt >= METRICS_EVERY_MS) {
      try {
        const [scan, tasks] = await Promise.all([
          source.fetchMetrics(inventory, signal),
          source.fetchTasks(signal).catch((error: unknown) => {
            warnings.push(`Tasks could not be read: ${error instanceof Error ? error.message : String(error)}`)
            return met?.tasks
          })
        ])
        live()
        this.metrics = { scope, fetchedAt: this.now(), scan, tasks }
      } catch (error) {
        live()
        warnings.push(`History could not be read: ${error instanceof Error ? error.message : String(error)}`)
        this.metrics = { scope, fetchedAt: this.now(), scan: met?.scan, tasks: met?.tasks }
      }
    }
    const history = this.metrics?.scan
    if (history) {
      warnings.push(...history.warnings)
      for (const host of inventory.hosts) if (history.hosts[host.key]) host.metrics = history.hosts[host.key]
      for (const guest of inventory.guests) if (history.guests[guest.key]) guest.metrics = history.guests[guest.key]
      for (const store of inventory.datastores) if (history.datastores[store.key]) store.usageHistory = history.datastores[store.key]
    }

    const upd = this.updates?.scope === scope ? this.updates : undefined
    if (due || !upd) {
      try {
        const result = await source.fetchUpdates(inventory, signal)
        live()
        warnings.push(...result.warnings)
        this.updates = { scope, fetchedAt: this.now(), hosts: result.hosts }
      } catch (error) {
        live()
        warnings.push(`Updates could not be read: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const host of inventory.hosts) {
      const count = this.updates?.hosts[host.key]
      if (count !== undefined) host.pendingUpdates = count
    }

    if (settings.orcaAwareness) {
      const net = this.network?.scope === scope ? this.network : undefined
      const netDue = force || !net || this.now() - net.fetchedAt >= settings.backupRefreshMinutes * 60 * 1000
      if (netDue) {
        try {
          const scan = await source.fetchNetwork(inventory, signal)
          live()
          this.network = { scope, fetchedAt: this.now(), scan }
        } catch (error) {
          live()
          warnings.push(`Addresses could not be read: ${error instanceof Error ? error.message : String(error)}`)
          this.network = { scope, fetchedAt: this.now(), scan: net?.scan }
        }
      }
      const scan = this.network?.scan
      if (scan) {
        warnings.push(...scan.warnings)
        for (const host of inventory.hosts) {
          const found = scan.nodes[host.key]
          if (found) host.addresses = [...new Set([...(host.addresses ?? []), ...found])]
          if (scan.nodeNotes?.[host.key]) host.notes = scan.nodeNotes[host.key]
        }
        for (const guest of inventory.guests) {
          const found = scan.guests[guest.key]
          if (!found) continue
          if (found.addresses.length > 0) guest.addresses = found.addresses
          if (found.hostname) guest.hostname = found.hostname
          if (found.notes) guest.notes = found.notes
        }
      }
    }
    live()

    const now = this.now()
    const available = backups.scan?.available ?? false
    // Some datastore or namespace was not read: a guest without a backup found may have one there.
    // Coverage follows what is reachable now, not only what the (cached) scan could read: a PBS,
    // or a PDM that may hold PBS remotes, that is down now may hold the only backup of a guest.
    const downNow = inventory.remotes.filter((r) => !r.online && (r.type === 'pbs' || r.backupSource)).map((r) => `${r.id} is unreachable now`)
    const gaps = [...new Set([...(backups.scan?.gaps ?? []), ...(backups.error ? ['the last snapshot scan failed'] : []), ...downNow])]
    const complete = (backups.scan?.complete ?? false) && !backups.error && downNow.length === 0
    const offlineRemotes = inventory.remotes.filter((r) => !r.online).map((r) => r.id)
    // VM disk use from guest agents: a few VMs per refresh, each every few minutes (agent.ts).
    if (this.disks?.scope !== scope) this.disks = { scope, cache: new Map(), blocked: new Map() }
    const disks = this.disks
    const agentOff = !settings.guestAgentDisk
    const agentScope = (g: Guest) => source.agentScope?.(g) ?? g.remote
    // Turned off in Settings: nothing read from agents before is shown either.
    if (agentOff) for (const g of inventory.guests) if (g.type === 'qemu') disks.cache.delete(g.key)
    if (source.readGuestFs && !agentOff) {
      try {
        await refreshGuestDisks(inventory.guests, disks.cache, (g) => source.readGuestFs!(g, signal), this.now(), disks.blocked, undefined, agentScope)
      } catch (error) {
        warnings.push(`Disk use inside VMs could not be read: ${error instanceof Error ? error.message : String(error)}`)
      }
      live()
    }
    inventory.guests = withDiskUsage(inventory.guests, disks.cache, disks.blocked, this.now(), agentOff, agentScope)
    const claims = this.claimants(scope, inventory)
    const { guests, missing, orphans } = attachBackups(inventory.guests, backups.scan?.records ?? [], {
      now,
      staleHours: settings.backupStaleHours,
      available,
      complete,
      offlineRemotes,
      ...claims
    })
    const healthAt = this.applyHealth(inventory, scope, warnings)
    const pbsRemotes = inventory.remotes.filter((r) => r.type === 'pbs')
    const snapshot: EstateSnapshot = {
      connectionId: scope,
      sourceKind: source.kind,
      fetchedAt: now,
      remotes: inventory.remotes,
      hosts: inventory.hosts,
      guests,
      datastores: inventory.datastores,
      backups: {
        fetchedAt: backups.scan ? (backups.scannedAt ?? backups.fetchedAt) : undefined,
        error:
          backups.error ??
          (pbsRemotes.length === 0
            ? 'No Proxmox Backup Server remote is visible, so backups cannot be checked.'
            : available
              ? undefined
              : 'No PBS datastore could be read.'),
        staleHours: settings.backupStaleHours,
        missing: available ? missing : 0,
        orphans: available ? orphans : []
      },
      warnings,
      tasks: this.metrics?.tasks ?? []
    }
    if (healthAt !== undefined) snapshot.healthAt = healthAt
    if (available && !complete) {
      snapshot.backups.incomplete = `Not every PBS datastore or namespace could be read${gaps.length ? ` (${gaps.slice(0, 3).join('; ')}${gaps.length > 3 ? '; …' : ''})` : ''}, so a guest without a backup found there is shown as unknown, not as never backed up.`
    }
    this.last = snapshot
    return snapshot
  }
}

/** A new health read over the last: each item's new reading wins; items not read again keep theirs. */
export function mergeHealth(prev: HealthScan | undefined, next: HealthScan): HealthScan {
  if (!prev) return next
  const hosts: HealthScan['hosts'] = { ...prev.hosts }
  for (const [key, value] of Object.entries(next.hosts)) hosts[key] = { ...prev.hosts[key], ...value }
  return { hosts, remotes: { ...prev.remotes, ...next.remotes }, datastores: { ...prev.datastores, ...next.datastores }, warnings: next.warnings }
}
