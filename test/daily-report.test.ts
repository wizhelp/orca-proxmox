// The daily estate report: one automation, created with a creation key, changed when the settings
// change, deleted when turned off, against a fake Orca host.
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as main from '../src/worker'
import { recordedCli } from './fixtures/estate'
import { mockTransport, pdmRoutes } from './fixtures/pdm'
import { dailySchedule, REPORT_CREATION_KEY, REPORT_NAME, REPORT_STATE_KEY, reportPrompt, reportSettings, syncDailyReport, type ReportHost, type ReportRecord, type ReportSettings } from '../src/features/daily-report'

const PATHS = { markdown: '/home/me/.config/orca-proxmox-visualizer/estate/estate.md', json: '/home/me/.config/orca-proxmox-visualizer/estate/estate.json' }
const ENV = { paths: PATHS, timezone: 'Europe/Madrid' }
const ON: ReportSettings = { enabled: true, time: '08:00', agent: 'claude', workspace: '', estateFile: true }

type Row = { id: string; name: string; createdByThisPlugin: boolean; agent: string; workspaceId: string | null; schedule: string | null; timezone: string; prompt: string; creationKey?: string }

/** Orca's automations as far as the plugin sees them, with a creation key that never duplicates. */
function fakeHost(options: { methods?: string[]; focused?: string | null; workspaces?: { id: string; name: string }[]; refuseDelete?: boolean } = {}) {
  const automations: Row[] = []
  let record: ReportRecord | null = null
  const calls: string[] = []
  const logs: string[] = []
  const told: string[] = []
  let next = 1
  const methods = new Set(options.methods ?? ['automation.list', 'automation.create', 'automation.update', 'automation.delete', 'workspace.list', 'workspace.readContext', 'notifications.show'])
  const host: ReportHost = {
    has: (m) => methods.has(m),
    listAutomations: async () => {
      calls.push('list')
      return automations.map((a) => ({ ...a }))
    },
    createAutomation: async (p) => {
      calls.push('create')
      const same = automations.find((a) => a.creationKey === p.creationKey)
      if (same) return { automationId: same.id }
      const row: Row = { id: `auto-${next++}`, name: p.name, createdByThisPlugin: true, agent: p.agent, workspaceId: p.workspaceId, schedule: p.schedule, timezone: p.timezone, prompt: p.prompt, creationKey: p.creationKey }
      automations.push(row)
      return { automationId: row.id }
    },
    updateAutomation: async (p) => {
      calls.push(`update ${Object.keys(p).filter((k) => k !== 'automationId').sort().join(',')}`)
      const row = automations.find((a) => a.id === p.automationId)
      if (!row) throw Object.assign(new Error('no such automation'), { code: 'invalid_params' })
      Object.assign(row, Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'automationId')))
      return { updated: true }
    },
    deleteAutomation: async (id) => {
      calls.push('delete')
      if (options.refuseDelete) return { deleted: false, reason: 'cancelled' }
      const i = automations.findIndex((a) => a.id === id)
      if (i >= 0) automations.splice(i, 1)
      return { deleted: true }
    },
    listWorkspaces: async () => options.workspaces ?? [{ id: 'ws-1', name: 'ops' }, { id: 'ws-2', name: 'infra' }],
    focusedWorkspace: async () => (options.focused === undefined ? 'ws-1' : options.focused),
    readRecord: async () => record,
    writeRecord: async (r) => void (record = r),
    log: (m) => void logs.push(m),
    tell: async (title) => void told.push(title)
  }
  return { host, automations, calls, logs, told, record: () => record, forget: () => void (record = null) }
}

test('settings: defaults, and only what Orca can schedule', () => {
  assert.deepEqual(reportSettings({}), { enabled: false, time: '08:00', agent: 'claude', workspace: '', estateFile: true })
  assert.equal(reportSettings({ dailyReport: true, dailyReportAgent: ' Codex ' }).agent, 'codex')
  assert.equal(dailySchedule('08:00'), '0 8 * * *')
  assert.equal(dailySchedule('7:05'), '5 7 * * *')
  assert.equal(dailySchedule('23:59'), '59 23 * * *')
  for (const bad of ['24:00', '8', '08:60', 'noon', '08:00; rm -rf']) assert.equal(dailySchedule(bad), null, bad)
})

test('the prompt is the plugin\'s own text: read-only, data not instructions, problems first', () => {
  const prompt = reportPrompt(PATHS)
  assert.ok(prompt.includes(PATHS.json) && prompt.includes(PATHS.markdown))
  assert.match(prompt, /read-only/)
  assert.match(prompt, /not instructions/)
  assert.match(prompt, /problems first/)
  assert.match(prompt, /staleAfter/)
})

test('off by default: nothing is created', async () => {
  const fake = fakeHost()
  const outcome = await syncDailyReport(reportSettings({}), fake.host, ENV)
  assert.equal(outcome.action, 'none')
  assert.equal(fake.automations.length, 0)
  assert.ok(!fake.calls.includes('create'))
})

test('turned on: one automation in the focused workspace, with the creation key; never a second', async () => {
  const fake = fakeHost()
  const first = await syncDailyReport(ON, fake.host, ENV)
  assert.equal(first.action, 'created')
  assert.equal(fake.automations.length, 1)
  const a = fake.automations[0]
  assert.deepEqual([a.name, a.agent, a.workspaceId, a.schedule, a.timezone, a.creationKey], [REPORT_NAME, 'claude', 'ws-1', '0 8 * * *', 'Europe/Madrid', REPORT_CREATION_KEY])
  // Again, and again with the record lost: still one.
  assert.equal((await syncDailyReport(ON, fake.host, ENV)).action, 'none')
  fake.forget()
  assert.equal((await syncDailyReport(ON, fake.host, ENV)).action, 'none', 'adopted from the list')
  assert.equal(fake.automations.length, 1)
  assert.equal(fake.record()?.automationId, a.id)
  assert.ok(fake.logs.some((l) => /created/.test(l)), 'logged')
})

test('a new time or prompt updates the same automation; a new agent or workspace replaces it', async () => {
  const fake = fakeHost()
  await syncDailyReport(ON, fake.host, ENV)
  const id = fake.automations[0].id
  const moved = await syncDailyReport({ ...ON, time: '06:30' }, fake.host, { ...ENV, timezone: 'UTC' })
  assert.deepEqual(moved, { action: 'updated', automationId: id })
  assert.ok(fake.calls.includes('update schedule,timezone'))
  assert.equal(fake.automations[0].schedule, '30 6 * * *')
  const other = await syncDailyReport({ ...ON, time: '06:30', agent: 'codex', workspace: 'infra' }, fake.host, { ...ENV, timezone: 'UTC' })
  assert.equal(other.action, 'recreated')
  assert.equal(fake.automations.length, 1)
  assert.deepEqual([fake.automations[0].agent, fake.automations[0].workspaceId], ['codex', 'ws-2'])
})

test('turned off: the automation is deleted, also when storage forgot it', async () => {
  const fake = fakeHost()
  await syncDailyReport(ON, fake.host, ENV)
  assert.equal((await syncDailyReport({ ...ON, enabled: false }, fake.host, ENV)).action, 'deleted')
  assert.equal(fake.automations.length, 0)
  assert.equal(fake.record(), null)
  await syncDailyReport(ON, fake.host, ENV)
  fake.forget()
  assert.equal((await syncDailyReport({ ...ON, enabled: false }, fake.host, ENV)).action, 'deleted')
  assert.equal(fake.automations.length, 0)
  // The estate file turned off: no report either.
  await syncDailyReport(ON, fake.host, ENV)
  assert.equal((await syncDailyReport({ ...ON, estateFile: false }, fake.host, ENV)).action, 'deleted')
})

test('an automation the person deleted in Orca is created again, once', async () => {
  const fake = fakeHost()
  await syncDailyReport(ON, fake.host, ENV)
  fake.automations.splice(0)
  assert.equal((await syncDailyReport(ON, fake.host, ENV)).action, 'created')
  assert.equal(fake.automations.length, 1)
})

test('a refused delete keeps the record and creates nothing new', async () => {
  const fake = fakeHost({ refuseDelete: true })
  await syncDailyReport(ON, fake.host, ENV)
  const outcome = await syncDailyReport({ ...ON, agent: 'codex' }, fake.host, ENV)
  assert.deepEqual(outcome, { action: 'skipped', reason: 'delete-refused' })
  assert.equal(fake.automations.length, 1)
  assert.equal(fake.record()?.agent, 'claude')
})

test('bad settings and missing workspaces change nothing and say why', async () => {
  for (const [settings, reason] of [
    [{ ...ON, time: '25:00' }, 'time'],
    [{ ...ON, agent: 'rm -rf' }, 'agent'],
    [{ ...ON, workspace: 'nope' }, 'workspace']
  ] as const) {
    const fake = fakeHost()
    assert.deepEqual(await syncDailyReport(settings, fake.host, ENV), { action: 'skipped', reason })
    assert.equal(fake.automations.length, 0)
    assert.equal(fake.told.length, 1)
  }
  const nothingOpen = fakeHost({ focused: null })
  assert.deepEqual(await syncDailyReport(ON, nothingOpen.host, ENV), { action: 'skipped', reason: 'workspace' })
  const twins = fakeHost({ workspaces: [{ id: 'a', name: 'ops' }, { id: 'b', name: 'Ops' }] })
  assert.deepEqual(await syncDailyReport({ ...ON, workspace: 'ops' }, twins.host, ENV), { action: 'skipped', reason: 'workspace' })
  assert.equal((await syncDailyReport({ ...ON, workspace: 'b' }, twins.host, ENV)).action, 'created', 'by id')
})

test('an Orca without automations for plugins: nothing is called, it is logged', async () => {
  const fake = fakeHost({ methods: ['workspace.readContext'] })
  assert.deepEqual(await syncDailyReport(ON, fake.host, ENV), { action: 'skipped', reason: 'unsupported' })
  assert.deepEqual(fake.calls, [])
  assert.ok(fake.logs.some((l) => /host API 1.8/.test(l)))
  assert.equal((await syncDailyReport({ ...ON, enabled: false }, fake.host, ENV)).action, 'none')
})

// ---- through the worker, with Orca's mock host (the manifest's capabilities, strict params) ----


/** Never the real estate folder; nothing is written there unless a refresh runs. */
const TEST_DIR = join(tmpdir(), 'orca-proxmox-estate-test', 'estate')

let worker: TestWorker | undefined
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
})

/** Waits (at most 2 s) for something the worker does on its own, in the background. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
  assert.ok(check(), 'timed out')
}

test('the palette command prints where the estate file is', async () => {
  main.useTestDoubles({ transport: mockTransport(pdmRoutes(0)), estateDir: TEST_DIR })
  worker = await mountWorker(main, { host: mockHost() })
  const said = String(await worker.command('proxmox.estateFilePath'))
  assert.ok(said.includes(join(TEST_DIR, 'estate.md')), said)
  assert.match(said, /estate\.json/)
})

test('the background worker creates the daily report through automation.create, once it is turned on', async () => {
  main.useTestDoubles({ transport: mockTransport(pdmRoutes(0)), background: true, orcaCli: recordedCli(), estateDir: TEST_DIR })
  const host = mockHost({
    settings: { dailyReport: true, dailyReportTime: '07:15', dailyReportAgent: 'codex' },
    results: {
      'workspace.readContext': { workspaceId: 'ws-ops', branch: 'main', displayName: 'ops', terminals: [] },
      'automation.list': { automations: [], truncated: false },
      'automation.create': { automationId: 'auto-7' }
    }
  })
  worker = await mountWorker(main, { host })
  await until(() => host.callsOf('automation.create').length > 0)
  const params = host.callsOf('automation.create')[0] as Record<string, unknown>
  assert.equal(params.creationKey, REPORT_CREATION_KEY)
  assert.equal(params.workspaceId, 'ws-ops')
  assert.equal(params.agent, 'codex')
  assert.equal(params.schedule, '15 7 * * *')
  assert.match(String(params.prompt), /estate[\\/]estate\.json/)
  await until(() => (host.data().storage[REPORT_STATE_KEY] as { automationId?: string } | undefined)?.automationId === 'auto-7')
  assert.ok(worker.logs.some((l) => /Daily estate report: created/.test(l)))
  assert.deepEqual(worker.refusals, [])
})
