// The command guard as Orca's `agent.tool.before` hook sees it: which tool calls are shell
// commands, the decision, and the words the agent, the log and the notification get. Pure.
import { checkCommand, type GuardHit } from './match'
import { workspacePlace, type GuardIndex } from './places'
import type { GuardRule } from './rules'
import { quoteWords } from './shell'

export type GuardMode = 'block' | 'warn'

export type GuardConfig = {
  enabled: boolean
  mode: GuardMode
  everywhere: boolean
  rules: readonly GuardRule[]
}

export type ToolEvent = { agent: string; workspaceId: string | null; tool: string; input: unknown }

/**
 * Tools that run a shell command, by name (any case), and where their command is:
 *   - Claude Code `Bash` (`command`): the only agent Orca waits for, so the only one a refusal stops;
 *   - Codex `shell` / `local_shell` / `exec_command` / `shell_command` (`command` as argv or text,
 *     `cmd`, or `action.command`), Gemini CLI `run_shell_command`, OpenCode `bash`, and
 *     `execute_command` / `run_terminal_cmd` / `run_command` of other agents (`command`): Orca
 *     only reports these after the fact, so the guard logs and notifies but cannot stop them.
 */
const SHELL_TOOLS = /^(bash|shell|local_shell|shell_command|exec_command|run_shell_command|execute_command|run_terminal_cmd|run_command)$/i

/** The command line a shell tool call runs; undefined for every other tool. */
export function toolCommand(tool: string, input: unknown): string | undefined {
  if (typeof tool !== 'string' || !SHELL_TOOLS.test(tool)) return undefined
  if (!input || typeof input !== 'object' || Array.isArray(input)) return typeof input === 'string' ? input : undefined
  const record = input as Record<string, unknown>
  const action = record.action && typeof record.action === 'object' ? (record.action as Record<string, unknown>) : undefined
  for (const value of [record.command, record.cmd, record.script, action?.command]) {
    if (typeof value === 'string' && value.trim()) return value
    if (Array.isArray(value) && value.length && value.every((v) => typeof v === 'string')) return quoteWords(value as string[])
  }
  return undefined
}

/** Whether Orca waits for this agent's tool calls, so `{ deny }` stops the call. */
export function agentWaits(agent: string): boolean {
  return /claude/i.test(agent)
}

export type GuardDecision =
  | { action: 'pass' }
  | {
      /** `deny`: refused; `warn`: warn-only mode; `report`: would refuse, but the agent does not wait. */
      action: 'deny' | 'warn' | 'report'
      hit: GuardHit
      /** What the agent is told (only with `deny`). */
      reason: string
    }

export function decide(event: ToolEvent, config: GuardConfig, index: GuardIndex): GuardDecision {
  if (!config.enabled || !config.rules.length) return { action: 'pass' }
  const command = toolCommand(event.tool, event.input)
  if (command === undefined) return { action: 'pass' }
  const here = { place: workspacePlace(index, event.workspaceId) }
  const hit = checkCommand(command, { index, rules: config.rules, here, everywhere: config.everywhere })
  if (!hit) return { action: 'pass' }
  const reason = denyReason(hit)
  if (config.mode === 'warn') return { action: 'warn', hit, reason }
  return { action: agentWaits(event.agent) ? 'deny' : 'report', hit, reason }
}

/** The command as shown to people and agents: no control characters, one line, cut. */
export function excerpt(text: string, max = 160): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** What the agent reads when its call is refused. */
export function denyReason(hit: GuardHit): string {
  return (
    `The Proxmox plugin's command guard blocked this command: rule "${hit.rule}" matched "${excerpt(hit.command, 120)}" on ${hit.target}. ` +
    'A person can run it themselves, or turn the rule off in the Proxmox plugin settings (Command guard rules).'
  )
}
