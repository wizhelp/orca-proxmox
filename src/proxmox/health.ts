// Health facts read on the slow (backup scan) cadence: TLS certificate expiry per node and PBS,
// subscription status per node, quorum per PVE cluster, and the last verification, garbage
// collection and prune runs per PBS datastore. All GET, with the read-only tokens the plugin
// already has. A call the token may not make (403) or the API does not offer (404, 501) is not
// asked again for 6 hours (HealthGate), like the guest-agent reads in agent.ts.
//
// Parsers are pure and tolerant: a field of an unexpected shape is dropped, never guessed.
import type { CertInfo, DatastoreJobs, JobRun, Quorum, Subscription, SubscriptionLevel, SubscriptionStatus, Task, Unreadable } from '../model'
import { ApiError } from './client'

/** One reading: the value, or why it cannot be read (refused, or not offered by this API). */
export type HealthReading<T> = { value: T } | { unreadable: Unreadable }

export type HealthScan = {
  /** By host key (`remote/node`). */
  hosts: Record<string, { cert?: HealthReading<CertInfo>; subscription?: HealthReading<Subscription> }>
  /** By remote id. */
  remotes: Record<string, { quorum?: HealthReading<Quorum> }>
  /** By datastore key (`remote/name`). */
  datastores: Record<string, { jobs?: HealthReading<DatastoreJobs> }>
  warnings: string[]
}

export const emptyHealth = (): HealthScan => ({ hosts: {}, remotes: {}, datastores: {}, warnings: [] })

/** A refused or missing call is not asked again for this long. */
export const HEALTH_BACKOFF_MS = 6 * 60 * 60 * 1000

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** Why a call failed, when it is one that asking again soon will not change. */
export function refusal(error: unknown): Unreadable | undefined {
  if (!(error instanceof ApiError)) return undefined
  if (error.info.kind === 'forbidden' || error.info.status === 403) return 'no-permission'
  if (error.info.status === 404 || error.info.status === 501) return 'unsupported'
  return undefined
}

/** What a source asks its health reads through (HealthGate, or a part of one). */
export type Gate = {
  ask<T>(key: string, api: string, what: string, read: () => Promise<T | undefined>): Promise<HealthReading<T> | undefined>
  scoped(prefix: string): Gate
}

/**
 * Remembers refused calls for HEALTH_BACKOFF_MS. `key` names the one thing asked (a node's
 * certificate), `api` the API that answers it (a remote's): a 403 blocks the key (a token's
 * rights can differ per node), a 404 or 501 the whole API for that kind of call. Each block is
 * logged once per worker.
 */
export class HealthGate implements Gate {
  private readonly blocked = new Map<string, { until: number; reason: Unreadable }>()
  private readonly logged = new Set<string>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (text: string) => void = () => undefined
  ) {}

  /** The reason `key` (or its API) is not asked now, if it is blocked. */
  blockedFor(key: string, api: string): Unreadable | undefined {
    const now = this.now()
    for (const k of [key, api]) {
      const b = this.blocked.get(k)
      if (b && b.until > now) return b.reason
    }
    return undefined
  }

  /**
   * Reads `key` unless blocked. Undefined: it failed for another reason (kept from the last read
   * by the caller). Auth and pinning failures are thrown: the connection itself is broken.
   */
  async ask<T>(key: string, api: string, what: string, read: () => Promise<T | undefined>): Promise<HealthReading<T> | undefined> {
    const already = this.blockedFor(key, api)
    if (already) return { unreadable: already }
    try {
      const value = await read()
      return value === undefined ? undefined : { value }
    } catch (error) {
      if (error instanceof ApiError && (error.info.kind === 'auth' || error.info.kind === 'fingerprint-mismatch')) throw error
      const reason = refusal(error)
      if (!reason) return undefined
      const target = reason === 'unsupported' ? api : key
      this.blocked.set(target, { until: this.now() + HEALTH_BACKOFF_MS, reason })
      const line = `${what}: ${reason === 'no-permission' ? 'not readable with the read-only token' : 'not offered by this API'} (HTTP ${error instanceof ApiError ? (error.info.status ?? 403) : '?'}); not asked again for 6 h.`
      if (!this.logged.has(`${target} ${reason}`)) {
        this.logged.add(`${target} ${reason}`)
        this.log(line)
      }
      return { unreadable: reason }
    }
  }

  /** The same gate with every key and API under `prefix` (one per connection of a composite). */
  scoped(prefix: string): Gate {
    return {
      ask: (key, api, what, read) => this.ask(`${prefix}|${key}`, `${prefix}|${api}`, what, read),
      scoped: (more) => this.scoped(`${prefix}|${more}`)
    }
  }
}

// ---- certificates ----

/**
 * The certificate a node's API serves, from `/nodes/{node}/certificates/info` (PVE or PBS): a
 * custom one (`pveproxy-ssl.pem`) wins over the self-signed `pve-ssl.pem`; PBS has `proxy.pem`.
 * The cluster's root CA is never the served one. Undefined when none has a readable `notafter`.
 */
export function servedCert(answer: unknown): CertInfo | undefined {
  const list = (Array.isArray(answer) ? answer : []).filter(isObj)
  const valid = list.filter((c) => num(c.notafter) !== undefined && c.filename !== 'pve-root-ca.pem')
  const pick = valid.find((c) => c.filename === 'pveproxy-ssl.pem') ?? valid.find((c) => c.filename === 'pve-ssl.pem') ?? valid.find((c) => c.filename === 'proxy.pem') ?? valid.sort((a, b) => num(a.notafter)! - num(b.notafter)!)[0]
  return pick ? { notAfter: num(pick.notafter)! * 1000 } : undefined
}

// ---- subscriptions ----

const STATUS: Record<string, SubscriptionStatus> = { active: 'active', notfound: 'none', new: 'none', none: 'none', expired: 'expired', invalid: 'invalid', suspended: 'invalid' }
const LEVEL: Record<string, SubscriptionLevel> = { c: 'community', b: 'basic', s: 'standard', p: 'premium', community: 'community', basic: 'basic', standard: 'standard', premium: 'premium' }

/**
 * A subscription answer (PVE or PBS `/nodes/{node}/subscription`, or a node of PDM's
 * `/resources/subscription`) as status, level and due date; the key, server id and message are
 * never kept. Undefined when the status is not one Proxmox names.
 */
export function parseSubscription(answer: unknown): Subscription | undefined {
  if (!isObj(answer) || typeof answer.status !== 'string') return undefined
  const status = STATUS[answer.status.toLowerCase()]
  if (!status) return undefined
  const out: Subscription = { status }
  const level = typeof answer.level === 'string' ? LEVEL[answer.level.toLowerCase()] : undefined
  if (level && status !== 'none') out.level = level
  const due = answer.nextduedate ?? answer['next-due-date']
  if (typeof due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(due)) out.nextDue = due
  return out
}

/** PDM's `/resources/subscription`: host key (`remote/node`) to each node's subscription. */
export function pdmSubscriptions(answer: unknown): Record<string, Subscription> {
  const out: Record<string, Subscription> = {}
  for (const entry of Array.isArray(answer) ? answer : []) {
    if (!isObj(entry) || typeof entry.remote !== 'string' || !entry.remote) continue
    const nodes = entry['node-status'] ?? entry.node_status
    if (!isObj(nodes)) continue
    for (const [node, info] of Object.entries(nodes)) {
      const sub = parseSubscription(info)
      if (sub && node) out[`${entry.remote}/${node}`] = sub
    }
  }
  return out
}

// ---- quorum ----

/** A cluster's quorum from `/cluster/status` (PVE, or PDM's `cluster-status`); undefined for a standalone node. */
export function parseQuorum(answer: unknown): Quorum | undefined {
  const cluster = (Array.isArray(answer) ? answer : []).find((s) => isObj(s) && s.type === 'cluster')
  if (!isObj(cluster) || cluster.quorate === undefined) return undefined
  const out: Quorum = { quorate: cluster.quorate === 1 || cluster.quorate === true }
  const nodes = num(cluster.nodes)
  if (nodes !== undefined) out.nodes = nodes
  return out
}

// ---- datastore jobs ----

const STATUS_MAX = 200

/** A task status as PVE and PBS report it: `OK`, `WARNINGS: n`, else an error. */
export function runState(status: string | undefined, ended: boolean): JobRun['state'] {
  if (!ended) return 'running'
  if (status === 'OK') return 'ok'
  return status && /^WARNINGS/.test(status) ? 'warning' : 'failed'
}

const RANK: Record<JobRun['state'], number> = { failed: 3, warning: 2, running: 1, ok: 0 }

/** Of several jobs' last runs, the one to show: the worst state, the newest among equals. */
export function worstRun(runs: readonly (JobRun | undefined)[]): JobRun | undefined {
  return runs.filter((r): r is JobRun => !!r).sort((a, b) => RANK[b.state] - RANK[a.state] || b.at - a.at)[0]
}

/** The start time (epoch ms) a UPID carries in its fifth field, hex seconds. */
export function upidStart(upid: unknown): number | undefined {
  if (typeof upid !== 'string') return undefined
  const parts = upid.split(':')
  const hex = parts[0] === 'UPID' ? parts[4] : undefined
  const n = hex && /^[0-9A-Fa-f]{1,12}$/.test(hex) ? parseInt(hex, 16) : NaN
  return Number.isFinite(n) && n > 0 ? n * 1000 : undefined
}

/** One job status entry of PBS's `/admin/verify`, `/admin/prune` or `/admin/gc`: its last run. */
export function lastRun(entry: Record<string, unknown>): JobRun | undefined {
  const end = num(entry['last-run-endtime'])
  const state = typeof entry['last-run-state'] === 'string' ? (entry['last-run-state'] as string) : undefined
  if (end !== undefined) {
    const run: JobRun = { state: runState(state, true), at: end * 1000 }
    if (state) run.status = state.slice(0, STATUS_MAX)
    return run
  }
  const started = upidStart(entry['last-run-upid'])
  return started !== undefined ? { state: 'running', at: started } : undefined
}

/** PBS job status lists (`/admin/verify`, `/admin/prune`, `/admin/gc`) by datastore: the run to show per store. */
export function jobRuns(answer: unknown): Record<string, JobRun> {
  const runs = new Map<string, (JobRun | undefined)[]>()
  for (const entry of Array.isArray(answer) ? answer : []) {
    if (!isObj(entry) || typeof entry.store !== 'string' || !entry.store) continue
    runs.set(entry.store, [...(runs.get(entry.store) ?? []), lastRun(entry)])
  }
  const out: Record<string, JobRun> = {}
  for (const [store, list] of runs) {
    const run = worstRun(list)
    if (run) out[store] = run
  }
  return out
}

const JOB_OF: Record<string, keyof DatastoreJobs> = {
  verificationjob: 'verify',
  verify: 'verify',
  verify_group: 'verify',
  verify_snapshot: 'verify',
  garbage_collection: 'gc',
  prunejob: 'prune',
  prune: 'prune'
}

/**
 * The newest verification, garbage collection and prune runs per PBS datastore found in a task
 * list (PDM's merged list, or a PBS's own): what is known where no job status can be read. The
 * datastore is what the task id names first (`store`, `store:job`, `store:ns:…`). Keyed by
 * datastore key (`remote/store`).
 */
export function jobsFromTasks(tasks: readonly Task[]): Record<string, DatastoreJobs> {
  const out: Record<string, DatastoreJobs> = {}
  for (const t of tasks) {
    if (t.remoteType !== 'pbs' || !t.id) continue
    const kind = JOB_OF[t.type]
    if (!kind) continue
    const store = t.id.split(':')[0]
    if (!store) continue
    const key = `${t.remote}/${store}`
    const run: JobRun = { state: t.state, at: t.end ?? t.start }
    if (t.status) run.status = t.status.slice(0, STATUS_MAX)
    const jobs = (out[key] ??= {})
    const had = jobs[kind]
    // Tasks: the newest run counts (an older failure was followed by a newer run).
    if (!had || run.at > had.at) jobs[kind] = run
  }
  return out
}
