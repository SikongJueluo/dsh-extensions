/** @module reme/recall */
import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ReMeHit } from './reme/client.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'reme-memory': {
      kind: 'reme-memory'
      form: 'recall'
      summary: string
    }
  }
}

/** Truncation budgets applied to one injected recall block. */
export interface RecallLimits {
  readonly maxHits: number
  readonly maxItemChars: number
  readonly maxTotalChars: number
}

/** The rendered block plus the hit count recorded in the message summary. */
export interface RecallBlock {
  readonly text: string
  readonly hits: number
}

const HEADER = '[ReMe] 以下片段来自长期记忆，可能与当前对话相关；引用时带上路径与行号。'

/** Count Unicode code points, not UTF-16 units: an emoji is one character. */
export function codePointCount(text: string): number {
  return Array.from(text).length
}

function clip(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`
}

/** User-role text only; injected notices and other synthetic sources are not a query. */
export function toUserPromptText(messages: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    for (const block of message.content) if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Render hits into one bounded block, dropping duplicates and overflow.
 * @param limits - hit count and character budgets for the whole block.
 * @returns the block, or `undefined` when no hit survived the budgets.
 */
export function renderRecall(
  hits: readonly ReMeHit[],
  limits: RecallLimits,
): RecallBlock | undefined {
  const seen = new Set<string>()
  const items: string[] = []
  let total = codePointCount(HEADER)
  for (const hit of hits) {
    if (items.length >= limits.maxHits) break
    const where = `${hit.path}:${String(hit.startLine)}-${String(hit.endLine)}`
    if (seen.has(where)) continue
    seen.add(where)
    const text = hit.text.trim()
    if (text === '') continue
    const item = `- ${where}\n${clip(text, limits.maxItemChars)}`
    const itemPoints = codePointCount(item)
    if (total + itemPoints + 1 > limits.maxTotalChars) continue
    total += itemPoints + 1
    items.push(item)
  }
  if (items.length === 0) return undefined
  return { text: [HEADER, ...items].join('\n'), hits: items.length }
}

/** Wrap the block as a synthetic user message whose `source.kind` is not `user`. */
export function buildRecallMessage(block: RecallBlock): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: block.text }],
    source: {
      kind: 'reme-memory',
      form: 'recall',
      summary: boundContextSummary(`ReMe 召回 ${String(block.hits)} 条记忆`),
    },
  })
}
