/**
 * dsh-reme - recall matching ReMe memories before each user step.
 * @module dsh-reme
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { buildIngestPayload, isRootAgent, TurnBuffer, type IngestPayload } from './ingest.js'
import { buildTracePayload, TraceBuffer, type TraceConfig } from './trace.js'
import { registerObserverChannel } from './channel.js'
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
  type ReMeScope,
  type ReMeScopedSearch,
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
export {
  buildIngestPayload,
  isRootAgent,
  TurnBuffer,
  type IngestLimits,
  type IngestMessage,
  type IngestPayload,
  type TurnEvent,
} from './ingest.js'
export {
  buildTracePayload,
  redactText,
  TraceBuffer,
  type TraceCallPayload,
  type TraceConfig,
  type TraceEventCall,
  type TraceLimits,
  type TracePayload,
  type TraceSessionEvent,
} from './trace.js'

/** Turn-delivery settings with every field resolved; the payload shape they feed is a forward contract with the ReMe side. */
export interface IngestConfig {
  readonly enabled: boolean
  readonly path: string
  readonly timeoutMs: number
  readonly rootOnly: boolean
  readonly maxItemChars: number
  readonly maxTotalChars: number
}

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
  readonly ingest?: Partial<IngestConfig>
  readonly trace?: Partial<TraceConfig>
}

const OBSERVER_TIMEOUT_MS = 5000

export const TRACE_DEFAULTS: TraceConfig = {
  enabled: false,
  path: '/ingest_trace',
  timeoutMs: 1000,
  rootOnly: true,
  maxCalls: 20,
  maxItemChars: 4000,
  maxTotalChars: 20_000,
}

const INGEST_DEFAULTS: IngestConfig = {
  enabled: true,
  path: '/ingest_turn',
  timeoutMs: 1000,
  rootOnly: true,
  maxItemChars: 8000,
  maxTotalChars: 32_000,
}

/**
 * Resolve the ingest row one field at a time.
 * schemastery does not fill defaults inside a present nested object, so a row
 * that only overrides `path` would otherwise leave `enabled` undefined.
 * @param given - the raw `ingest` mapping from the composition row.
 */
export function resolveIngest(given: Partial<IngestConfig> | undefined): IngestConfig {
  if (given === undefined) return INGEST_DEFAULTS
  return {
    enabled: given.enabled ?? INGEST_DEFAULTS.enabled,
    path: given.path ?? INGEST_DEFAULTS.path,
    timeoutMs: given.timeoutMs ?? INGEST_DEFAULTS.timeoutMs,
    rootOnly: given.rootOnly ?? INGEST_DEFAULTS.rootOnly,
    maxItemChars: given.maxItemChars ?? INGEST_DEFAULTS.maxItemChars,
    maxTotalChars: given.maxTotalChars ?? INGEST_DEFAULTS.maxTotalChars,
  }
}

/**
 * Resolve the trace row one field at a time, same reason as {@link resolveIngest}.
 * @param given - the raw `trace` mapping from the composition row.
 */
export function resolveTrace(given: Partial<TraceConfig> | undefined): TraceConfig {
  if (given === undefined) return TRACE_DEFAULTS
  return {
    enabled: given.enabled ?? TRACE_DEFAULTS.enabled,
    path: given.path ?? TRACE_DEFAULTS.path,
    timeoutMs: given.timeoutMs ?? TRACE_DEFAULTS.timeoutMs,
    rootOnly: given.rootOnly ?? TRACE_DEFAULTS.rootOnly,
    maxCalls: given.maxCalls ?? TRACE_DEFAULTS.maxCalls,
    maxItemChars: given.maxItemChars ?? TRACE_DEFAULTS.maxItemChars,
    maxTotalChars: given.maxTotalChars ?? TRACE_DEFAULTS.maxTotalChars,
  }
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
  ingest: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .description('Deliver each finished turn to the ReMe side.'),
    path: Schema.string().default('/ingest_turn').description('Job path appended to `endpoint`.'),
    timeoutMs: Schema.natural()
      .min(50)
      .max(30_000)
      .default(1000)
      .description('Per-delivery latency budget.'),
    rootOnly: Schema.boolean().default(true).description('Deliver root-agent turns only.'),
    maxItemChars: Schema.natural()
      .min(256)
      .default(8000)
      .description('Characters kept per message.'),
    maxTotalChars: Schema.natural()
      .min(512)
      .default(32_000)
      .description('Characters kept for the whole payload.'),
  }),
  trace: Schema.object({
    enabled: Schema.boolean()
      .default(false)
      .description("Deliver each finished turn's observable tool calls; off unless asked for."),
    path: Schema.string().default('/ingest_trace').description('Job path appended to `endpoint`.'),
    timeoutMs: Schema.natural()
      .min(50)
      .max(30_000)
      .default(1000)
      .description('Per-delivery latency budget.'),
    rootOnly: Schema.boolean().default(true).description('Deliver root-agent turns only.'),
    maxCalls: Schema.natural().min(1).max(200).default(20).description('Calls kept per turn.'),
    maxItemChars: Schema.natural()
      .min(64)
      .default(4000)
      .description('Characters kept per argument or result field.'),
    maxTotalChars: Schema.natural()
      .min(512)
      .default(20_000)
      .description('Characters kept for the whole trace payload.'),
  }),
})

/** The subset of the client the plugin calls. */
export interface RecallClient {
  searchScoped: ReMeClient['searchScoped']
  dispatch: ReMeClient['dispatch']
}

/** Everything one step's recall decision reads; `cwd` is `''` when the host has no session directory. */
export interface RecallInput {
  readonly decision: PreStepDecision
  readonly messages: readonly UserMessage[]
  readonly step: number
  readonly cwd: string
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
  const outcome = await sink.client.searchScoped(
    prompt,
    sink.config.limit,
    sink.config.minScore,
    input.cwd,
    { signal: input.signal, timeoutMs: sink.config.timeoutMs },
  )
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
  const logger = ctx.logger
  const client = deps.client ?? new ReMeClient(config.endpoint)
  const trace = resolveTrace(config.trace)

  registerObserverChannel(ctx, {
    endpoint: config.endpoint,
    timeoutMs: OBSERVER_TIMEOUT_MS,
    log: (line, ...args) => logger.debug(`dsh-reme: ${line}`, ...args),
  })

  if (trace.enabled) {
    const traceBuffers = new WeakMap<object, TraceBuffer>()
    const traceBufferOf = (session: object): TraceBuffer => {
      const existing = traceBuffers.get(session)
      if (existing !== undefined) return existing
      const created = new TraceBuffer()
      traceBuffers.set(session, created)
      return created
    }

    ctx.on('session/event', (session, event) => {
      traceBufferOf(session).observe(event)
    })

    ctx.on('agent/turn-stopping', ({ agent, turn }) => {
      try {
        if (trace.rootOnly && !isRootAgent(ctx.get('subagents'), agent)) return
        const session = agent.session
        if (session === undefined) return
        const cwd = session.header.cwd
        const payload = buildTracePayload({
          calls: traceBufferOf(session).take(turn),
          turn,
          sessionId: session.id,
          ...(cwd === undefined || cwd === '' ? {} : { cwd }),
          limits: {
            maxCalls: trace.maxCalls,
            maxItemChars: trace.maxItemChars,
            maxTotalChars: trace.maxTotalChars,
          },
        })
        if (payload === undefined) return
        void (async () => {
          const outcome = await client.dispatch(trace.path, payload, { timeoutMs: trace.timeoutMs })
          if (!outcome.ok) logger.debug('dsh-reme: trace delivery failed: %s', outcome.error)
        })().catch((error: unknown) => {
          logger.debug('dsh-reme: trace delivery failed: %s', String(error))
        })
      } catch (error) {
        logger.debug('dsh-reme: trace delivery failed: %s', String(error))
      }
    })
  }

  if (!config.enabled) return
  const ingest = resolveIngest(config.ingest)

  const deliver = async (payload: IngestPayload): Promise<void> => {
    const outcome = await client.dispatch(ingest.path, payload, { timeoutMs: ingest.timeoutMs })
    if (!outcome.ok) logger.debug('dsh-reme: ingest failed: %s', outcome.error)
  }

  if (ingest.enabled) {
    const buffers = new WeakMap<object, TurnBuffer>()
    const bufferOf = (session: object): TurnBuffer => {
      const existing = buffers.get(session)
      if (existing !== undefined) return existing
      const created = new TurnBuffer()
      buffers.set(session, created)
      return created
    }

    ctx.on('session/event', (session, event) => {
      bufferOf(session).observe(event)
    })

    ctx.on('agent/turn-stopping', ({ agent, turn }) => {
      if (ingest.rootOnly && !isRootAgent(ctx.get('subagents'), agent)) return
      const session = agent.session
      if (session === undefined) return
      const payload = buildIngestPayload({
        messages: bufferOf(session).take(turn),
        turn,
        sessionId: session.id,
        cwd: session.header.cwd,
        limits: { maxItemChars: ingest.maxItemChars, maxTotalChars: ingest.maxTotalChars },
      })
      if (payload === undefined) return
      deliver(payload).catch((error: unknown) => {
        logger.debug('dsh-reme: ingest failed: %s', String(error))
      })
    })
  }

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const message = await recallFor(
      { decision, messages, step, cwd: agent.session?.header.cwd ?? '', signal },
      { client, config, log: (line, ...args) => logger.debug(`dsh-reme: ${line}`, ...args) },
    )
    if (message === undefined) return decision
    return { ...decision, messages: [...decision.messages, message] }
  })
}
