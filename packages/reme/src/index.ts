/**
 * dsh-reme - recall matching ReMe memories before each user step.
 * @module dsh-reme
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ReMeClient } from './reme/client.js'
import {
  buildRecallMessage,
  codePointCount,
  renderRecall,
  toUserPromptText,
  type RecallLimits,
} from './recall.js'

export {
  ReMeClient,
  type ReMeCallOptions,
  type ReMeOutcome,
  type ReMeHit,
  type ReMeSearch,
} from './reme/client.js'
export {
  buildRecallMessage,
  codePointCount,
  renderRecall,
  toUserPromptText,
  type RecallBlock,
  type RecallLimits,
} from './recall.js'

/** Plugin-row configuration; `endpoint` is the only value a second machine changes. */
export interface Config {
  readonly endpoint: string
  readonly enabled: boolean
  readonly limit: number
  readonly minScore: number
  readonly timeoutMs: number
  readonly maxHits: number
  readonly maxItemChars: number
  readonly maxTotalChars: number
  readonly minPromptChars: number
}

export const Config = Schema.object({
  endpoint: Schema.string()
    .default('http://127.0.0.1:2333')
    .description('ReMe service base URL; change this to point the plugin at another machine.'),
  enabled: Schema.boolean().default(true).description('Recall before each user step.'),
  limit: Schema.natural().min(1).max(20).default(5).description('Hits requested per recall.'),
  minScore: Schema.number().min(0).max(1).default(0).description('Drop hits scored below this.'),
  timeoutMs: Schema.natural()
    .min(50)
    .max(30_000)
    .default(1500)
    .description('Per-recall latency budget.'),
  maxHits: Schema.natural().min(1).max(20).default(8).description('Hits injected per step.'),
  maxItemChars: Schema.natural().min(64).default(640).description('Characters kept per hit.'),
  maxTotalChars: Schema.natural()
    .min(256)
    .default(4000)
    .description('Characters kept for the whole injected block.'),
  minPromptChars: Schema.natural()
    .min(1)
    .default(7)
    .description('Skip recall for shorter user messages.'),
})

/** The subset of the client one recall needs. */
export interface RecallClient {
  search: ReMeClient['search']
}

/** Everything one step's recall decision reads. */
export interface RecallInput {
  readonly decision: PreStepDecision
  readonly messages: readonly UserMessage[]
  readonly step: number
  readonly signal: AbortSignal
}

/** Side effects one recall needs: the client, config, and a debug sink. */
export interface RecallSink {
  readonly client: RecallClient
  readonly config: Config
  readonly log: (message: string, ...args: readonly unknown[]) => void
}

/**
 * Build this step's recall message, or `undefined` when the step must pass through untouched.
 * Mirrors the loop's own admission rules so an injection never revives a step the host closed.
 * @param input - the decision, the claimed messages, the step number, and its abort signal.
 * @param sink - client, config, and debug sink for the recall.
 */
export async function recallFor(
  input: RecallInput,
  sink: RecallSink,
): Promise<UserMessage | undefined> {
  if (input.decision.kind !== 'enter' || input.signal.aborted) return undefined
  if (input.decision.messages.length === 0 && (input.step === 1 || input.messages.length > 0)) {
    return undefined
  }
  const prompt = toUserPromptText(input.decision.messages)
  if (prompt === '' || codePointCount(prompt) < sink.config.minPromptChars) return undefined
  const outcome = await sink.client.search(prompt, sink.config.limit, sink.config.minScore, {
    signal: input.signal,
    timeoutMs: sink.config.timeoutMs,
  })
  if (!outcome.ok) {
    sink.log('recall failed: %s', outcome.error)
    return undefined
  }
  if (input.signal.aborted) return undefined
  if (outcome.value.hits.length === 0) {
    sink.log('no memories matched')
    return undefined
  }
  const limits: RecallLimits = {
    maxHits: sink.config.maxHits,
    maxItemChars: sink.config.maxItemChars,
    maxTotalChars: sink.config.maxTotalChars,
  }
  const block = renderRecall(outcome.value.hits, limits)
  if (block === undefined) {
    sink.log('every hit fell outside the recall budget')
    return undefined
  }
  return buildRecallMessage(block)
}

/** Injectable seam so tests can drive the client without a live service. */
export interface ApplyDeps {
  readonly client?: RecallClient
}

/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - composition row config, validated by {@link Config}.
 * @param deps - injectable client for tests.
 */
export function apply(ctx: Context, config: Config, deps: ApplyDeps = {}): void {
  if (!config.enabled) return
  const logger = ctx.logger
  const client = deps.client ?? new ReMeClient(config.endpoint)

  ctx.on('agent/pre-step', async ({ messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const message = await recallFor(
      { decision, messages, step, signal },
      { client, config, log: (line, ...args) => logger.debug(`dsh-reme: ${line}`, ...args) },
    )
    if (message === undefined) return decision
    return { ...decision, messages: [...decision.messages, message] }
  })
}
