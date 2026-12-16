/** @module reme/client/recall-view */

import type { SessionEventWindow } from '@deepseek-ai/dsh-api-session-controller/client'

/** One memory fragment exactly as it was injected, with the captured source span. */
export interface RecallItem {
  readonly path: string
  readonly startLine: number
  readonly endLine: number
  readonly text: string
}

/** What the popover may show for one reply, after attribution and readability checks. */
export type RecallView =
  | { readonly kind: 'none' }
  | { readonly kind: 'unattributable' }
  | { readonly kind: 'items'; readonly items: readonly RecallItem[]; readonly injections: number }
  | { readonly kind: 'text'; readonly text: string; readonly injections: number }

interface SessionEventLike {
  readonly type: string
  readonly data?: unknown
}

interface InjectedText {
  readonly text: string
  readonly count: number | undefined
}

const RECALL_SOURCE = 'reme-memory'

const ITEM_START = /^- (.+):(\d+)-(\d+)$/u

function eventOf(entry: unknown): SessionEventLike | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const candidate = entry as { type?: unknown; event?: unknown }
  if (candidate.type !== 'event') return undefined
  const event = candidate.event
  if (typeof event !== 'object' || event === null) return undefined
  const typed = event as { type?: unknown; data?: unknown }
  if (typeof typed.type !== 'string') return undefined
  return { type: typed.type, data: typed.data }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function sourceOf(event: SessionEventLike): Record<string, unknown> | undefined {
  const source = field(event.data, 'source')
  return isRecord(source) ? source : undefined
}

function messageText(event: SessionEventLike): string | undefined {
  const content = field(event.data, 'content')
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    const text = field(block, 'text')
    if (field(block, 'type') === 'text' && typeof text === 'string') parts.push(text)
  }
  return parts.join('')
}

function summaryCount(summary: unknown): number | undefined {
  if (typeof summary !== 'string') return undefined
  const match = /\d+/u.exec(summary)
  if (match === null) return undefined
  return Math.trunc(Number(match[0]))
}

function parseItems(text: string): RecallItem[] {
  const items: RecallItem[] = []
  let current: { path: string; startLine: number; endLine: number; lines: string[] } | undefined
  for (const line of text.split('\n')) {
    const match = ITEM_START.exec(line)
    if (match === null) {
      if (current !== undefined) current.lines.push(line)
      continue
    }
    if (current !== undefined) items.push({ ...current, text: current.lines.join('\n') })
    const [, path, start, end] = match
    if (path === undefined || start === undefined || end === undefined) continue
    current = {
      path,
      startLine: Math.trunc(Number(start)),
      endLine: Math.trunc(Number(end)),
      lines: [],
    }
  }
  if (current !== undefined) items.push({ ...current, text: current.lines.join('\n') })
  return items
}

function readInjection(event: SessionEventLike): InjectedText | 'unreadable' | undefined {
  if (event.type !== 'user/message') return undefined
  const source = sourceOf(event)
  if (source?.kind !== RECALL_SOURCE) return undefined
  const text = messageText(event)
  if (text === undefined || text.trim() === '') return 'unreadable'
  return { text, count: summaryCount(source.summary) }
}

/**
 * Attribute the memory injected for one finalized reply's turn.
 * @param window - contiguous client event window for the reply's session.
 * @param messageId - durable id of the assistant message owning the action row.
 * @returns Items when every injection splits cleanly, else the verbatim block, or why to hide.
 */
export function attributeRecall(window: SessionEventWindow, messageId: string): RecallView {
  const events = window.entries.map(eventOf)
  let target = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    if (field(field(event.data, 'message'), 'id') === messageId) {
      target = index
      break
    }
  }
  if (target === -1) return { kind: 'unattributable' }
  const turn = field(events[target]?.data, 'turn')
  if (typeof turn !== 'number') return { kind: 'unattributable' }
  const injections: InjectedText[] = []
  let boundary = false
  for (let index = target - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    if (event.type === 'turn/start') {
      if (field(event.data, 'turn') !== turn) return { kind: 'unattributable' }
      boundary = true
      break
    }
    const injection = readInjection(event)
    if (injection === 'unreadable') return { kind: 'unattributable' }
    if (injection !== undefined) injections.push(injection)
  }
  if (!boundary) return { kind: 'unattributable' }
  if (injections.length === 0) return { kind: 'none' }
  injections.reverse()
  const blocks = injections.map((injection) => injection.text)
  const expected = injections.map((injection) => injection.count)
  const parsed = blocks.map((block) => parseItems(block))
  const reliable =
    expected.every((count) => count !== undefined) &&
    parsed.every((items, index) => items.length === expected[index])
  if (!reliable) return { kind: 'text', text: blocks.join('\n'), injections: blocks.length }
  return { kind: 'items', items: parsed.flat(), injections: blocks.length }
}
