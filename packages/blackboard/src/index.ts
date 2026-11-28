/**
 * dsh-blackboard - one Markdown board shared by a whole session tree, with
 * fine-grained tools and hints logged as context on tool results.
 * @module dsh-blackboard
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import { boardContext } from './additional-context.js'
import {
  DEFAULT_INJECT_TOOLS,
  PLUGIN_NAME,
  TASK_COMPLETE_ACTION,
  TASK_COMPLETE_TOOL,
} from './identity.js'
import type { BoardAgent, BoardConfig } from './types.js'
import { BlackboardService } from './service.js'
import { registerBoardTools } from './tools.js'

export { PACKAGE_NAME, PLUGIN_NAME } from './identity.js'
export * from './types.js'
export { BlackboardService } from './service.js'
export { registerBoardTools } from './tools.js'
export { boardContext } from './additional-context.js'

export const name = PLUGIN_NAME

export const inject = ['tools', 'agents', 'subagents']

const DEFAULT_MAX_ENTRIES = 40

const DEFAULT_SUMMARY_LIMIT = 120

const DEFAULT_FIRST_HINT_LIMIT = 12

/**
 * Plugin-row configuration. The schema supplies the defaults; `apply` also
 * fills them in itself because tests construct `Config` objects directly.
 */
export interface Config {
  maxEntries?: number
  summaryLimit?: number
  firstHintLimit?: number
  remindOnComplete?: boolean
  injectTools?: string[]
}

export const Config = Schema.object({
  maxEntries: Schema.natural()
    .default(DEFAULT_MAX_ENTRIES)
    .description(
      'Soft entry limit. Later writes still succeed, but the result reports how far over the board is so agents overwrite stale keys instead of piling up new ones.',
    ),
  summaryLimit: Schema.natural()
    .default(DEFAULT_SUMMARY_LIMIT)
    .description(
      'Maximum summary length in characters. The summary is the one-line hint other agents read, so it is capped on purpose.',
    ),
  firstHintLimit: Schema.natural()
    .default(DEFAULT_FIRST_HINT_LIMIT)
    .description(
      'Maximum entries listed in the hint an agent receives before it has seen the board.',
    ),
  remindOnComplete: Schema.boolean()
    .default(true)
    .description(
      'Append a one-line reminder after a task completion when the agent wrote nothing to the board this turn. It only reminds; the completion is never blocked.',
    ),
  injectTools: Schema.array(Schema.string())
    .default([...DEFAULT_INJECT_TOOLS])
    .description('Tool names whose results carry the board hint.'),
})

/**
 * Fill in the documented defaults for a config object that skipped the schema.
 * @param config - Row config as handed to `apply`.
 * @returns The fully resolved board config.
 */
function resolveConfig(config: Config): BoardConfig {
  return {
    maxEntries: config.maxEntries ?? DEFAULT_MAX_ENTRIES,
    summaryLimit: config.summaryLimit ?? DEFAULT_SUMMARY_LIMIT,
    firstHintLimit: config.firstHintLimit ?? DEFAULT_FIRST_HINT_LIMIT,
    remindOnComplete: config.remindOnComplete ?? true,
    injectTools: config.injectTools ?? [...DEFAULT_INJECT_TOOLS],
  }
}

/** Whether one `team_task_update` call is the completion action, without trusting model input. */
function isTaskComplete(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false
  return 'action' in args && args.action === TASK_COMPLETE_ACTION
}

/** Collect the write-side reminder for one completion, if that call is one. */
async function completionReminder(
  service: BlackboardService,
  exec: Readonly<ToolExecution>,
  agent: BoardAgent,
): Promise<string | undefined> {
  if (exec.name !== TASK_COMPLETE_TOOL || !isTaskComplete(exec.arguments)) return undefined
  return service.completionReminder(agent)
}

/** Collect every block the board wants appended to one tool result, in display order. */
async function appendedBlocks(
  service: BlackboardService,
  exec: Readonly<ToolExecution>,
  agent: BoardAgent,
): Promise<string[]> {
  const blocks: string[] = []
  const hint = await service.hints(agent, exec.name)
  if (hint !== undefined) blocks.push(hint)
  const reminder = await completionReminder(service, exec, agent)
  if (reminder !== undefined) blocks.push(reminder)
  return blocks
}

/**
 * Build the `tools/post-execute` policy that adds board hints to tool results as
 * logged context. The native result content is left untouched so its card keeps
 * rendering, and any board failure is reported without touching the tool result.
 * @param service - Board state holding the per-agent read watermarks.
 * @param onFailure - Receives a hint failure; the tool result is returned unchanged.
 * @returns A waterfall listener for `tools/post-execute`.
 */
export function createPostExecute(
  service: BlackboardService,
  onFailure?: (error: unknown) => void,
) {
  return async (
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || result.isError)
      return decision
    const { agent } = exec
    if (agent === undefined) return decision
    let blocks: string[]
    try {
      blocks = await appendedBlocks(service, exec, agent)
    } catch (error) {
      onFailure?.(error)
      return decision
    }
    if (blocks.length === 0) return decision
    return {
      kind: 'accept',
      ...(decision.content === undefined ? {} : { content: decision.content }),
      additionalContexts: [boardContext(blocks.join('\n')), ...(decision.additionalContexts ?? [])],
    }
  }
}

/** Mount the board on one profile: tools, result hints, and the per-turn write flag. */
export function apply(ctx: Context, config: Config): void {
  const service = new BlackboardService(ctx, resolveConfig(config))
  ctx.effect(() => registerBoardTools(ctx, service), 'blackboard: tools')
  ctx.on(
    'tools/post-execute',
    createPostExecute(service, (error) => {
      ctx.logger.warn(`blackboard: ${String(error)}; keeping the tool result unchanged`)
    }),
  )
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') service.resetTurn(agent.id)
  })
}
