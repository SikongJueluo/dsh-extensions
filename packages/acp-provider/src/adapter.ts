import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  fileHandleText,
  offloadedImageText,
  requestImageHandleText,
  resolveRetryPolicy,
  textOnlyImageText,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { FileLinkNormalizer } from './file-links.js'
import { imageAccess, imageRequestTarget } from './media.js'
import type { AcpRuntime } from './runtime.js'
import type { AcpBackendSpec, AcpCatalogModel, AcpPromptBlock } from './types.js'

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
const usageUpdateWire = z.object({
  used: optionalCount,
  size: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((value) => value ?? undefined),
})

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

function alignedUsage(
  value: z.infer<typeof usageWire> | null | undefined,
  lastUsed: number | undefined,
): TokenUsage | undefined {
  if (!value) {
    if (lastUsed === undefined) return undefined
    return { inputTokens: lastUsed, outputTokens: 0, totalTokens: lastUsed }
  }
  const mapped = tokenUsage(value)
  if (lastUsed === undefined) return mapped
  const promptSum =
    mapped.inputTokens + (mapped.cacheReadTokens ?? 0) + (mapped.cacheWriteTokens ?? 0)
  if (promptSum <= lastUsed) return mapped
  const { outputTokens } = mapped
  return {
    inputTokens: lastUsed,
    outputTokens,
    totalTokens: lastUsed + outputTokens,
    ...(mapped.reasoningTokens !== undefined && mapped.reasoningTokens <= outputTokens
      ? { reasoningTokens: mapped.reasoningTokens }
      : {}),
  }
}

function isUserInput(message: { role: string; source?: { kind: string } }): boolean {
  return message.role === 'user' && message.source?.kind !== 'runtime-context'
}

type RequestImageVersion = Awaited<ReturnType<AttachmentStore['readImageRequest']>>

function offloadedImageIndexes(
  message: GenerateOptions['messages'][number],
): Set<number> | undefined {
  if (message.id === undefined) return undefined
  const indexes = new Set<number>()
  let index = 0
  for (const block of message.content) {
    if (block.type !== 'image') continue
    if (block.offloaded === true) indexes.add(index)
    index++
  }
  return indexes.size > 0 ? indexes : undefined
}

/** Latest per-occurrence offload marks keyed by message id, from the derived request messages. */
function offloadedByMessage(messages: GenerateOptions['messages']): Map<string, Set<number>> {
  const marks = new Map<string, Set<number>>()
  for (const message of messages) {
    const indexes = offloadedImageIndexes(message)
    if (indexes !== undefined && message.id !== undefined) marks.set(message.id, indexes)
  }
  return marks
}

async function readImageVersions(
  refs: readonly ImageAttachmentRef[],
  attachments: AttachmentStore,
  signal: AbortSignal,
): Promise<Map<string, RequestImageVersion>> {
  const versions = new Map<string, RequestImageVersion>()
  await Promise.all(
    refs.map(async (ref) => {
      versions.set(
        ref.attachmentId,
        await attachments.readImageRequest(ref, imageRequestTarget(ref), signal),
      )
    }),
  )
  return versions
}

function addFileBlock(
  prompt: AcpPromptBlock[],
  block: Extract<ContentBlock, { type: 'file' }>,
  attachments: AttachmentStore | undefined,
): void {
  const ref = block.attachment
  const hostPath = attachments?.fileHostPath(ref)
  if (hostPath !== undefined)
    prompt.push({
      type: 'resource_link',
      uri: pathToFileURL(hostPath).href,
      name: ref.name,
      size: ref.bytes,
    })
  prompt.push({ type: 'text', text: fileHandleText(ref, hostPath) })
}

interface PromptSources {
  readonly originals: ReadonlyMap<string, UserMessage>
  readonly messages: GenerateOptions['messages']
  readonly supportsImage: boolean
  readonly attachments: AttachmentStore | undefined
  readonly signal: AbortSignal
}

/** Latest per-occurrence offload state and live refs for one admitted message. */
interface AdmittedMessage {
  readonly original: UserMessage
  readonly offloaded: ReadonlySet<number> | undefined
  readonly liveImages: readonly ImageAttachmentRef[]
}

/**
 * Assemble the new-turn prompt from the original user messages, taking the
 * latest per-occurrence offload marks from the derived request messages.
 */
async function promptBlocks(sources: PromptSources): Promise<AcpPromptBlock[]> {
  const { originals, messages, supportsImage, signal } = sources
  const attachments = sources.attachments
  const marks = offloadedByMessage(messages)
  const admitted: AdmittedMessage[] = messages.flatMap((message) => {
    const original = message.id === undefined ? undefined : originals.get(message.id)
    if (!original || !isUserInput(message)) return []
    const offloaded = message.id === undefined ? undefined : marks.get(message.id)
    let imageIndex = -1
    const liveImages: ImageAttachmentRef[] = []
    for (const block of original.content) {
      if (block.type !== 'image') continue
      imageIndex++
      if (block.offloaded !== true && offloaded?.has(imageIndex) !== true)
        liveImages.push(block.attachment)
    }
    return [{ original, offloaded, liveImages: dedupeRefs(liveImages) }]
  })
  const needsBytes = supportsImage && admitted.some(({ liveImages }) => liveImages.length > 0)
  if (needsBytes && !attachments)
    throw new LlmError(
      'the attachment service is unavailable; cannot read request images',
      'UNSUPPORTED_CONTENT',
    )
  const versions: Map<string, RequestImageVersion> =
    needsBytes && attachments
      ? await readImageVersions(
          admitted.flatMap(({ liveImages }) => liveImages),
          attachments,
          signal,
        )
      : new Map<string, RequestImageVersion>()
  const prompt: AcpPromptBlock[] = []
  for (const { original, offloaded } of admitted) {
    if (prompt.length > 0) prompt.push({ type: 'text', text: '\n' })
    let imageIndex = -1
    for (const block of original.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) prompt.push({ type: 'text', text: block.text })
        continue
      }
      if (block.type === 'image') {
        imageIndex++
        const ref = block.attachment
        const access = attachments ? imageAccess(attachments, ref) : undefined
        if (block.offloaded === true || offloaded?.has(imageIndex) === true) {
          prompt.push({ type: 'text', text: offloadedImageText(ref, access) })
          continue
        }
        if (!supportsImage) {
          prompt.push({ type: 'text', text: textOnlyImageText(ref) })
          continue
        }
        const version = versions.get(ref.attachmentId)
        if (version === undefined)
          throw new LlmError(
            `no request image prepared for attachment ${ref.attachmentId}`,
            'INVALID_REQUEST',
          )
        prompt.push(
          { type: 'text', text: requestImageHandleText(ref, version, access) },
          {
            type: 'image',
            mimeType: version.mediaType,
            data: Buffer.from(version.data).toString('base64'),
          },
        )
        continue
      }
      if (block.type === 'file') {
        addFileBlock(prompt, block, attachments)
        continue
      }
      throw new LlmError(
        `ACP prompt cannot represent one ${block.type} block of the new user input`,
        'UNSUPPORTED_CONTENT',
      )
    }
  }
  if (prompt.length === 0)
    throw new LlmError('No new user content for ACP session/prompt', 'INVALID_REQUEST')
  return prompt
}

function dedupeRefs(refs: readonly ImageAttachmentRef[]): ImageAttachmentRef[] {
  const seen = new Set<string>()
  const unique: ImageAttachmentRef[] = []
  for (const ref of refs) {
    if (seen.has(ref.attachmentId)) continue
    seen.add(ref.attachmentId)
    unique.push(ref)
  }
  return unique
}

function modalities(
  spec: AcpBackendSpec,
  catalog: Awaited<ReturnType<AcpRuntime['catalog']>>,
): readonly ('text' | 'image')[] {
  const image = spec.capabilities?.image ?? catalog.promptCapabilities?.image ?? false
  return image ? ['text', 'image'] : ['text']
}

function info(
  provider: string,
  model: AcpCatalogModel,
  inputModalities: readonly ('text' | 'image')[],
): LlmModelInfo {
  return { provider, id: model.id, name: model.name, inputModalities }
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

function* flushLinks(
  block: Segment,
  index: number,
  links: FileLinkNormalizer,
): Generator<StreamChunk, void> {
  const rest = links.end()
  if (!rest) return
  block.text += rest
  yield { type: 'text-delta', index, text: rest }
}

function segment(wire: z.infer<typeof updateWire>): Segment | undefined {
  switch (wire.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return {
        type: wire.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning',
        text: chunkWire.parse(wire).content.text,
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
      mode: string
      inputs: ReadonlyMap<string, UserMessage> | undefined
      toolSet?: ResolvedToolSet
    },
    private readonly attachments: () => AttachmentStore | undefined = () => undefined,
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
    const catalog = await this.runtime.catalog()
    const inputModalities = modalities(this.spec, catalog)
    return catalog.models.map((model) => info(provider, model, inputModalities))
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
    const inputModalities = modalities(this.spec, catalog)
    const reasoning = entry.efforts?.length
      ? {
          efforts: entry.efforts.map((e) => ({ ...e, id: ReasoningEffortId(e.id) })),
          ...(defaultEffort && entry.efforts.some((e) => e.id === defaultEffort)
            ? { defaultEffort: ReasoningEffortId(defaultEffort) }
            : {}),
        }
      : undefined
    return {
      ...info(provider, entry, inputModalities),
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
    const { agent, cwd, inputs, toolSet } = readSession(sessionId, options.signal)
    if (inputs === undefined || inputs.size === 0)
      throw new LlmError(`No live step inputs for DSH session ${sessionId}`, 'INVALID_REQUEST')
    const catalog = await waitFor(this.runtime.catalog(), options.signal)
    const supportsImage = modalities(this.spec, catalog).includes('image')
    const prompt = await promptBlocks({
      originals: inputs,
      messages: options.messages,
      supportsImage,
      attachments: this.attachments(),
      signal: options.signal ?? new AbortController().signal,
    })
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
      prompt,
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
    let links: FileLinkNormalizer | undefined
    let index = -1
    let lastUsed: number | undefined
    try {
      for (;;) {
        const item = await reader.read()
        if (item.done) break
        if (signal.aborted) continue
        const wire = updateWire.parse(item.value)
        if (wire.sessionUpdate === 'usage_update') {
          const usage = usageUpdateWire.parse(wire)
          if (usage.size !== undefined) this.windows.set(options.model, usage.size)
          if (usage.used !== undefined) lastUsed = usage.used
          continue
        }
        const delta = segment(wire)
        if (!delta?.text) continue
        if (block?.type !== delta.type) {
          if (block) {
            if (links) yield* flushLinks(block, index, links)
            links = undefined
            yield { type: 'block-end', index, block }
          }
          index++
          block = { type: delta.type, text: '' }
          links = block.type === 'text' ? new FileLinkNormalizer() : undefined
          yield { type: 'block-start', index, blockType: block.type }
        }
        const text = links ? links.push(delta.text) : delta.text
        if (!text) continue
        block.text += text
        yield {
          type: delta.type === 'text' ? 'text-delta' : 'reasoning-delta',
          index,
          text,
        }
      }
      if (block) {
        if (links) yield* flushLinks(block, index, links)
        yield { type: 'block-end', index, block }
      }
      if (signal.aborted) {
        yield aborted()
        return
      }
      const completed = resultWire.parse(result)
      const usage = alignedUsage(completed.usage, lastUsed)
      if (usage) yield { type: 'usage', usage }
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
      if (!signal.aborted) {
        if (block && links) yield* flushLinks(block, index, links)
        throw error
      }
      if (block) {
        if (links) yield* flushLinks(block, index, links)
        yield { type: 'block-end', index, block }
      }
      yield aborted()
    } finally {
      stop.abort()
      await promptSettled
      reader.releaseLock()
    }
  }
}
