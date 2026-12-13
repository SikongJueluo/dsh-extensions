import { describe, expect, it } from 'vitest'
import { buildIngestPayload, isRootAgent, TurnBuffer, type TurnEvent } from '../src/ingest.js'
import { Config, resolveIngest } from '../src/index.js'

const LIMITS = { maxItemChars: 8000, maxTotalChars: 32_000 }

function start(turn: number): TurnEvent {
  return { type: 'turn/start', data: { turn } }
}

function end(turn: number): TurnEvent {
  return { type: 'turn/end', data: { turn } }
}

function userEvent(text: string, kind = 'user'): TurnEvent {
  return {
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind } },
  }
}

function assistantEvent(turn: number, text: string): TurnEvent {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private thinking' },
          { type: 'text', text },
          { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
        ],
        source: { kind: 'model' },
      },
    },
  }
}

function observe(events: readonly TurnEvent[]): TurnBuffer {
  const buffer = new TurnBuffer()
  for (const event of events) buffer.observe(event)
  return buffer
}

function build(
  messages: readonly { role: 'user' | 'assistant'; text: string }[],
  turn: number,
  limits = LIMITS,
) {
  return buildIngestPayload({ messages, turn, sessionId: 'sess-1', cwd: '/work', limits })
}

describe('TurnBuffer', () => {
  it('keeps real user text and assistant text only', () => {
    const buffer = observe([
      start(1),
      userEvent('我们上次定的工作区放哪里？'),
      userEvent('earlier recall block', 'reme-memory'),
      assistantEvent(1, '放在 ~/.reme。'),
      end(1),
    ])
    expect(buffer.take(1)).toEqual([
      { role: 'user', text: '我们上次定的工作区放哪里？' },
      { role: 'assistant', text: '放在 ~/.reme。' },
    ])
  })

  it('drops assistant messages that belong to another turn', () => {
    const buffer = observe([start(1), userEvent('第一轮问题'), assistantEvent(2, '第二轮回答')])
    expect(buffer.take(1)).toEqual([{ role: 'user', text: '第一轮问题' }])
  })

  it('starts a fresh buffer for the next turn', () => {
    const buffer = observe([
      start(1),
      userEvent('第一轮问题'),
      assistantEvent(1, '第一轮回答'),
      end(1),
      start(2),
      userEvent('第二轮问题'),
    ])
    expect(buffer.take(2)).toEqual([{ role: 'user', text: '第二轮问题' }])
  })

  it('ignores events before any turn opened', () => {
    const buffer = observe([userEvent('游离消息'), assistantEvent(1, '游离回答')])
    expect(buffer.take(1)).toEqual([])
  })

  it('returns nothing for a turn that was never opened', () => {
    const buffer = observe([start(1), userEvent('问题')])
    expect(buffer.take(9)).toEqual([])
  })

  it('forgets the finished turn after one take', () => {
    const buffer = observe([start(1), userEvent('问题'), end(1)])
    expect(buffer.take(1)).toEqual([{ role: 'user', text: '问题' }])
    expect(buffer.take(1)).toEqual([])
  })
})

describe('buildIngestPayload', () => {
  it('assembles the v1 payload', () => {
    const payload = build(
      [
        { role: 'user', text: '我们上次定的工作区放哪里？' },
        { role: 'assistant', text: '放在 ~/.reme。' },
      ],
      1,
    )
    expect(payload).toEqual({
      v: 1,
      session_id: 'sess-1',
      turn: 1,
      cwd: '/work',
      messages: [
        { role: 'user', text: '我们上次定的工作区放哪里？' },
        { role: 'assistant', text: '放在 ~/.reme。' },
      ],
    })
  })

  it('refuses a turn without a real user line', () => {
    expect(build([{ role: 'assistant', text: '只有回答' }], 1)).toBeUndefined()
    expect(build([], 1)).toBeUndefined()
  })

  it('clips one message by code points', () => {
    const payload = build([{ role: 'user', text: '😀'.repeat(40) }], 1, {
      maxItemChars: 10,
      maxTotalChars: 32_000,
    })
    expect(payload?.messages[0]?.text).toBe(`${'😀'.repeat(9)}…`)
  })

  it('drops messages that would overflow the payload budget', () => {
    const payload = build(
      [
        { role: 'user', text: 'a'.repeat(50) },
        { role: 'assistant', text: 'b'.repeat(50) },
      ],
      1,
      { maxItemChars: 100, maxTotalChars: 60 },
    )
    expect(payload?.messages).toEqual([{ role: 'user', text: 'a'.repeat(50) }])
  })

  it('omits cwd when the session has none', () => {
    const payload = buildIngestPayload({
      messages: [{ role: 'user', text: '问题' }],
      turn: 1,
      sessionId: 'sess-2',
      limits: LIMITS,
    })
    expect(payload === undefined ? undefined : Object.hasOwn(payload, 'cwd')).toBe(false)
  })
})

describe('resolveIngest', () => {
  it('enables delivery when the row omits the section', () => {
    expect(resolveIngest(undefined)).toMatchObject({
      enabled: true,
      path: '/ingest_turn',
      timeoutMs: 1000,
    })
  })

  it('fills the missing fields of a partial row', () => {
    expect(resolveIngest({ path: '/custom' })).toEqual({
      enabled: true,
      path: '/custom',
      timeoutMs: 1000,
      rootOnly: true,
      maxItemChars: 8000,
      maxTotalChars: 32_000,
    })
  })

  it('keeps explicit overrides', () => {
    expect(resolveIngest({ enabled: false, maxTotalChars: 4096 })).toMatchObject({
      enabled: false,
      maxTotalChars: 4096,
      path: '/ingest_turn',
    })
  })
})

describe('Config', () => {
  it('validates the ingest segment', () => {
    expect(() => Config({ ingest: { timeoutMs: -1 } })).toThrow()
    expect(() => Config({ ingest: { path: '/ingest_turn', timeoutMs: 500 } })).not.toThrow()
  })
})

describe('isRootAgent', () => {
  it('accepts a lineage root', () => {
    expect(isRootAgent({ rootOf: () => ({ id: 'root' }) }, { id: 'root' })).toBe(true)
  })

  it('rejects a delegated agent', () => {
    expect(isRootAgent({ rootOf: () => ({ id: 'root' }) }, { id: 'child' })).toBe(false)
  })

  it('falls back to acceptance when no registry is available', () => {
    expect(isRootAgent(undefined, { id: 'root' })).toBe(true)
    expect(isRootAgent({}, { id: 'root' })).toBe(true)
  })
})
