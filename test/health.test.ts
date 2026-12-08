// Certificates, subscriptions, quorum and datastore job runs: parsing, thresholds, the 6-hour
// gate on refused calls, each source, the estate (never waited for) and alerts. Example data only.
import { assert, test } from 'orca/testing'
import { EstateService } from '../src/estate'
import { detectAlerts, EMPTY_ALERT_STATE } from '../src/features/alerts'
import { CERT_ALERT_DAYS, CERT_WARN_DAYS, certDays, certLevel, certText, expiringCerts, quorumLost, subscriptionText, unreadableLines } from '../src/features/health'
import { estateMarkdown, statusLine } from '../src/features/insights'
import { DEFAULT_SETTINGS, type ConnectionConfig, type EstateSnapshot, type Task } from '../src/model'
import { ApiError, ProxmoxClient } from '../src/proxmox/client'
import { CompositeSource } from '../src/proxmox/composite'
import { HEALTH_BACKOFF_MS, HealthGate, jobRuns, jobsFromTasks, parseQuorum, parseSubscription, pdmSubscriptions, servedCert, upidStart, worstRun } from '../src/proxmox/health'
import { createSource, type EstateSource } from '../src/proxmox/source'
import { mixedEstate, renamedEstate } from './fixtures/estate'
import { exampleRoutes } from './fixtures/extras'
import { pbsRoutes, pveRoutes } from './fixtures/direct'
import { mockTransport } from './fixtures/pdm'
import { RENAMED_AT } from './fixtures/recorded-pdm-renamed'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0)
const pve: ConnectionConfig = { id: 'c-pve', kind: 'pve', name: 'lab', baseUrl: 'https://pve.example.test:8006', tokenId: 'monitor@pve!orca', fingerprint: '', revision: 'r1' }
const pbs: ConnectionConfig = { id: 'c-pbs', kind: 'pbs', name: 'backup-x', baseUrl: 'https://pbs.example.test:8007', tokenId: 'monitor@pbs!orca', fingerprint: '', revision: 'r2' }
const pdm: ConnectionConfig = { id: 'default', kind: 'pdm', baseUrl: 'https://pdm.example.test:8443', tokenId: 'monitor@pdm!orca', fingerprint: '', revision: 'r0' }

function sourceOf(connection: ConnectionConfig, routes: Record<string, unknown>) {
  const transport = mockTransport(routes as never)
  const client = new ProxmoxClient({ connection, secret: 'example-secret', transport, probe: async () => null })
  return { transport, source: createSource(connection.kind, client, connection) }
}

const asked = (transport: { requests: { url: URL }[] }, part: string) => transport.requests.filter((r) => r.url.pathname.endsWith(part)).length

// ---- parsing ----

test('the served certificate: a custom one over the self-signed one, never the root CA', () => {
  const t = NOW / 1000
  assert.deepEqual(servedCert([
    { filename: 'pve-root-ca.pem', notafter: t + 9 },
    { filename: 'pve-ssl.pem', notafter: t + 1 },
    { filename: 'pveproxy-ssl.pem', notafter: t + 5 }
  ]), { notAfter: NOW + 5000 })
  assert.deepEqual(servedCert([{ filename: 'pve-root-ca.pem', notafter: t + 9 }, { filename: 'pve-ssl.pem', notafter: t + 2 }]), { notAfter: NOW + 2000 })
  assert.deepEqual(servedCert([{ filename: 'proxy.pem', notafter: t + 3 }]), { notAfter: NOW + 3000 }, 'PBS')
  assert.equal(servedCert([{ filename: 'pve-root-ca.pem', notafter: t }]), undefined)
  assert.equal(servedCert([{ filename: 'pve-ssl.pem', notafter: 'soon' }]), undefined)
  assert.equal(servedCert({ data: [] }), undefined)
})

test('subscriptions: status, level and due date only, never the key', () => {
  assert.deepEqual(parseSubscription({ status: 'active', level: 'c', nextduedate: '2027-03-01', key: 'pve4c-0000000000', serverid: '0000' }), { status: 'active', level: 'community', nextDue: '2027-03-01' })
  assert.deepEqual(parseSubscription({ status: 'notfound', level: '', message: 'There is no subscription key' }), { status: 'none' })
  assert.deepEqual(parseSubscription({ status: 'Expired', level: 'Basic', 'next-due-date': '2026-10-01' }), { status: 'expired', level: 'basic', nextDue: '2026-10-01' })
  assert.deepEqual(parseSubscription({ status: 'suspended' }), { status: 'invalid' })
  assert.deepEqual(parseSubscription({ status: 'active', nextduedate: 'next year' }), { status: 'active' })
  assert.equal(parseSubscription({ status: 'something else' }), undefined)
  assert.equal(parseSubscription([]), undefined)
  // PDM's summary of every remote, PBS nodes named localhost.
  assert.deepEqual(pdmSubscriptions([
    { remote: 'pve-a', state: 'active', 'node-status': { 'pve-a': { status: 'active', level: 'Community' } } },
    { remote: 'pbs-store', state: 'none', 'node-status': { localhost: { status: 'notfound', level: 'None' } } },
    { remote: 'pve-c', state: 'unknown', error: 'unreachable' },
    { state: 'none', 'node-status': { x: { status: 'active' } } }
  ]), { 'pve-a/pve-a': { status: 'active', level: 'community' }, 'pbs-store/localhost': { status: 'none' } })
})

test('quorum from the cluster status; a standalone node has none', () => {
  assert.deepEqual(parseQuorum([{ type: 'cluster', name: 'lab', nodes: 3, quorate: 1 }, { type: 'node', name: 'pve-x1' }]), { quorate: true, nodes: 3 })
  assert.deepEqual(parseQuorum([{ type: 'cluster', quorate: 0 }]), { quorate: false })
  assert.deepEqual(parseQuorum([{ type: 'cluster', quorate: false, nodes: 2 }]), { quorate: false, nodes: 2 }, 'PDM serializes a boolean')
  assert.equal(parseQuorum([{ type: 'node', name: 'pve-c', online: 1 }]), undefined)
  assert.equal(parseQuorum([{ type: 'cluster', name: 'lab' }]), undefined)
})

test('job runs: the worst last run per datastore, running ones from their UPID', () => {
  const t = NOW / 1000
  const upid = `UPID:pbs-store:00000001:00000002:${(t - 60).toString(16).toUpperCase()}:verificationjob:main\\x3av-2:root@pam:`
  assert.equal(upidStart(upid), NOW - 60_000)
  assert.equal(upidStart('not a upid'), undefined)
  const runs = jobRuns([
    { id: 'v-1', store: 'main', 'last-run-state': 'OK', 'last-run-endtime': t - 100 },
    { id: 'v-2', store: 'main', 'last-run-state': 'verification failed - 2 chunks missing', 'last-run-endtime': t - 5000 },
    { id: 'v-3', store: 'other', 'last-run-upid': upid },
    { id: 'v-4', store: 'never' },
    { id: 'v-5', 'last-run-state': 'OK', 'last-run-endtime': t }
  ])
  assert.deepEqual(runs.main, { state: 'failed', at: NOW - 5_000_000, status: 'verification failed - 2 chunks missing' })
  assert.deepEqual(runs.other, { state: 'running', at: NOW - 60_000 })
  assert.equal(runs.never, undefined)
  assert.deepEqual(Object.keys(runs).sort(), ['main', 'other'])
  assert.equal(jobRuns([{ store: 'main', 'last-run-state': 'x'.repeat(500), 'last-run-endtime': t }]).main.status!.length, 200)
  assert.equal(worstRun([{ state: 'ok', at: 2 }, { state: 'warning', at: 1 }, undefined])!.state, 'warning')
  assert.equal(worstRun([{ state: 'ok', at: 1 }, { state: 'ok', at: 3 }])!.at, 3)
})

test('job runs from a task list: the newest per kind and datastore', () => {
  const task = (type: string, id: string, hoursAgo: number, state: Task['state'], remoteType: Task['remoteType'] = 'pbs'): Task => ({ key: `${type}${id}${hoursAgo}`, remote: 'pbs-store', remoteType, node: 'localhost', type, id, user: 'root@pam', start: NOW - hoursAgo * 3_600_000, end: NOW - hoursAgo * 3_600_000 + 60_000, state, status: state === 'ok' ? 'OK' : 'TASK ERROR' })
  const jobs = jobsFromTasks([
    task('garbage_collection', 'main', 30, 'failed'),
    task('garbage_collection', 'main', 6, 'ok'),
    task('verificationjob', 'main:v-weekly', 50, 'warning'),
    task('verify', 'other', 2, 'failed'),
    task('prunejob', 'main:p-daily', 10, 'ok'),
    task('backup', 'main:vm/411', 1, 'failed'),
    task('garbage_collection', 'main', 1, 'failed', 'pve')
  ])
  assert.deepEqual(Object.keys(jobs).sort(), ['pbs-store/main', 'pbs-store/other'])
  assert.equal(jobs['pbs-store/main'].gc!.state, 'ok', 'a newer run follows the failed one')
  assert.equal(jobs['pbs-store/main'].verify!.state, 'warning')
  assert.equal(jobs['pbs-store/main'].prune!.at, NOW - 10 * 3_600_000 + 60_000)
  assert.equal(jobs['pbs-store/other'].verify!.state, 'failed')
})

// ---- thresholds ----

test('certificate thresholds: a warning under 30 days, an alert under 7, expired is an alert', () => {
  const at = (days: number) => ({ notAfter: NOW + days * DAY })
  assert.equal(CERT_WARN_DAYS, 30)
  assert.equal(CERT_ALERT_DAYS, 7)
  assert.equal(certLevel(at(30), NOW), 'ok')
  assert.equal(certLevel(at(29.9), NOW), 'warn')
  assert.equal(certLevel(at(7), NOW), 'warn')
  assert.equal(certLevel(at(6.9), NOW), 'bad')
  assert.equal(certLevel(at(-1), NOW), 'bad')
  assert.equal(certDays(at(6.9), NOW), 6)
  assert.equal(certText(at(245.5), NOW), 'expires in 245 days')
  assert.equal(certText(at(1.5), NOW), 'expires in 1 day')
  assert.equal(certText(at(0.5), NOW), 'expires today')
  assert.equal(certText(at(-0.5), NOW), 'expired today')
  assert.equal(certText(at(-3.2), NOW), 'expired 3 days ago')
  assert.equal(subscriptionText({ status: 'active', level: 'standard' }), 'Standard subscription')
  assert.equal(subscriptionText({ status: 'active' }), 'subscription active')
  assert.equal(subscriptionText({ status: 'none' }), 'no subscription')
  assert.equal(subscriptionText({ status: 'expired', level: 'basic' }), 'subscription expired')
})

// ---- the gate ----

test('a refused call is not asked again for 6 hours, logged once; other failures are asked again', async () => {
  let now = NOW
  const logs: string[] = []
  const gate = new HealthGate(() => now, (t) => logs.push(t))
  let calls = 0
  const refuse = (status: number) => async () => {
    calls += 1
    throw new ApiError({ kind: status === 403 ? 'forbidden' : 'http', status, message: 'no' })
  }
  assert.deepEqual(await gate.ask('pve-a/n1|cert', 'pve-a|cert', 'Certificate of pve-a/n1', refuse(403)), { unreadable: 'no-permission' })
  assert.deepEqual(await gate.ask('pve-a/n1|cert', 'pve-a|cert', 'Certificate of pve-a/n1', refuse(403)), { unreadable: 'no-permission' })
  assert.equal(calls, 1, 'not asked again')
  // A 403 is per node: the next node is still asked.
  assert.deepEqual(await gate.ask('pve-a/n2|cert', 'pve-a|cert', 'Certificate of pve-a/n2', async () => ({ notAfter: 1 })), { value: { notAfter: 1 } })
  // A 404 is the API's: no node of that remote is asked again.
  assert.deepEqual(await gate.ask('pve-b/n1|cert', 'pve-b|cert', 'Certificate of pve-b/n1', refuse(404)), { unreadable: 'unsupported' })
  assert.deepEqual(await gate.ask('pve-b/n2|cert', 'pve-b|cert', 'Certificate of pve-b/n2', refuse(501)), { unreadable: 'unsupported' })
  assert.equal(calls, 2)
  assert.deepEqual(logs, [
    'Certificate of pve-a/n1: not readable with the read-only token (HTTP 403); not asked again for 6 h.',
    'Certificate of pve-b/n1: not offered by this API (HTTP 404); not asked again for 6 h.'
  ])
  // A timeout or a 500 is not remembered: undefined, the last value stays.
  assert.equal(await gate.ask('pve-c/n1|cert', 'pve-c|cert', 'x', async () => {
    throw new ApiError({ kind: 'timeout', message: 'slow' })
  }), undefined)
  // The connection itself failing stops the read.
  await assert.rejects(gate.ask('pve-c/n1|cert', 'pve-c|cert', 'x', async () => {
    throw new ApiError({ kind: 'auth', status: 401, message: 'no ticket' })
  }))
  // Six hours later it is asked again, and the log line comes only once per worker.
  now += HEALTH_BACKOFF_MS
  await gate.ask('pve-a/n1|cert', 'pve-a|cert', 'Certificate of pve-a/n1', refuse(403))
  assert.equal(calls, 3)
  assert.equal(logs.length, 2)
  // A scoped gate keeps parts apart.
  const a = gate.scoped('c1')
  await a.ask('k', 'api', 'x', refuse(404))
  assert.deepEqual(await gate.scoped('c2').ask('k', 'api', 'x', async () => 1), { value: 1 })
})

// ---- sources ----

test('a PVE reached directly: each node\'s certificate and subscription, quorum with the inventory', async () => {
  const { source } = sourceOf(pve, pveRoutes(NOW))
  const inv = await source.fetchInventory({ maxAgeSeconds: 30 })
  assert.deepEqual(inv.remotes[0].quorum, { quorate: true, nodes: 2 })
  const scan = await source.fetchHealth!(inv, new HealthGate(() => NOW))
  assert.equal(certDays((scan.hosts['lab/pve-x1'].cert as { value: { notAfter: number } }).value, NOW), 20, 'pveproxy-ssl.pem, not the unused pve-ssl.pem')
  assert.deepEqual(scan.hosts['lab/pve-x1'].subscription, { value: { status: 'active', level: 'community', nextDue: '2027-03-01' } })
  assert.deepEqual(scan.hosts['lab/pve-x2'].subscription, { value: { status: 'none' } })
  assert.ok(!JSON.stringify(scan).includes('pve4c-'), 'never the subscription key')
})

test('a PBS reached directly: certificate, subscription and each datastore\'s last runs', async () => {
  const { source } = sourceOf(pbs, pbsRoutes(NOW))
  const inv = await source.fetchInventory({ maxAgeSeconds: 30 })
  const scan = await source.fetchHealth!(inv, new HealthGate(() => NOW))
  const host = scan.hosts['backup-x/backup-x']
  assert.equal(certDays((host.cert as { value: { notAfter: number } }).value, NOW), 5)
  assert.deepEqual(host.subscription, { value: { status: 'none' } })
  const jobs = (scan.datastores['backup-x/store-x'].jobs as { value: Record<string, { state: string; status?: string }> }).value
  assert.deepEqual([jobs.verify.state, jobs.prune.state, jobs.gc.state], ['ok', 'ok', 'failed'])
  assert.equal(jobs.gc.status, 'TASK ERROR: unable to access chunk store')
  // An older PBS without /admin/gc: the other lists still count; one refusing them all is unreadable.
  const routes = pbsRoutes(NOW)
  delete routes['/admin/gc']
  const older = sourceOf(pbs, routes).source
  const partial = await older.fetchHealth!(await older.fetchInventory({ maxAgeSeconds: 30 }), new HealthGate(() => NOW))
  assert.deepEqual(Object.keys((partial.datastores['backup-x/store-x'].jobs as { value: object }).value).sort(), ['prune', 'verify'])
  const forbidden = { status: 403, body: '{"data":null}' }
  const refusing = sourceOf(pbs, { ...pbsRoutes(NOW), '/admin/verify': forbidden, '/admin/prune': forbidden, '/admin/gc': forbidden, '/nodes/localhost/certificates/info': forbidden }).source
  const none = await refusing.fetchHealth!(await refusing.fetchInventory({ maxAgeSeconds: 30 }), new HealthGate(() => NOW))
  assert.deepEqual(none.datastores['backup-x/store-x'].jobs, { unreadable: 'no-permission' })
  assert.deepEqual(none.hosts['backup-x/backup-x'].cert, { unreadable: 'no-permission' })
})

test('through PDM: subscriptions of every node, quorum per cluster, certificates marked as not offered without asking', async () => {
  const { source, transport } = sourceOf(pdm, exampleRoutes(RENAMED_AT))
  const inv = await source.fetchInventory({ maxAgeSeconds: 30 })
  const scan = await source.fetchHealth!(inv, new HealthGate(() => RENAMED_AT))
  assert.deepEqual(scan.hosts['pve-a/pve-a'], { cert: { unreadable: 'unsupported' }, subscription: { value: { status: 'active', level: 'community', nextDue: '2027-05-01' } } })
  assert.deepEqual(scan.hosts['pve-store/pve-store'].subscription, { value: { status: 'expired', level: 'basic', nextDue: '2026-10-01' } })
  assert.deepEqual(scan.hosts['pbs-store/localhost'].subscription, { value: { status: 'none' } }, 'a PBS node is localhost')
  assert.deepEqual(scan.remotes, {}, 'single nodes have no quorum')
  assert.equal(asked(transport, '/certificates/info'), 0)
  assert.equal(asked(transport, '/cluster-status'), 4)
  // A cluster without quorum.
  const lost = sourceOf(pdm, { ...exampleRoutes(RENAMED_AT), '/pve/remotes/pve-b/cluster-status': [{ type: 'cluster', name: 'pve-b', nodes: 3, quorate: 0 }] }).source
  const lostScan = await lost.fetchHealth!(await lost.fetchInventory({ maxAgeSeconds: 30 }), new HealthGate(() => RENAMED_AT))
  assert.deepEqual(lostScan.remotes['pve-b'], { quorum: { value: { quorate: false, nodes: 3 } } })
})

// ---- the estate ----

test('the estate never waits for health; a refused call is shown once and not asked again until 6 h later', async () => {
  let now = NOW
  const routes = { ...pveRoutes(NOW), '/nodes/pve-x2/certificates/info': { status: 403, body: '{"data":null}' } }
  const { source, transport } = sourceOf(pve, routes)
  const logs: string[] = []
  const estate = new EstateService(() => now, (t) => logs.push(t))
  let hold!: () => void
  const gateOpen = new Promise<void>((resolve) => (hold = resolve))
  // The first health read is held back: the refresh returns without it.
  const slow: EstateSource = Object.assign(Object.create(source) as EstateSource, {
    fetchHealth: async (...args: Parameters<NonNullable<EstateSource['fetchHealth']>>) => {
      await gateOpen
      return source.fetchHealth!(...args)
    }
  })
  const first = await estate.get(slow, pve, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  assert.equal(first.hosts[0].cert, undefined)
  assert.equal(first.healthAt, undefined)
  hold()
  await estate.whenHealthRead()
  const second = await estate.get(slow, pve, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  const byKey = new Map(second.hosts.map((h) => [h.key, h]))
  assert.equal(certDays(byKey.get('lab/pve-x1')!.cert!, NOW), 20)
  assert.equal(byKey.get('lab/pve-x2')!.certUnreadable, 'no-permission')
  assert.equal(second.healthAt, NOW)
  assert.deepEqual(unreadableLines(second), ['Certificate expiry: not readable with the read-only token (lab/pve-x2)'])
  assert.deepEqual(second.remotes[0].quorum, { quorate: true, nodes: 2 })
  // Read again on the backup cadence; pve-x2's certificate is not asked again for 6 h.
  const certCalls = () => asked(transport, '/nodes/pve-x2/certificates/info')
  assert.equal(certCalls(), 1)
  now += DEFAULT_SETTINGS.backupRefreshMinutes * 60_000
  await estate.get(slow, pve, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  await estate.whenHealthRead()
  assert.equal(certCalls(), 1)
  assert.equal(asked(transport, '/nodes/pve-x1/certificates/info'), 2)
  const third = await estate.get(slow, pve, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  assert.equal(third.hosts.find((h) => h.key === 'lab/pve-x2')!.certUnreadable, 'no-permission', 'still shown')
  now = NOW + HEALTH_BACKOFF_MS
  await estate.get(slow, pve, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  await estate.whenHealthRead()
  assert.equal(certCalls(), 2)
  assert.equal(logs.filter((l) => l.includes('lab/pve-x2')).length, 1, 'logged once')
})

test('the example estate: PDM\'s datastore jobs from tasks, the direct PBS\'s from its job lists, an enrich-only PVE\'s certificate', async () => {
  const pdmOnly = await renamedEstate()
  const main = pdmOnly.datastores.find((d) => d.key === 'pbs-store/main')!
  assert.deepEqual([main.jobs!.gc!.state, main.jobs!.prune!.state, main.jobs!.verify!.state], ['ok', 'ok', 'warning'])
  assert.equal(pdmOnly.hosts.find((h) => h.key === 'pve-a/pve-a')!.certUnreadable, 'unsupported')
  assert.equal(pdmOnly.hosts.find((h) => h.key === 'pve-a/pve-a')!.subscription!.status, 'active')
  assert.ok(unreadableLines(pdmOnly)[0].startsWith('Certificate expiry: not offered through this connection (pve-a/pve-a, '))

  const { snapshot } = await mixedEstate()
  const store = snapshot.datastores.find((d) => d.key === 'backup-x (direct)/store-x')!
  assert.equal(store.jobs!.gc!.state, 'failed')
  assert.equal(certDays(snapshot.hosts.find((h) => h.key === 'lab (direct)/pve-x1')!.cert!, RENAMED_AT), 20)
  assert.deepEqual(snapshot.remotes.find((r) => r.id === 'lab (direct)')!.quorum, { quorate: true, nodes: 2 })

  // An enrich-only PVE adds its node's certificate to the PDM node it matches; PDM has none.
  const enrich: ConnectionConfig = { ...pve, id: 'e1', name: 'pve-a-agent', enrichOnly: true, nodeMap: { 'pve-x1': 'pve-a' } }
  const parts = [pdm, enrich].map((connection) => ({ connection, source: sourceOf(connection, connection.kind === 'pdm' ? exampleRoutes(RENAMED_AT) : pveRoutes(RENAMED_AT)).source }))
  const estate = new EstateService(() => RENAMED_AT)
  const scope = { id: 'enrich', kind: 'pdm' as const, baseUrl: 'x', tokenId: '', fingerprint: '' }
  const composite = new CompositeSource(parts)
  await estate.get(composite, scope, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  await estate.whenHealthRead()
  const enriched = await estate.get(composite, scope, DEFAULT_SETTINGS, { maxAgeMs: 0 })
  const node = enriched.hosts.find((h) => h.key === 'pve-a/pve-a')!
  assert.equal(certDays(node.cert!, RENAMED_AT), 20)
  assert.equal(node.certUnreadable, undefined)
  assert.equal(node.subscription!.status, 'active', 'PDM\'s subscription stays')
  assert.equal(enriched.hosts.find((h) => h.key === 'pve-b/pve-b')!.certUnreadable, 'unsupported')
})

// ---- alerts, status line, summary ----

function snapWith(patch: (s: EstateSnapshot) => void, base: EstateSnapshot): EstateSnapshot {
  const copy = JSON.parse(JSON.stringify(base)) as EstateSnapshot
  patch(copy)
  return copy
}

test('alerts: a certificate within 7 days is told once at once; lost quorum after two refreshes; both mutable', async () => {
  const base = await renamedEstate()
  const at = base.fetchedAt
  const expiring = snapWith((s) => {
    s.hosts.find((h) => h.key === 'pve-a/pve-a')!.cert = { notAfter: at + 3 * DAY + 1000 }
    s.hosts.find((h) => h.key === 'pve-b/pve-b')!.cert = { notAfter: at + 20 * DAY }
  }, base)
  const primed = detectAlerts(EMPTY_ALERT_STATE, base).state
  const first = detectAlerts(primed, expiring)
  assert.deepEqual(first.alerts.map((a) => [a.kind, a.title]), [['certExpiring', 'Certificate of pve-a/pve-a expires in 3 days']])
  assert.equal(detectAlerts(first.state, expiring).alerts.length, 0, 'told once')
  assert.equal(detectAlerts(primed, expiring, { certExpiring: true }).alerts.length, 0, 'muted')
  // Renewed: forgotten quietly, and told again if it nears expiry again.
  const renewed = detectAlerts(first.state, base)
  assert.equal(renewed.alerts.length, 0)
  assert.equal(detectAlerts(renewed.state, expiring).alerts.length, 1)

  const lost = snapWith((s) => (s.remotes.find((r) => r.id === 'pve-b')!.quorum = { quorate: false, nodes: 3 }), base)
  const once = detectAlerts(primed, lost)
  assert.equal(once.alerts.length, 0, 'a blip is not told')
  const twice = detectAlerts(once.state, lost)
  assert.deepEqual(twice.alerts.map((a) => [a.kind, a.title]), [['quorumLost', 'pve-b lost quorum']])
  assert.equal(detectAlerts(detectAlerts(primed, lost, { quorumLost: true }).state, lost, { quorumLost: true }).alerts.length, 0, 'muted')
  // A remote that is down says nothing about quorum.
  const down = snapWith((s) => Object.assign(s.remotes.find((r) => r.id === 'pve-b')!, { online: false, quorum: { quorate: false } }), base)
  assert.ok(!detectAlerts(detectAlerts(primed, down).state, down).alerts.some((a) => a.kind === 'quorumLost'))

  // The status line: no quorum first, red; expiring certificates counted.
  assert.deepEqual(quorumLost(lost), ['pve-b'])
  assert.equal(statusLine(lost).tone, 'danger')
  assert.match(statusLine(lost).text, /pve-b without quorum/)
  assert.deepEqual(expiringCerts(expiring, at).map((c) => [c.label, c.days, c.level]), [['pve-a/pve-a', 3, 'bad'], ['pve-b/pve-b', 20, 'warn']])
  assert.match(statusLine(expiring).tooltip, /2 certificates expiring/)
})

test('the estate summary: certificates, subscriptions, quorum and job runs in generated words only', async () => {
  const { snapshot } = await mixedEstate()
  const md = estateMarkdown(snapshot, { mode: 'full', now: RENAMED_AT })
  assert.match(md, /## Certificates, subscriptions and quorum/)
  assert.match(md, /- Cluster lab \\\(direct\\\): quorate \(2 nodes\)\./)
  assert.match(md, /- pve-x1 \(lab \\\(direct\\\)\): certificate expires in 20 days; Community subscription\./)
  assert.match(md, /- pve-a \(pve-a\): certificate not read; Community subscription\./)
  assert.match(md, /Datastore store-x on backup-x \\\(direct\\\): .*; last verification ok 48 h ago, garbage collection failed 9 h ago, prune ok 20 h ago\./)
  assert.ok(!md.includes('chunk store'), 'never a server\'s error text')
  const anon = estateMarkdown(snapshot, { mode: 'anonymized', now: RENAMED_AT })
  assert.ok(!anon.includes('pve-x1') && !anon.includes('store-x'))
  assert.match(anon, /- node-\d+ \(remote-\d+\): certificate expires in 20 days/)
})
