// What the worker offers Orca's bots and agents: the estate file (written on each background
// refresh), the palette command that tells where it is, and the opt-in daily report automation.
// Kept apart from worker.ts, which only calls `estateForAgents` and `onRefresh`.
import { stat } from 'node:fs/promises'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { EstateResponse } from './model'
import { EstateFileWriter } from './estate-file-writer'
import { localTimeZone, REPORT_STATE_KEY, reportSettings, syncDailyReport, type ReportHost, type ReportRecord } from './features/daily-report'

export const PATH_COMMAND = 'proxmox.estateFilePath'

/** Settings that decide whether the file is kept and the report scheduled. */
const KEYS = new Set(['estateFile', 'dailyReport', 'dailyReportTime', 'dailyReportAgent', 'dailyReportWorkspace'])

export type EstateForAgents = {
  /** A background refresh finished: write the file when it is on and something changed. */
  onRefresh: (answer: EstateResponse) => Promise<void>
  /** At start (background only): remove a file turned off meanwhile, and match the report to the settings. */
  start: () => void
  /**
   * The estate file an agent may read (`estate.md`): only when the estate file is on and the file
   * exists, else undefined (an alert agent then gets a redacted summary inline).
   */
  agentFile: () => Promise<string | undefined>
}

export function estateForAgents(
  orca: OrcaWorkerApi,
  deps: { dir: () => string; now: () => number; log: (message: string) => void; timezone?: () => string; background: boolean }
): EstateForAgents {
  const writer = new EstateFileWriter({ dir: deps.dir, log: deps.log })
  const settings = async () => reportSettings((await orca.settings.get().catch(() => ({}))) as Record<string, unknown>)

  orca.commands.register(PATH_COMMAND, async () => {
    const s = await settings()
    const { markdown, json } = writer.paths()
    const text = s.estateFile
      ? `The estate file for agents: ${markdown} (and ${json}). Read-only, without addresses; agents can read it with the skill in skills/proxmox-estate/SKILL.md.`
      : `The estate file for agents is turned off (Settings → Plugins → Proxmox → Estate file for agents). When on, it is written to ${markdown} and ${json}.`
    deps.log(text)
    return text
  })

  const host = (): ReportHost => ({
    has: (method) => orca.host.has(method as never),
    listAutomations: async () => (await orca.host.call('automation.list')).automations,
    createAutomation: (params) => orca.host.call('automation.create', params),
    updateAutomation: (params) => orca.host.call('automation.update', params),
    deleteAutomation: (automationId) => orca.host.call('automation.delete', { automationId }),
    listWorkspaces: async () => (await orca.host.call('workspace.list')).workspaces.map((w) => ({ id: w.id, name: w.name })),
    focusedWorkspace: async () => (await orca.host.call('workspace.readContext'))?.workspaceId ?? null,
    readRecord: async () => {
      const value = await orca.storage.get(REPORT_STATE_KEY)
      return value && typeof value === 'object' && !Array.isArray(value) && typeof (value as Record<string, unknown>).automationId === 'string' ? (value as unknown as ReportRecord) : null
    },
    writeRecord: (record) => orca.storage.set(REPORT_STATE_KEY, record as unknown as JsonValue),
    log: deps.log,
    tell: async (title, body) => {
      if (orca.host.has('notifications.show')) await orca.host.call('notifications.show', { title, body }).catch(() => undefined)
    }
  })

  /** One sync at a time, in the order the changes came. */
  let syncing: Promise<unknown> = Promise.resolve()
  const sync = () => {
    syncing = syncing
      .then(async () => syncDailyReport(await settings(), host(), { paths: writer.paths(), timezone: (deps.timezone ?? localTimeZone)() }))
      .catch((error: unknown) => deps.log(`Daily estate report: ${error instanceof Error ? error.message : String(error)}`))
    return syncing
  }

  orca.settings.onDidChange((change) => {
    const key = (change as { key?: string } | undefined)?.key
    if (key !== undefined && !KEYS.has(key)) return
    void (async () => {
      if (!(await settings()).estateFile) await writer.remove()
      // Only the background worker manages the automation, as it does the file.
      if (deps.background) await sync()
    })()
  })

  return {
    onRefresh: async (answer) => {
      const s = await settings()
      if (!s.estateFile) return
      const refreshSeconds = answer.refreshSeconds
      await writer.update({ answer, now: deps.now(), refreshSeconds }).catch((error: unknown) => deps.log(`Estate file: ${String(error)}`))
    },
    start: () => {
      void (async () => {
        if (!(await settings()).estateFile) await writer.remove()
        await sync()
      })()
    },
    agentFile: async () => {
      if (!(await settings()).estateFile) return undefined
      const { markdown } = writer.paths()
      const found = await stat(markdown).catch(() => null)
      return found?.isFile() ? markdown : undefined
    }
  }
}
