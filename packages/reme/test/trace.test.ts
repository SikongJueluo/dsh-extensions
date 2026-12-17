import { describe, expect, it } from 'vitest'
import {
  buildTracePayload,
  redactText,
  TraceBuffer,
  type TraceEventCall,
  type TraceSessionEvent,
} from '../src/trace.js'
import { apply, resolveTrace, TRACE_DEFAULTS, type Config } from '../src/index.js'

const LIMITS = { maxCalls: 20, maxItemChars: 4000, maxTotalChars: 20_000 }

function start(turn: number): TraceSessionEvent {
  return { type: 'turn/start', data: { turn } }
}

function call(
  turn: number,
  callId: string,
  name = 'bash',
  args = '{}',
  time = 10,
): TraceSessionEvent {
  return { type: 'tool/call', time, data: { turn, step: 1, callId, name, arguments: args } }
}

function result(
  turn: number,
  callId: string,
  text: string,
  options: { isError?: boolean; error?: unknown; time?: number } = {},
): TraceSessionEvent {
  return {
    type: 'tool/result',
    time: options.time ?? 20,
    data: {
      turn,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError: options.isError,
        content: [{ type: 'text', text }],
        source: { kind: 'tool', callId },
      },
      ...(options.error === undefined ? {} : { error: options.error }),
    },
  }
}

function observe(events: readonly TraceSessionEvent[]): TraceBuffer {
  const buffer = new TraceBuffer()
  for (const event of events) buffer.observe(event)
  return buffer
}

describe('redactText', () => {
  it('removes provider key prefixes and names the rule', () => {
    const redacted = redactText(
      'token sk-live-ABCDEF0123456789 and AKIAIOSFODNN7EXAMPLE and ghp_abcdefgh1234',
    )

    expect(redacted.text).not.toContain('sk-live')
    expect(redacted.text).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(redacted.text).not.toContain('ghp_abcdefgh1234')
    expect(redacted.rules).toEqual(['key-prefix'])
  })

  it('removes bearer tokens, url userinfo, assignments and env lines', () => {
    const bearer = redactText('Authorization: Bearer abcdefghijklmnop')
    const userinfo = redactText('https://user:secret@example.com/path')
    const assignment = redactText('api_key = "hunter2hunter2"')
    const env = redactText('DEEPSEEK_API_KEY=abcdef123456\nPATH=/usr/bin')

    expect(bearer.text).toContain('<redacted:bearer>')
    expect(bearer.text).not.toContain('abcdefghijklmnop')
    expect(userinfo.text).toContain('<redacted:userinfo>@')
    expect(userinfo.text).not.toContain('secret@')
    expect(assignment.text).toContain('<redacted:assignment>')
    expect(assignment.text).not.toContain('hunter2')
    expect(env.text).toContain('<redacted:env>')
    expect(env.text).not.toContain('abcdef123456')
    expect(env.text).toContain('PATH=/usr/bin')
  })

  it('removes a private key block and leaves clean text untouched', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----'
    const redacted = redactText(`prefix ${key} suffix`)
    const clean = redactText('echo trace-probe-marker')

    expect(redacted.text).toBe('prefix <redacted:private-key> suffix')
    expect(redacted.rules).toEqual(['private-key'])
    expect(clean.text).toBe('echo trace-probe-marker')
    expect(clean.rules).toEqual([])
  })

  it('does not redact an ordinary word that merely contains key', () => {
    expect(redactText('keyboard shortcuts').rules).toEqual([])
  })
})

describe('TraceBuffer', () => {
  it('pairs one call with its result and keeps the observable facts', () => {
    const buffer = observe([
      start(3),
      call(3, 'call-1', 'bash', '{"command":"pytest"}'),
      result(3, 'call-1', 'exit 0'),
    ])

    const calls = buffer.take(3)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      callId: 'call-1',
      name: 'bash',
      turn: 3,
      step: 1,
      status: 'ok',
      arguments: '{"command":"pytest"}',
      result: 'exit 0',
      startedAt: 10,
      endedAt: 20,
    })
  })

  it('keeps parallel calls distinct and orders them by their start', () => {
    const buffer = observe([
      start(3),
      call(3, 'call-b', 'grep', '{}', 12),
      call(3, 'call-a', 'bash', '{}', 11),
      result(3, 'call-a', 'a done', { time: 30 }),
      result(3, 'call-b', 'b done', { time: 31 }),
    ])

    expect(buffer.take(3).map((entry) => entry.callId)).toEqual(['call-a', 'call-b'])
  })

  it('records a failure instead of dropping it', () => {
    const buffer = observe([
      start(3),
      call(3, 'call-1', 'bash'),
      result(3, 'call-1', 'boom', { isError: true, error: { name: 'BashError', code: 'exit-1' } }),
    ])

    const [entry] = buffer.take(3)

    expect(entry?.status).toBe('error')
    expect(entry?.error).toEqual({ name: 'BashError', code: 'exit-1' })
  })

  it('marks a call without a visible result as unknown', () => {
    const buffer = observe([start(3), call(3, 'call-1', 'bash')])

    expect(buffer.take(3)[0]?.status).toBe('unknown')
  })

  it('ignores events of another turn and results without a call', () => {
    const buffer = observe([
      start(3),
      call(3, 'call-1'),
      call(4, 'call-2'),
      result(4, 'call-2', 'other'),
      result(3, 'missing', 'stray'),
    ])

    expect(buffer.take(3).map((entry) => entry.callId)).toEqual(['call-1'])

    buffer.observe(start(4))
    buffer.observe(call(4, 'call-3'))

    expect(buffer.take(4).map((entry) => entry.callId)).toEqual(['call-3'])
  })

  it('takes nothing for a turn that was never opened', () => {
    const buffer = observe([start(3), call(3, 'call-1')])

    expect(buffer.take(5)).toEqual([])
  })
})

function traceCall(overrides: Partial<TraceEventCall> = {}): TraceEventCall {
  return {
    callId: 'call-1',
    name: 'bash',
    turn: 3,
    step: 1,
    status: 'ok',
    arguments: '{"command":"echo trace-probe-marker"}',
    result: 'trace-probe-marker',
    startedAt: 10,
    endedAt: 20,
    ...overrides,
  }
}

describe('buildTracePayload', () => {
  it('maps the internal call to the v1 wire shape', () => {
    const payload = buildTracePayload({
      calls: [traceCall({ seq: 4, startedAt: 10, endedAt: 20 })],
      turn: 3,
      sessionId: 'session-1',
      cwd: '/work/formem',
      limits: LIMITS,
    })

    expect(payload).toEqual({
      v: 1,
      session_id: 'session-1',
      turn: 3,
      cwd: '/work/formem',
      calls: [
        {
          call_id: 'call-1',
          name: 'bash',
          turn: 3,
          step: 1,
          seq: 4,
          started_at: 10,
          ended_at: 20,
          status: 'ok',
          arguments: '{"command":"echo trace-probe-marker"}',
          result: 'trace-probe-marker',
          error: null,
          redactions: [],
          truncated: false,
        },
      ],
      gaps: [],
      redactions: [],
    })
  })

  it('omits cwd when the session has none and returns undefined without calls', () => {
    const payload = buildTracePayload({
      calls: [traceCall()],
      turn: 3,
      sessionId: 's',
      limits: LIMITS,
    })

    expect(payload?.cwd).toBeUndefined()
    expect(
      buildTracePayload({ calls: [], turn: 3, sessionId: 's', limits: LIMITS }),
    ).toBeUndefined()
  })

  it('redacts arguments and results and deduplicates the rule names', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          arguments: '{"command":"echo sk-live-ABCDEF0123456789"}',
          result: 'sk-live-ABCDEF0123456789',
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: LIMITS,
    })

    expect(JSON.stringify(payload)).not.toContain('sk-live-ABCDEF0123456789')
    expect(payload?.calls[0]?.redactions).toEqual(['key-prefix'])
    expect(payload?.redactions).toEqual(['key-prefix'])
  })

  it('marks gaps for calls whose result never arrived', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({ callId: 'call-ok' }),
        traceCall({ callId: 'call-pending', status: 'unknown', result: '', endedAt: undefined }),
      ],
      turn: 3,
      sessionId: 's',
      limits: LIMITS,
    })

    expect(payload?.gaps).toEqual(['call-pending'])
  })

  it('drops calls beyond maxCalls and records them as gaps', () => {
    const calls = Array.from({ length: 4 }, (_value, index) =>
      traceCall({ callId: `call-${String(index)}` }),
    )

    const payload = buildTracePayload({
      calls,
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxCalls: 2 },
    })

    expect(payload?.calls.map((entry) => entry.call_id)).toEqual(['call-0', 'call-1'])
    expect(payload?.gaps).toEqual(['call-2', 'call-3'])
  })

  it('clips a long field and marks it truncated', () => {
    const payload = buildTracePayload({
      calls: [traceCall({ result: 'x'.repeat(40) })],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 10 },
    })

    expect(payload?.calls[0]?.truncated).toBe(true)
    expect(payload?.calls[0]?.result.endsWith('…')).toBe(true)
    expect(JSON.stringify(payload?.calls[0]?.result ?? '').length).toBeLessThanOrEqual(10)
  })

  it('clips a call to the remaining total budget instead of dropping it', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({ callId: 'call-a', arguments: '', result: 'a'.repeat(50) }),
        traceCall({ callId: 'call-b', arguments: '', result: 'b'.repeat(50) }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 100, maxTotalChars: 60 },
    })

    expect(payload?.calls.map((entry) => entry.call_id)).toEqual(['call-a', 'call-b'])
    expect(payload?.calls[1]?.truncated).toBe(true)
    expect(payload?.gaps).toEqual([])
  })
})

describe('trace configuration', () => {
  it('is off by default and keeps existing behaviour when only a field is overridden', () => {
    expect(resolveTrace(undefined)).toEqual(TRACE_DEFAULTS)
    expect(TRACE_DEFAULTS.enabled).toBe(false)

    const resolved = resolveTrace({ enabled: true })

    expect(resolved.enabled).toBe(true)
    expect(resolved.path).toBe('/ingest_trace')
    expect(resolved.maxCalls).toBe(TRACE_DEFAULTS.maxCalls)
  })
})

describe('the real session event shape', () => {
  it('orders calls by the durable seq even when two calls share a millisecond', () => {
    const buffer = observe([
      { type: 'turn/start', seq: 24, data: { turn: 1 } },
      {
        type: 'tool/call',
        seq: 25,
        time: 2000,
        data: { turn: 1, step: 1, callId: 'call-b', name: 'bash', arguments: '' },
      },
      {
        type: 'tool/call',
        seq: 27,
        time: 2001,
        data: { turn: 1, step: 1, callId: 'call-c', name: 'bash', arguments: '' },
      },
      {
        type: 'tool/call',
        seq: 26,
        time: 2001,
        data: { turn: 1, step: 1, callId: 'call-a', name: 'bash', arguments: '' },
      },
    ])

    const calls = buffer.take(1)

    expect(calls.map((entry) => entry.callId)).toEqual(['call-b', 'call-a', 'call-c'])
    expect(calls.map((entry) => entry.seq)).toEqual([25, 26, 27])
  })

  it('treats a result event without text as unobserved', () => {
    const buffer = observe([
      { type: 'turn/start', data: { turn: 1 } },
      {
        type: 'tool/call',
        time: 10,
        seq: 2,
        data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '' },
      },
      {
        type: 'tool/result',
        time: 20,
        seq: 3,
        data: {
          turn: 1,
          step: 1,
          message: {
            toolCallId: 'call-1',
            content: [],
            source: { kind: 'tool', callId: 'call-1' },
          },
        },
      },
    ])

    const [entry] = buffer.take(1)

    expect(entry?.status).toBe('unknown')
    expect(entry?.endedAt).toBe(20)
  })
})

describe('outbound protection beyond the two main fields', () => {
  it('redacts error reasons and nested meta strings', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          status: 'error',
          error: { name: 'BashError', code: 'EXIT_1', reason: 'failed with token=hunter2hunter2' },
          meta: { diff: 'api_key: hunter2hunter2', path: '/work/formem' },
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: LIMITS,
    })

    const serialized = JSON.stringify(payload)

    expect(serialized).not.toContain('hunter2')
    expect(payload?.calls[0]?.error?.reason).toContain('<redacted:assignment>')
    expect(payload?.calls[0]?.meta).toEqual({
      diff: 'api_key: <redacted:assignment>',
      path: '/work/formem',
    })
    expect(payload?.calls[0]?.redactions).toContain('assignment')
  })

  it('drops an oversized meta instead of shipping it unbounded', () => {
    const payload = buildTracePayload({
      calls: [traceCall({ meta: { blob: 'x'.repeat(400) } })],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 50 },
    })

    expect(payload?.calls[0]?.meta).toBeUndefined()
    expect(payload?.calls[0]?.truncated).toBe(true)
  })

  it('redacts env lines written with export or indentation', () => {
    const exported = redactText('export DB_PASSWORD=hunter2hunter2')
    const indented = redactText('  DB_PASSWORD=hunter2hunter2')

    expect(exported.text).toBe('export DB_PASSWORD=<redacted:env>')
    expect(indented.text).toBe('  DB_PASSWORD=<redacted:env>')
    expect(exported.rules).toEqual(['env'])
    expect(indented.rules).toEqual(['env'])
  })
})

interface FakeHandlers {
  readonly emit: (name: string, ...args: unknown[]) => void
  readonly dispatches: readonly { path: string; body: unknown }[]
}

function applyTrace(options: {
  recall?: boolean
  trace?: boolean
  dispatch?: (path: string) => Promise<unknown> | never
  rootOf?: (agent: unknown) => unknown
}): FakeHandlers {
  const handlers = new Map<string, ((...args: never[]) => unknown)[]>()
  const dispatches: { path: string; body: unknown }[] = []
  const client = {
    dispatch: async (path: string, body: unknown) => {
      dispatches.push({ path, body })
      return options.dispatch?.(path) ?? { ok: true, value: undefined }
    },
    searchScoped: async () => ({ ok: false, error: 'recall disabled for the test' }),
  }
  const ctx = {
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    on: (name: string, handler: (...args: never[]) => unknown) => {
      const registered = handlers.get(name) ?? []
      registered.push(handler)
      handlers.set(name, registered)
    },
    get: () => (options.rootOf === undefined ? undefined : { rootOf: options.rootOf }),
    inject: () => undefined,
  }
  const config: Config = {
    endpoint: 'http://127.0.0.1:1',
    enabled: options.recall !== false,
    limit: 5,
    minScore: 0,
    timeoutMs: 50,
    maxHits: 8,
    maxItemChars: 100,
    maxTotalChars: 1000,
    minPromptChars: 1,
    trace: { enabled: options.trace !== false, path: '/ingest_trace' },
  }
  apply(ctx as never, config, { client: client as never })
  return {
    emit: (name, ...args) => {
      for (const handler of handlers.get(name) ?? []) handler(...(args as never[]))
    },
    dispatches,
  }
}

function session(): { id: string; header: { cwd: string } } {
  return { id: 'session-1', header: { cwd: '/work/project' } }
}

function emitTurn(handlers: FakeHandlers, turn = 1): void {
  const owner = session()
  handlers.emit('session/event', owner, { type: 'turn/start', seq: 1, data: { turn } })
  handlers.emit('session/event', owner, {
    type: 'user/message',
    seq: 2,
    data: {
      role: 'user',
      content: [{ type: 'text', text: '请跑一下构建' }],
      source: { kind: 'user' },
    },
  })
  handlers.emit('session/event', owner, {
    type: 'tool/call',
    seq: 2,
    time: 10,
    data: { turn, step: 1, callId: 'call-1', name: 'bash', arguments: 'echo hi' },
  })
  handlers.emit('session/event', owner, {
    type: 'tool/result',
    seq: 3,
    time: 20,
    data: {
      turn,
      step: 1,
      message: {
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'tool', callId: 'call-1' },
      },
    },
  })
  handlers.emit('agent/turn-stopping', { agent: { id: 'root', session: owner }, turn })
}

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('delivery paths are independent', () => {
  it('delivers traces even when recall is disabled', async () => {
    const handlers = applyTrace({ recall: false, trace: true })

    emitTurn(handlers)
    await flush()

    expect(handlers.dispatches.map((entry) => entry.path)).toEqual(['/ingest_trace'])
  })

  it('sends both paths when both features are on', async () => {
    const handlers = applyTrace({ recall: true, trace: true })

    emitTurn(handlers)
    await flush()

    expect(new Set(handlers.dispatches.map((entry) => entry.path))).toEqual(
      new Set(['/ingest_turn', '/ingest_trace']),
    )
  })

  it('still delivers the dialogue when the trace delivery throws', async () => {
    const handlers = applyTrace({
      trace: true,
      dispatch: (path: string) => {
        if (path === '/ingest_trace') throw new Error('trace endpoint down')
        return Promise.resolve({ ok: true, value: undefined })
      },
    })

    emitTurn(handlers)
    await flush()

    expect(handlers.dispatches.map((entry) => entry.path)).toContain('/ingest_turn')
  })

  it('still delivers the trace when the dialogue delivery throws', async () => {
    const handlers = applyTrace({
      trace: true,
      dispatch: (path: string) => {
        if (path === '/ingest_turn') throw new Error('dialogue endpoint down')
        return Promise.resolve({ ok: true, value: undefined })
      },
    })

    emitTurn(handlers)
    await flush()

    expect(handlers.dispatches.map((entry) => entry.path)).toContain('/ingest_trace')
  })

  it('skips both paths for a subagent session', async () => {
    const handlers = applyTrace({ rootOf: () => ({ id: 'root' }) })
    const owner = session()
    handlers.emit('session/event', owner, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    handlers.emit('agent/turn-stopping', { agent: { id: 'child', session: owner }, turn: 1 })
    await flush()

    expect(handlers.dispatches).toEqual([])
  })
})

describe('privacy and budget edges from the contract review', () => {
  it('redacts sensitive meta keys even when the value has no credential shape', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({ meta: { api_key: 'hunter2', nested: { password: 'secret' }, safe: 'kept' } }),
      ],
      turn: 3,
      sessionId: 's',
      limits: LIMITS,
    })

    expect(payload?.calls[0]?.meta).toEqual({
      api_key: '<redacted:meta-key>',
      nested: { password: '<redacted:meta-key>' },
      safe: 'kept',
    })
    expect(payload?.calls[0]?.redactions).toContain('meta-key')
  })

  it('bounds the error object by the field budget and marks the call truncated', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          status: 'error',
          arguments: '',
          result: '',
          error: { name: 'E'.repeat(100), code: 'E', reason: 'x'.repeat(100) },
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 20, maxTotalChars: 200 },
    })

    expect(payload?.calls[0]?.error).toBeNull()
    expect(payload?.calls[0]?.truncated).toBe(true)
  })

  it('keeps a matched empty result observed but not successful', () => {
    const buffer = observe([
      { type: 'turn/start', data: { turn: 1 } },
      {
        type: 'tool/call',
        time: 10,
        seq: 2,
        data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '' },
      },
      {
        type: 'tool/result',
        time: 20,
        seq: 3,
        data: {
          turn: 1,
          step: 1,
          message: {
            toolCallId: 'call-1',
            content: [],
            source: { kind: 'tool', callId: 'call-1' },
          },
        },
      },
    ])

    const [entry] = buffer.take(1)

    expect(entry?.status).toBe('unknown')
    expect(entry?.endedAt).toBe(20)
  })
})

it('drops only the error object when the call itself still fits', () => {
  const payload = buildTracePayload({
    calls: [
      traceCall({
        status: 'error',
        arguments: '',
        result: 'ok',
        error: { name: 'BashError', code: 'EXIT_1', reason: 'r'.repeat(50) },
      }),
    ],
    turn: 3,
    sessionId: 's',
    limits: { ...LIMITS, maxItemChars: 4000, maxTotalChars: 30 },
  })

  expect(payload).toBeDefined()
  expect(payload?.calls[0]?.error).toBeNull()
  expect(payload?.calls[0]?.truncated).toBe(true)
})

describe('exact budget boundaries', () => {
  it('keeps the redacted error inside the per-field budget', () => {
    for (const limit of [24, 30]) {
      const payload = buildTracePayload({
        calls: [
          traceCall({
            status: 'error',
            arguments: '',
            result: '',
            error: { name: 'N'.repeat(90), code: 'C'.repeat(20), reason: 'r'.repeat(90) },
          }),
        ],
        turn: 3,
        sessionId: 's',
        limits: { ...LIMITS, maxItemChars: limit, maxTotalChars: 500 },
      })
      const error = payload?.calls[0]?.error
      expect(error).not.toBeNull()
      expect(JSON.stringify(error).length).toBeLessThanOrEqual(limit)
      expect(payload?.calls[0]?.truncated).toBe(true)
    }
  })

  it('drops the call when the total budget cannot hold two empty serialized fields', () => {
    const payload = buildTracePayload({
      calls: [traceCall({ arguments: 'A', result: 'B' })],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 100, maxTotalChars: 1 },
    })

    expect(payload).toBeUndefined()
  })

  it('keeps a clipped call when the total budget fits two empty fields', () => {
    const payload = buildTracePayload({
      calls: [traceCall({ arguments: 'A', result: 'B' })],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 100, maxTotalChars: 4 },
    })

    expect(payload?.calls).toHaveLength(1)
    expect(payload?.calls[0]?.truncated).toBe(true)
    expect(payload?.calls[0]?.arguments).toBe('')
    expect(payload?.calls[0]?.result).toBe('')
    expect(JSON.stringify(payload?.calls ?? []).length).toBeGreaterThan(4)
  })
})

describe('serialized JSON budgets', () => {
  it('keeps a quoted or emoji error code within the serialized field budget', () => {
    for (const code of ['"'.repeat(256), '😀'.repeat(256)]) {
      for (const limit of [64, 128]) {
        const payload = buildTracePayload({
          calls: [
            traceCall({
              status: 'error',
              arguments: '',
              result: '',
              error: { name: 'BashError', code, reason: 'failed' },
            }),
          ],
          turn: 3,
          sessionId: 's',
          limits: { ...LIMITS, maxItemChars: limit, maxTotalChars: 1000 },
        })
        const [entry] = payload?.calls ?? []
        const error = entry?.error

        expect(error).not.toBeNull()
        expect(JSON.stringify(error).length).toBeLessThanOrEqual(limit)
        expect(error?.code.endsWith('…')).toBe(true)
        expect(entry?.truncated).toBe(true)
        expect(() => {
          JSON.parse(JSON.stringify(payload))
        }).not.toThrow()
      }
    }
  })

  it('keeps a quoted or emoji error name within the serialized field budget', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          status: 'error',
          arguments: '',
          result: '',
          error: { name: '"'.repeat(256), code: 'E' },
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 64, maxTotalChars: 500 },
    })
    const error = payload?.calls[0]?.error

    expect(error).not.toBeNull()
    expect(JSON.stringify(error).length).toBeLessThanOrEqual(64)
    expect(error?.name.endsWith('…')).toBe(true)
    expect(error?.code).toBe('E')
  })

  it('keeps quoted and emoji text fields within the serialized field budget', () => {
    for (const text of ['"'.repeat(256), '😀'.repeat(256)]) {
      for (const limit of [64, 128]) {
        const payload = buildTracePayload({
          calls: [traceCall({ arguments: text, result: text })],
          turn: 3,
          sessionId: 's',
          limits: { ...LIMITS, maxItemChars: limit, maxTotalChars: 10_000 },
        })
        const [entry] = payload?.calls ?? []

        for (const field of [entry?.arguments ?? '', entry?.result ?? '']) {
          expect(JSON.stringify(field).length).toBeLessThanOrEqual(limit)
          expect(field.endsWith('…')).toBe(true)
        }
        expect(entry?.truncated).toBe(true)
      }
    }
  })

  it('bounds the serialized total budget and records dropped calls as gaps', () => {
    const emoji = '😀'.repeat(50)
    const payload = buildTracePayload({
      calls: [
        traceCall({ callId: 'call-a', arguments: '', result: emoji }),
        traceCall({ callId: 'call-b', arguments: '', result: emoji }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 200, maxTotalChars: 79 },
    })
    const [entry] = payload?.calls ?? []
    const serializedResult = JSON.stringify(entry?.result ?? '').length

    expect(payload?.calls.map((item) => item.call_id)).toEqual(['call-a'])
    expect(serializedResult).toBeLessThanOrEqual(79)
    expect(entry?.result.endsWith('…')).toBe(true)
    expect(entry?.truncated).toBe(true)
    expect(payload?.gaps).toEqual(['call-b'])
  })

  it('clips text before dropping meta or error and keeps the call within the total budget', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          arguments: '',
          result: 'x'.repeat(100),
          status: 'error',
          error: { name: 'E', code: 'C' },
          meta: { path: '/work' },
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 1000, maxTotalChars: 80 },
    })
    const [entry] = payload?.calls ?? []
    const errorSize = JSON.stringify({ name: 'E', code: 'C' }).length
    const metaSize = JSON.stringify({ path: '/work' }).length
    const textBudget = 80 - errorSize - metaSize - 4

    expect(entry?.error).toEqual({ name: 'E', code: 'C' })
    expect(entry?.meta).toEqual({ path: '/work' })
    expect(JSON.stringify(entry?.result ?? '').length).toBeLessThanOrEqual(textBudget + 2)
    expect(entry?.result.endsWith('…')).toBe(true)
    expect(entry?.truncated).toBe(true)
  })

  it('drops meta and error before dropping the call when the total budget runs short', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          arguments: 'A',
          result: 'B',
          status: 'error',
          error: { name: 'E', code: 'C' },
          meta: { blob: 'm'.repeat(40) },
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 1000, maxTotalChars: 10 },
    })
    const [entry] = payload?.calls ?? []

    expect(entry?.error).toBeNull()
    expect(entry?.meta).toBeUndefined()
    expect(entry?.arguments).toBe('A')
    expect(entry?.result).toBe('B')
    expect(entry?.truncated).toBe(true)
  })

  it('counts error and meta toward the total budget before dropping a later call', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          callId: 'call-a',
          arguments: '😀'.repeat(20),
          result: '"'.repeat(20),
          status: 'error',
          error: { name: 'E', code: 'C' },
          meta: { blob: '😀'.repeat(20) },
        }),
        traceCall({ callId: 'call-b', arguments: 'x', result: 'y' }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 200, maxTotalChars: 100 },
    })
    const kept = payload?.calls ?? []
    const spent = kept.reduce((sum, entry) => {
      const errorSize = entry.error === null ? 0 : JSON.stringify(entry.error).length
      const metaSize = entry.meta === undefined ? 0 : JSON.stringify(entry.meta).length
      const textSize = JSON.stringify(entry.arguments).length + JSON.stringify(entry.result).length
      return sum + textSize + errorSize + metaSize
    }, 0)

    expect(kept.map((entry) => entry.call_id)).toEqual(['call-a'])
    expect(spent).toBeLessThanOrEqual(100)
    expect(payload?.gaps).toEqual(['call-b'])
  })

  it('keeps redaction rules and markers when serialized clipping shortens text', () => {
    const secret = 'sk-live-ABCDEF0123456789'
    const payload = buildTracePayload({
      calls: [
        traceCall({
          arguments: `😀 ${secret} ${'"'.repeat(200)}`,
          result: '"'.repeat(200),
        }),
      ],
      turn: 3,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 64, maxTotalChars: 1000 },
    })
    const [entry] = payload?.calls ?? []
    const serialized = JSON.stringify(payload)

    expect(serialized).not.toContain(secret)
    expect(entry?.arguments).toContain('<redacted:key-prefix>')
    expect(entry?.redactions).toEqual(['key-prefix'])
    expect(payload?.redactions).toEqual(['key-prefix'])
    expect(entry?.truncated).toBe(true)
  })
})

describe('serialized budgets after the closing review', () => {
  it('clips plain text whose serialized value would exceed the field budget', () => {
    for (const limit of [64, 128]) {
      const payload = buildTracePayload({
        calls: [traceCall({ arguments: '', result: 'x'.repeat(limit) })],
        turn: 1,
        sessionId: 's',
        limits: { ...LIMITS, maxItemChars: limit, maxTotalChars: 10_000 },
      })
      const field = payload?.calls[0]?.result ?? ''

      expect(JSON.stringify(field).length).toBeLessThanOrEqual(limit)
      expect(field.endsWith('…')).toBe(true)
    }
  })

  it('keeps the sum of serialized field values within the total budget', () => {
    const payload = buildTracePayload({
      calls: [
        traceCall({
          callId: 'call-a',
          arguments: '😀'.repeat(80),
          result: '"'.repeat(80),
          status: 'error',
          error: { name: 'E', code: 'C' },
          meta: { blob: 'm'.repeat(20) },
        }),
      ],
      turn: 1,
      sessionId: 's',
      limits: { ...LIMITS, maxItemChars: 1000, maxTotalChars: 320 },
    })
    const [entry] = payload?.calls ?? []
    const spent =
      JSON.stringify(entry?.arguments ?? '').length +
      JSON.stringify(entry?.result ?? '').length +
      (entry?.error === null ? 0 : JSON.stringify(entry?.error).length) +
      (entry?.meta === undefined ? 0 : JSON.stringify(entry?.meta).length)

    expect(spent).toBeLessThanOrEqual(320)
    expect(entry?.truncated).toBe(true)
    expect(() => {
      JSON.parse(JSON.stringify(payload))
    }).not.toThrow()
  })
})
