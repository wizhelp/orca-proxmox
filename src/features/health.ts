// Certificate, subscription, quorum and datastore-job facts as the panel, the alerts and the estate
// summary judge and word them. Pure; shared by the panel and the worker.
import type { CertInfo, DatastoreJobs, EstateSnapshot, JobRun, Subscription, Unreadable } from '../model'

/** A certificate expiring in fewer days than this is a warning; in fewer than CERT_ALERT_DAYS, an alert. */
export const CERT_WARN_DAYS = 30
export const CERT_ALERT_DAYS = 7

const DAY = 86_400_000

/** Whole days until the certificate expires; negative once expired. */
export function certDays(cert: CertInfo, now: number): number {
  return Math.floor((cert.notAfter - now) / DAY)
}

export type HealthTone = 'ok' | 'warn' | 'bad'

/** `bad` under CERT_ALERT_DAYS (and expired), `warn` under CERT_WARN_DAYS, else `ok`. */
export function certLevel(cert: CertInfo, now: number): HealthTone {
  const ms = cert.notAfter - now
  if (ms < CERT_ALERT_DAYS * DAY) return 'bad'
  if (ms < CERT_WARN_DAYS * DAY) return 'warn'
  return 'ok'
}

/** `expired 3 days ago`, `expires today`, `expires in 1 day`, `expires in 245 days`. */
export function certText(cert: CertInfo, now: number): string {
  if (cert.notAfter <= now) {
    const ago = Math.floor((now - cert.notAfter) / DAY)
    return ago === 0 ? 'expired today' : `expired ${ago} day${ago === 1 ? '' : 's'} ago`
  }
  const days = certDays(cert, now)
  return days === 0 ? 'expires today' : `expires in ${days} day${days === 1 ? '' : 's'}`
}

/** `2027-08-01`, the expiry date as shown in a tooltip (UTC). */
export function certDate(cert: CertInfo): string {
  return new Date(cert.notAfter).toISOString().slice(0, 10)
}

/** Why a fact is missing, as the panel words it. Never a hint to give the token more rights. */
export const UNREADABLE_TEXT: Record<Unreadable, string> = {
  'no-permission': 'not readable with the read-only token',
  unsupported: 'not offered through this connection'
}

const LEVEL_NAME = { community: 'Community', basic: 'Basic', standard: 'Standard', premium: 'Premium' } as const

/** `Standard subscription`, `no subscription`, `subscription expired`, `subscription invalid`. */
export function subscriptionText(sub: Subscription): string {
  switch (sub.status) {
    case 'active':
      return sub.level ? `${LEVEL_NAME[sub.level]} subscription` : 'subscription active'
    case 'none':
      return 'no subscription'
    case 'expired':
      return 'subscription expired'
    case 'invalid':
      return 'subscription invalid'
  }
}

/** Subscriptions are informational: active is fine, the rest is only noted. */
export function subscriptionTone(sub: Subscription): HealthTone | 'off' {
  return sub.status === 'active' ? 'ok' : sub.status === 'none' ? 'off' : 'warn'
}

export const JOB_NAME: Record<keyof DatastoreJobs, string> = { verify: 'Verification', gc: 'Garbage collection', prune: 'Prune' }

/** A failed run is red, one with warnings yellow, running neutral. */
export function jobTone(run: JobRun): HealthTone | 'info' {
  return run.state === 'failed' ? 'bad' : run.state === 'warning' ? 'warn' : run.state === 'running' ? 'info' : 'ok'
}

export const JOB_STATE: Record<JobRun['state'], string> = { ok: 'ok', warning: 'warnings', failed: 'failed', running: 'running' }

/** Hosts whose certificate expires within CERT_WARN_DAYS (or has expired), soonest first. */
export function expiringCerts(snap: EstateSnapshot, now: number): { key: string; label: string; days: number; level: HealthTone }[] {
  return snap.hosts
    .filter((h) => h.cert && h.node && certLevel(h.cert, now) !== 'ok')
    .map((h) => ({ key: h.key, label: `${h.remote}/${h.node}`, days: certDays(h.cert!, now), level: certLevel(h.cert!, now) }))
    .sort((a, b) => a.days - b.days)
}

/** PVE clusters that report no quorum now. */
export function quorumLost(snap: EstateSnapshot): string[] {
  return snap.remotes.filter((r) => r.online && r.quorum && !r.quorum.quorate).map((r) => r.id)
}

/** Datastore runs that failed, as `remote/store` and job. */
export function failedJobs(snap: EstateSnapshot): { key: string; job: keyof DatastoreJobs }[] {
  const out: { key: string; job: keyof DatastoreJobs }[] = []
  for (const d of snap.datastores) for (const job of ['verify', 'gc', 'prune'] as const) if (d.jobs?.[job]?.state === 'failed') out.push({ key: d.key, job })
  return out
}

/**
 * What could not be read, one line per fact and reason, with where: shown once in the panel
 * instead of on every card. E.g. `Certificate expiry: not offered through this connection (pve-a, pve-b)`.
 */
export function unreadableLines(snap: EstateSnapshot): string[] {
  const groups = new Map<string, string[]>()
  const add = (what: string, reason: Unreadable, where: string) => {
    const key = `${what}: ${UNREADABLE_TEXT[reason]}`
    groups.set(key, [...(groups.get(key) ?? []), where])
  }
  for (const h of snap.hosts) {
    if (!h.node) continue
    if (h.certUnreadable && !h.cert) add('Certificate expiry', h.certUnreadable, h.remoteType === 'pbs' ? h.remote : `${h.remote}/${h.node}`)
    if (h.subscriptionUnreadable && !h.subscription) add('Subscription', h.subscriptionUnreadable, h.remoteType === 'pbs' ? h.remote : `${h.remote}/${h.node}`)
  }
  for (const r of snap.remotes) if (r.quorumUnreadable && !r.quorum) add('Cluster quorum', r.quorumUnreadable, r.id)
  for (const d of snap.datastores) if (d.jobsUnreadable && !d.jobs) add('Verification, GC and prune runs', d.jobsUnreadable, d.key)
  return [...groups].map(([what, where]) => `${what} (${[...new Set(where)].join(', ')})`)
}
