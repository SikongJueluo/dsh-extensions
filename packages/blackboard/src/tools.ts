/**
 * The two model-facing tools over the session-tree blackboard. Both resolve the
 * calling agent first, because the service picks the board of that agent's root
 * session rather than of the process.
 * @module dsh-blackboard/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { TOOL_READ, TOOL_WRITE } from './identity.js'
import { BOARD_KINDS } from './types.js'
import type { BlackboardService } from './service.js'

const WRITE_DESCRIPTION = [
  'Write one durable fact to the session-tree blackboard: a gotcha, a contract, or a decision that a parent or sibling agent would otherwise have to be told by hand.',
  'The key is stable, so writing the same key again overwrites that fact and the result reports the summary it replaced.',
  'Keep the summary to one line: it is the text other agents see as a hint, and the full board is one board_read away.',
].join(' ')

const READ_DESCRIPTION = [
  'Read the whole board of the current session tree: every keyed fact with its kind, scope, author, and per-key version.',
  'Use it when a hint on another tool result looks relevant and the saved text matters, instead of guessing from the title.',
].join(' ')

/** Build the `board_write` definition bound to one service. */
function defineWriteTool(service: BlackboardService): ToolDefinition {
  return defineTool({
    name: TOOL_WRITE,
    description: WRITE_DESCRIPTION,
    parameters: {
      key: {
        type: 'string',
        required: true,
        description:
          'Stable key naming the fact, e.g. "auth-refresh-race". The same key overwrites the earlier summary.',
      },
      summary: {
        type: 'string',
        required: true,
        description: "One-line fact worth another agent's context, ideally under 120 characters.",
      },
      kind: {
        type: 'string',
        enum: [...BOARD_KINDS],
        description:
          'gotcha (a trap), contract (an interface others must honor), or decision (why something is the way it is). Defaults to gotcha.',
      },
      scope: {
        type: 'string',
        description: 'Path prefix the fact applies to, e.g. "src/auth/". Defaults to global.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          version: { type: 'integer', required: true },
          key: { type: 'string', required: true },
          total: { type: 'integer', required: true },
          previousSummary: { type: 'string' },
          notice: { type: 'string' },
        },
      } as const,
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            `[board v${value.version}] wrote ${value.key} (${value.total} entries on the board)`,
            ...(value.previousSummary === undefined ? [] : [`replaced: ${value.previousSummary}`]),
            ...(value.notice === undefined ? [] : [value.notice]),
          ].join('\n'),
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { agent } = exec
      if (agent === undefined)
        throw new Error(`${TOOL_WRITE} 需要在会话中调用（缺少执行代理身份）。`)
      const result = await service.write(agent, args)
      service.noteBoardWrite(agent)
      return {
        version: result.version,
        key: result.key,
        total: result.total,
        ...(result.previousSummary === undefined
          ? {}
          : { previousSummary: result.previousSummary }),
        ...(result.notice === undefined ? {} : { notice: result.notice }),
      }
    },
  })
}

/** Build the `board_read` definition bound to one service. */
function defineReadTool(service: BlackboardService): ToolDefinition {
  return defineTool({
    name: TOOL_READ,
    description: READ_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          version: { type: 'integer', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                key: { type: 'string', required: true },
                summary: { type: 'string', required: true },
                kind: { type: 'string', required: true, enum: [...BOARD_KINDS] },
                scope: { type: 'string', required: true },
                author: { type: 'string', required: true },
                version: { type: 'integer', required: true },
              },
            },
          },
        },
      } as const,
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            `[board v${value.version}] ${value.entries.length} entries`,
            ...value.entries.map(
              (entry) =>
                `  ${entry.key} (${entry.kind} | ${entry.scope} | ${entry.author} | v${entry.version}) — ${entry.summary}`,
            ),
          ].join('\n'),
        },
      ],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const { agent } = exec
      if (agent === undefined)
        throw new Error(`${TOOL_READ} 需要在会话中调用（缺少执行代理身份）。`)
      const snapshot = await service.read(agent)
      return { version: snapshot.version, entries: [...snapshot.entries] }
    },
  })
}

/**
 * Register `board_write` and `board_read` for the tree-wide blackboard.
 * @param ctx - Host context owning the tool registry.
 * @param service - Board state shared by both tools.
 * @returns A disposer that unregisters both tools.
 */
export function registerBoardTools(ctx: Context, service: BlackboardService): () => void {
  const disposers = [
    ctx.tools.register(defineWriteTool(service)),
    ctx.tools.register(defineReadTool(service)),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
