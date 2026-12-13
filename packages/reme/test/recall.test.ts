import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import {
  buildRecallMessage,
  codePointCount,
  renderRecall,
  toUserPromptText,
} from '../src/recall.js'
import type { ReMeHit } from '../src/reme/client.js'

const LIMITS = { maxHits: 2, maxItemChars: 10, maxTotalChars: 300 }

function hit(overrides: Partial<ReMeHit> = {}): ReMeHit {
  return {
    text: 'short',
    path: 'digest/wiki/a.md',
    startLine: 1,
    endLine: 2,
    score: 0.5,
    ...overrides,
  }
}

function userMessage(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function recallMessage(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'reme-memory', form: 'recall', summary: 'earlier recall' },
  })
}

describe('codePointCount', () => {
  it('counts one per emoji, not per UTF-16 unit', () => {
    expect(codePointCount('😀😀😀😀')).toBe(4)
    expect(codePointCount('abcd')).toBe(4)
  })
})

describe('toUserPromptText', () => {
  it('joins the text blocks of real user messages only', () => {
    expect(
      toUserPromptText([
        userMessage('第一条'),
        recallMessage('earlier recall'),
        userMessage('第二条'),
      ]),
    ).toBe('第一条\n第二条')
  })

  it('returns an empty string when only synthetic messages were claimed', () => {
    expect(toUserPromptText([recallMessage('earlier recall')])).toBe('')
  })
})

describe('renderRecall', () => {
  it('keeps provenance and drops duplicate spans', () => {
    const block = renderRecall([hit(), hit()], LIMITS)
    expect(block?.hits).toBe(1)
    expect(block?.text).toContain('- digest/wiki/a.md:1-2')
    expect(block?.text).toContain('short')
  })

  it('stops at the hit budget', () => {
    const block = renderRecall(
      [hit({ path: 'a.md' }), hit({ path: 'b.md' }), hit({ path: 'c.md' })],
      LIMITS,
    )
    expect(block?.hits).toBe(2)
    expect(block?.text).not.toContain('c.md')
  })

  it('clips a long hit to the per-item budget by code points', () => {
    const block = renderRecall([hit({ text: 'x'.repeat(50) })], LIMITS)
    expect(block?.text).toContain(`${'x'.repeat(9)}…`)
  })

  it('never splits an emoji across the truncation boundary', () => {
    const block = renderRecall([hit({ text: '😀'.repeat(40) })], LIMITS)
    const last = block?.text.split('\n').at(-1) ?? ''
    expect(last).toBe(`${'😀'.repeat(9)}…`)
    expect(codePointCount(last)).toBe(10)
  })

  it('skips an oversized hit and keeps a later one that fits', () => {
    const block = renderRecall(
      [hit({ path: 'big.md', text: 'y'.repeat(200) }), hit({ path: 'small.md', text: 'fits' })],
      { maxHits: 2, maxItemChars: 200, maxTotalChars: 120 },
    )
    expect(block?.text).toContain('small.md')
    expect(block?.text).not.toContain('big.md')
  })

  it('drops blank bodies instead of injecting a bare provenance line', () => {
    expect(renderRecall([hit({ text: '   ' })], LIMITS)).toBeUndefined()
  })

  it('returns undefined for no hits', () => {
    expect(renderRecall([], LIMITS)).toBeUndefined()
  })
})

describe('buildRecallMessage', () => {
  it('marks the injection with a non-user source', () => {
    const message = buildRecallMessage({ text: 'block', hits: 2 })
    expect(message.role).toBe('user')
    expect(message.content).toEqual([{ type: 'text', text: 'block' }])
    expect(message.source.kind).toBe('reme-memory')
    expect(message.source).toMatchObject({ form: 'recall' })
  })
})
