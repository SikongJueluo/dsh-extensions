import type { Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, LlmError, ReasoningEffortId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { AcpRuntime } from './runtime.js'
import type { AcpBackendSpec, AcpCatalogModel, AcpMode } from './types.js'

const count = z.number().int().nonnegative()
const optionalCount = count.nullish().transform((value) => value ?? undefined)
const usageWire = z.object({
  inputTokens: count,
  outputTokens: count,
  totalTokens: optionalCount,
  cachedReadTokens: optionalCount,
  cachedWriteTokens: optionalCount,
  thoughtTokens: optionalCount,
})
const resultWire = z.object({
  stopReason: z.enum(['end_turn', 'max_tokens', 'cancelled', 'refusal', 'max_turn_requests']),
  usage: usageWire.nullish(),
})
const updateWire = z.looseObject({ sessionUpdate: z.string() })
const chunkWire = z.object({ content: z.object({ type: z.literal('text'), text: z.string() }) })
const toolWire = z.object({
  toolCallId: z.string(),
  title: z.string().nullish(),
  status: z.string().nullish(),
  name: z.string().nullish(),
})
const windowWire = z.object({ size: z.number().int().positive() })

function tokenUsage(value: z.infer<typeof usageWire>): TokenUsage {
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    ...(value.totalTokens !== undefined ? { totalTokens: value.totalTokens } : {}),
    ...(value.cachedReadTokens !== undefined ? { cacheReadTokens: value.cachedReadTokens } : {}),
    ...(value.cachedWriteTokens !== undefined ? { cacheWriteTokens: value.cachedWriteTokens } : {}),
    ...(value.thoughtTokens !== undefined ? { reasoningTokens: value.thoughtTokens } : {}),
  }
}

function isUserInput(message: { role: string; source?: { kind: string } }): boolean {
  return message.role === 'user' && message.source?.kind !== 'runtime-context'
}

function promptText(
  messages: GenerateOptions['messages'],
  admitted: ReadonlySet<string> | undefined,
): string {
  const text = messages
    .filter(
      (message) => message.id !== undefined && admitted?.has(message.id) && isUserInput(message),
    )
    .map((message) =>
      message.content
        .map((block) => {
          if (block.type !== 'text')
            throw new LlmError(
              `ACP supports text input only, not ${block.type}`,
              'UNSUPPORTED_CONTENT',
            )
          return block.text
        })
        .join(''),
    )
    .join('\n')
  if (!text.trim()) throw new LlmError('No new user text for ACP session/prompt', 'INVALID_REQUEST')
  return text
}

function info(provider: string, model: AcpCatalogModel): LlmModelInfo {
  return { provider, id: model.id, name: model.name, inputModalities: ['text'] }
}

async function waitFor<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  let abort!: () => void
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new LlmError('ACP model lookup cancelled', 'ABORTED'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([pending, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

const aborted = (): StreamChunk => ({
  type: 'finish',
  reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP prompt cancelled' } },
})

type Segment = { type: 'text' | 'reasoning'; text: string }

function segment(wire: z.infer<typeof updateWire>): Segment | undefined {
  switch (wire.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return {
        type: wire.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning',
        text: chunkWire.parse(wire).content.text,
      }
    case 'tool_call':
    case 'tool_call_update': {
      const tool = toolWire.parse(wire)
      return {
        type: 'reasoning',
        text: `\n[${(tool.name ?? tool.title ?? tool.toolCallId).slice(0, 160)}${tool.status ? `: ${tool.status}` : ''}]\n`,
      }
    }
    default:
      return undefined
  }
}

export class AcpLlmAdapter extends LlmAdapter {
  private readonly windows = new Map<string, number>()
  constructor(
    private readonly spec: AcpBackendSpec,
    private readonly runtime: AcpRuntime,
    private readonly sessionFor: (
      id: NonNullable<GenerateOptions['sessionId']>,
      signal?: AbortSignal,
    ) => {
      agent: Agent
      cwd: string
      mode: AcpMode
      admitted: ReadonlySet<string> | undefined
      toolSet?: ResolvedToolSet
    },
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.spec.displayName }
  }

  override providerRetryPolicy(provider: string) {
    return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, provider)
  }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    return (await this.runtime.catalog()).models.map((model) => info(provider, model))
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted()
    const catalog = await waitFor(this.runtime.catalog(), signal)
    const entry = catalog.models.find((candidate) => candidate.id === model)
    if (!entry) throw new LlmError(`Unknown ACP model ${model}`, 'UNKNOWN_MODEL')
    const contextWindow = this.windows.get(model) ?? catalog.contextWindow
    const defaultEffort = entry.defaultEffort ?? catalog.defaultEffort
    const reasoning = entry.efforts?.length
      ? {
          efforts: entry.efforts.map((e) => ({ ...e, id: ReasoningEffortId(e.id) })),
          ...(defaultEffort && entry.efforts.some((e) => e.id === defaultEffort)
            ? { defaultEffort: ReasoningEffortId(defaultEffort) }
            : {}),
        }
      : undefined
    return {
      ...info(provider, entry),
      ...(contextWindow !== undefined ? { context: { contextWindow } } : {}),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  override async *stream(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    if (options.signal?.aborted) {
      yield aborted()
      return
    }
    if (options.purpose !== undefined || !options.sessionId)
      throw new LlmError(
        'ACP requires an ordinary, session-bound conversation turn',
        'INVALID_REQUEST',
      )
    const sessionId = options.sessionId
    const readSession = this.sessionFor
    const { agent, cwd, admitted, toolSet } = readSession(sessionId, options.signal)
    const text = promptText(options.messages, admitted)
    const stop = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
    const turn = {
      agent,
      cwd,
      sessionId,
      toolSet,
      get mode() {
        return readSession(sessionId, options.signal).mode
      },
      model: options.model,
      effort: options.reasoningEffort,
      text,
      signal,
    }
    let result: unknown
    let promptSettled!: Promise<void>
    const reader = new ReadableStream<unknown>({
      start: (controller) => {
        promptSettled = this.runtime
          .prompt(turn, (update) => controller.enqueue(update))
          .then(
            (value) => {
              result = value
              return controller.close()
            },
            (error: unknown) => controller.error(error),
          )
      },
    }).getReader()
    let block: Segment | undefined
    let index = -1
    try {
      for (;;) {
        const item = await reader.read()
        if (item.done) break
        if (signal.aborted) continue
        const wire = updateWire.parse(item.value)
        if (wire.sessionUpdate === 'usage_update') {
          this.windows.set(options.model, windowWire.parse(wire).size)
          continue
        }
        const delta = segment(wire)
        if (!delta?.text) continue
        if (block?.type !== delta.type) {
          if (block) yield { type: 'block-end', index, block }
          index++
          block = { type: delta.type, text: '' }
          yield { type: 'block-start', index, blockType: block.type }
        }
        block.text += delta.text
        yield {
          type: delta.type === 'text' ? 'text-delta' : 'reasoning-delta',
          index,
          text: delta.text,
        }
      }
      if (block) yield { type: 'block-end', index, block }
      if (signal.aborted) {
        yield aborted()
        return
      }
      const completed = resultWire.parse(result)
      if (completed.usage) yield { type: 'usage', usage: tokenUsage(completed.usage) }
      switch (completed.stopReason) {
        case 'end_turn':
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        case 'max_tokens':
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        case 'cancelled':
          yield aborted()
          return
        case 'refusal':
          throw new LlmError('ACP backend refused the prompt', 'CONTENT_REFUSED')
        case 'max_turn_requests':
          throw new LlmError('ACP backend reached its turn request limit', 'INVALID_RESPONSE')
      }
    } catch (error) {
      if (!signal.aborted) throw error
      if (block) yield { type: 'block-end', index, block }
      yield aborted()
    } finally {
      stop.abort()
      await promptSettled
      reader.releaseLock()
    }
  }
}
