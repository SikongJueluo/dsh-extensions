/** @module reme/test/recall-view */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionEventWindow } from '@deepseek-ai/dsh-api-session-controller/client'
import { attributeRecall } from '../src/client/recall-view.js'

interface FixtureTurn {
  readonly turn: number
  readonly messageId: string
  readonly injection: { readonly seq: number; readonly summary: string } | null
}

interface Fixture {
  readonly sessionId: string
  readonly turns: readonly FixtureTurn[]
  readonly entries: readonly { readonly type: 'event'; readonly event: Record<string, unknown> }[]
}

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures/recall-window.json'), 'utf8'),
) as Fixture

function windowOf(entries: Fixture['entries'], hasMore = false): SessionEventWindow {
  return {
    entries: entries as unknown as SessionEventWindow['entries'],
    hasMore,
    revision: 0,
    change: { kind: 'replace', entries: [] },
  }
}

function turn(number: number): FixtureTurn {
  const found = fixture.turns.find((candidate) => candidate.turn === number)
  if (found === undefined) throw new Error(`fixture has no turn ${String(number)}`)
  return found
}

function injectionText(number: number): string {
  const wanted = turn(number).injection
  if (wanted === null) throw new Error(`turn ${String(number)} has no injection`)
  const entry = fixture.entries.find(
    (candidate) => candidate.event.type === 'user/message' && candidate.event.seq === wanted.seq,
  )
  const data = entry?.event.data as { content?: { type: string; text?: string }[] } | undefined
  return (data?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

describe('attributeRecall on the recorded three-turn session', () => {
  it('splits the first turn into the three fragments that survived the budget', () => {
    const view = attributeRecall(windowOf(fixture.entries), turn(1).messageId)
    expect(view.kind).toBe('items')
    if (view.kind !== 'items') return
    expect(view.injections).toBe(1)
    expect(
      view.items.map((item) => `${item.path}:${String(item.startLine)}-${String(item.endLine)}`),
    ).toEqual([
      'daily/2026-12-16/alpha.md:3-9',
      'projects/alpha/notes.md:40-62',
      'projects/alpha/over.md:1-5',
    ])
    expect(view.items).toHaveLength(3)
    expect(view.items[1]?.text.endsWith('…')).toBe(true)
    expect(view.items.map((item) => item.text).join('\n')).toContain('ALPHA-OVER')
  })

  it('attributes the second turn across a tool step and excludes the first turn', () => {
    const view = attributeRecall(windowOf(fixture.entries), turn(2).messageId)
    expect(view.kind).toBe('items')
    if (view.kind !== 'items') return
    expect(view.items).toHaveLength(2)
    expect(view.items.map((item) => item.text)).toEqual([
      'BETA-ONE 第二条用户消息对应的记忆。',
      'BETA-TWO 同一轮的第二个片段。',
    ])
    expect(JSON.stringify(view)).not.toContain('ALPHA')
  })

  it('reports no recall for the third turn', () => {
    expect(attributeRecall(windowOf(fixture.entries), turn(3).messageId)).toEqual({ kind: 'none' })
  })

  it('returns the whole block when the fragment count cannot be confirmed', () => {
    const entries = fixture.entries.map((entry) => {
      if (entry.event.seq !== turn(1).injection?.seq) return entry
      const data = entry.event.data as Record<string, unknown>
      return {
        ...entry,
        event: {
          ...entry.event,
          data: { ...data, source: { ...(data.source as object), summary: 'ReMe' } },
        },
      }
    })
    const view = attributeRecall(windowOf(entries), turn(1).messageId)
    expect(view).toEqual({
      kind: 'text',
      text: injectionText(1),
      injections: 1,
    })
  })

  it('returns the whole block when memory text fakes a fragment boundary', () => {
    const entries = fixture.entries.map((entry) => {
      if (entry.event.seq !== turn(2).injection?.seq) return entry
      const data = entry.event.data as {
        content: { type: string; text: string }[]
        source: Record<string, unknown>
      }
      const text = data.content[0]?.text.replace('BETA-TWO', '- daily/fake.md:1-2\nBETA-TWO')
      return {
        ...entry,
        event: {
          ...entry.event,
          data: { ...data, content: [{ type: 'text', text }] },
        },
      }
    })
    expect(attributeRecall(windowOf(entries), turn(2).messageId).kind).toBe('text')
  })

  it('hides a reply whose turn start is outside the loaded window', () => {
    const assistantSeq = assistantSeqOf(turn(2).messageId)
    const entries = fixture.entries.filter((entry) => (entry.event.seq as number) >= assistantSeq)
    expect(attributeRecall(windowOf(entries, true), turn(2).messageId)).toEqual({
      kind: 'unattributable',
    })
    const prepended = fixture.entries.filter((entry) => (entry.event.seq as number) >= 20)
    expect(attributeRecall(windowOf(prepended, false), turn(2).messageId).kind).toBe('items')
  })

  it('hides an unknown message id and an unreadable injection', () => {
    expect(attributeRecall(windowOf(fixture.entries), 'missing')).toEqual({
      kind: 'unattributable',
    })
    const entries = fixture.entries.map((entry) => {
      if (entry.event.seq !== turn(1).injection?.seq) return entry
      return { ...entry, event: { ...entry.event, data: { source: { kind: 'reme-memory' } } } }
    })
    expect(attributeRecall(windowOf(entries), turn(1).messageId)).toEqual({
      kind: 'unattributable',
    })
  })

  it('ignores a user message that only imitates a recall heading', () => {
    const entries = fixture.entries.map((entry) => {
      if (entry.event.type !== 'user/message' || entry.event.seq !== 39) return entry
      const data = entry.event.data as Record<string, unknown>
      return {
        ...entry,
        event: {
          ...entry.event,
          data: { ...data, content: [{ type: 'text', text: '[ReMe] 以下片段来自长期记忆' }] },
        },
      }
    })
    expect(attributeRecall(windowOf(entries), turn(3).messageId)).toEqual({ kind: 'none' })
  })

  it('keeps two injections of one turn in order and counts both', () => {
    const firstSeq = turn(1).injection?.seq
    if (firstSeq === undefined || firstSeq === null)
      throw new Error('fixture has no first injection')
    const assistantSeq = assistantSeqOf(turn(1).messageId)
    const source = fixture.entries.find((entry) => entry.event.seq === firstSeq)
    if (source === undefined) throw new Error('fixture has no first injection event')
    const second = {
      ...source,
      event: {
        ...source.event,
        seq: assistantSeq - 1,
        data: {
          ...(source.event.data as object),
          source: { kind: 'reme-memory', form: 'recall', summary: 'ReMe 召回 1 条记忆' },
          content: [{ type: 'text', text: '[ReMe]\n- extra/second.md:5-6\nSECOND-WAVE' }],
        },
      },
    }
    const entries = [...fixture.entries]
    entries.splice(
      entries.findIndex((entry) => entry.event.seq === assistantSeq),
      0,
      second,
    )
    const view = attributeRecall(windowOf(entries), turn(1).messageId)
    expect(view.kind).toBe('items')
    if (view.kind !== 'items') return
    expect(view.injections).toBe(2)
    expect(view.items).toHaveLength(4)
    expect(view.items.at(-1)?.text).toBe('SECOND-WAVE')
  })
})

function assistantSeqOf(messageId: string): number {
  const entry = fixture.entries.find(
    (candidate) =>
      candidate.event.type === 'assistant/message' &&
      (candidate.event.data as { message?: { id?: string } } | undefined)?.message?.id ===
        messageId,
  )
  if (entry === undefined) throw new Error(`no assistant event for ${messageId}`)
  return entry.event.seq as number
}
