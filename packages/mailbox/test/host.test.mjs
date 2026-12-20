import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { apply } from '../lib/index.js'

async function fixture(t, logs, initial, failed = new Set()) {
  let state = initial ?? { since: 0, items: [] }
  let handler
  const listeners = new Map()
  const disposed = []
  const removed = new Set()
  const pending = new Map()
  let failures = 0
  const ctx = {
    connection: { requestRejection: (req) => req.rejection },
    storageDomain: {
      open: () => ({
        global: {
          get: () => state,
          async set(value) {
            if (failures > 0) {
              failures--
              throw new Error('storage offline')
            }
            state = structuredClone(value)
          },
        },
        async close() {},
      }),
    },
    sessions: { list: () => [], get: () => undefined },
    sessionQuery: {
      async listSessions() {
        return [...logs.keys()].map((id) => ({ header: { id, cwd: '/test' } }))
      },
      async observeSession(id) {
        if (failed.has(id)) throw new Error('temporary read error')
        const events = logs.get(id)
        if (!events) throw new SessionQueryError('unknown', 'SESSION_QUERY_SESSION_NOT_FOUND')
        return {
          header: { id, cwd: '/test' },
          events,
          inheritedEventCount: 0,
          cursor: events.length - 1,
          projections: {
            values: { title: `Session ${id}`, userQuestions: { active: pending.get(id) ?? [] } },
          },
          [Symbol.dispose]() {},
        }
      },
    },
    sessionPersistence: {
      async stat(id) {
        return removed.has(id) ? undefined : { revision: 'current' }
      },
    },
    sessionProjections: { snapshot: () => ({ values: {} }) },
    webServer: {
      register(route) {
        handler = route.handler
        return () => {}
      },
    },
    get: (name) => ctx[name],
    inject: (_, callback) => callback(ctx),
    effect: (fn) => disposed.push(fn()),
    on: (name, fn) => listeners.set(name, fn),
    logger: { warn() {} },
  }
  await apply(ctx)
  async function close() {
    for (const dispose of disposed.splice(0).toReversed()) await dispose()
  }
  t.after(close)
  async function request(payload, rejection) {
    const req = {
      method: payload === undefined ? 'GET' : 'POST',
      url: payload === undefined ? '/dsh-mailbox/inbox' : '/dsh-mailbox/dismiss',
      headers: { 'content-type': 'application/json' },
      rejection,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(payload))
      },
    }
    const res = {
      writeHead(status) {
        this.status = status
      },
      end(body) {
        if (body) this.body = JSON.parse(body)
      },
    }
    await handler(req, res)
    return res
  }
  return {
    close,
    failed,
    removed,
    pending,
    request,
    ctx,
    snapshot: () => structuredClone(state),
    failNextWrite() {
      failures++
    },
    async list() {
      const response = await request()
      assert.equal(response.status, 200)
      return response.body.cards
    },
    ask: listeners.get('user-questions/request'),
    emit(id, type, data, origin) {
      const events = logs.get(id)
      const seq = events.length
      const event = { seq, time: seq + 100, type, data }
      events.push(event)
      listeners.get('session/event')({ header: { id, cwd: '/test', origin } }, event)
    },
  }
}

function finish(host, id, turn, text, kind = 'completed', origin) {
  host.emit(id, 'turn/start', { turn }, origin)
  host.emit(
    id,
    'assistant/message',
    {
      turn,
      message: {
        content: [
          { type: 'reasoning', text: 'secret' },
          { type: 'text', text },
        ],
      },
    },
    origin,
  )
  host.emit(id, 'turn/end', { turn, reason: { kind } }, origin)
}

test('each successful turn uses its own final text; no progress, failed turns or delegated output', async (t) => {
  const logs = new Map([
    ['a', []],
    ['child', []],
  ])
  const host = await fixture(t, logs)
  finish(host, 'a', 1, 'one')
  finish(host, 'a', 2, 'two')
  finish(host, 'a', 3, 'error output', 'error')
  finish(host, 'child', 1, 'delegated', 'completed', 'subagent')
  host.emit('a', 'assistant/message', {
    turn: 4,
    message: { content: [{ type: 'text', text: 'progress' }] },
  })
  host.emit('a', 'tool/result', { message: { toolCallId: 'work' } })
  host.emit('a', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  const cards = await host.list()
  assert.deepEqual(
    cards.map((card) => card.preview),
    ['two', 'one'],
  )
  assert.deepEqual(
    cards.map((card) => card.endSeq),
    [5, 2],
  )
  assert.equal(cards[0].title, 'Session a')
  assert.ok(!JSON.stringify(host.snapshot()).includes('one'))
  const dismissal = host.request({ ids: [cards[1].id] })
  finish(host, 'a', 5, 'three')
  assert.equal((await dismissal).status, 200)
  assert.deepEqual(
    (await host.list()).map((card) => card.preview),
    ['three', 'two'],
  )
})

test('one dismissal survives restart; continued questions remain answerable after timeout until reply', async (t) => {
  const logs = new Map([['b', []]])
  const host = await fixture(t, logs)
  for (const callId of ['a', 'b']) {
    host.emit('b', 'tool/call', {
      name: 'ask_user_question',
      callId,
      arguments: JSON.stringify({ questions: [{ question: callId }] }),
    })
  }
  const cards = await host.list()
  assert.equal(cards.length, 2)
  await host.request({ ids: [cards[1].id] })
  const resumed = await fixture(t, logs, host.snapshot())
  assert.deepEqual(await resumed.list(), [cards[0]])
  resumed.pending.set('b', [{ callId: 'b', state: 'continued' }])
  resumed.emit('b', 'tool/result', { message: { toolCallId: 'b' } })
  resumed.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(await resumed.list(), [cards[0]])
  resumed.pending.clear()
  resumed.emit('b', 'user/message', { source: { kind: 'user-question-reply', callId: 'b' } })
  assert.deepEqual(await resumed.list(), [])
})

test('only confirmed absence removes cards; failure, missing service and empty query retain them', async (t) => {
  const logs = new Map([['a', []]])
  const host = await fixture(t, logs)
  finish(host, 'a', 1, 'ready')
  const [card] = await host.list()
  host.failed.add('a')
  assert.deepEqual(await host.list(), [{ ...card, title: card.sessionId, preview: null }])
  host.failed.clear()
  assert.deepEqual(await host.list(), [card])
  logs.delete('a')
  assert.deepEqual(await host.list(), [{ ...card, title: card.sessionId, preview: null }])
  const backend = host.ctx.sessionPersistence
  host.ctx.sessionPersistence = undefined
  assert.deepEqual(await host.list(), [{ ...card, title: card.sessionId, preview: null }])
  host.ctx.sessionPersistence = backend
  host.removed.add('a')
  assert.deepEqual(await host.list(), [])
})

test('invalid or unauthorized dismissals and failed durable writes keep the original card', async (t) => {
  const host = await fixture(t, new Map([['a', []]]))
  finish(host, 'a', 1, 'keep me')
  const [card] = await host.list()
  assert.equal((await host.request({ ids: [card.id] }, 403)).status, 403)
  assert.equal((await host.request({ ids: [card.id, null] })).status, 400)
  host.failNextWrite()
  assert.equal((await host.request({ ids: [card.id] })).status, 503)
  assert.deepEqual(await host.list(), [card])
  assert.equal((await host.request({ ids: [card.id] })).status, 200)
  assert.deepEqual(await host.list(), [])
})

test('direct approval remains under the original answerer after the reminder closes', async (t) => {
  const host = await fixture(t, new Map())
  const reply = Promise.withResolvers()
  const answer = host.ask(
    {
      agent: { session: { id: 'a', header: { id: 'a', cwd: '/test' } } },
      questions: [{ intent: { kind: 'approval' }, question: 'Approve?' }],
    },
    () => reply.promise,
  )
  const [card] = await host.list()
  assert.equal(card.kind, 'approval')
  await host.request({ ids: [card.id] })
  assert.deepEqual(await host.list(), [])
  reply.resolve('rejected')
  assert.equal(await answer, 'rejected')
})

test('unavailable final text survives host restart and an empty cut cannot remove a pending request', async (t) => {
  const logs = new Map([
    ['a', []],
    ['b', []],
  ])
  const host = await fixture(t, logs)
  host.failed.add('a')
  finish(host, 'a', 1, 'recover after restart')
  const [offline] = await host.list()
  assert.equal(offline.preview, null)
  const resumed = await fixture(t, logs, host.snapshot())
  const [restored] = await resumed.list()
  assert.equal(restored.id, offline.id)
  assert.equal(restored.preview, 'recover after restart')
  resumed.emit('b', 'approval/asked', { id: 'keep', toolName: 'edit' })
  const before = await resumed.list()
  const original = logs.get('b')
  logs.set('b', [])
  const pending = await fixture(t, logs, resumed.snapshot())
  assert.equal((await pending.list()).find((card) => card.sessionId === 'b').preview, null)
  logs.set('b', original)
  assert.deepEqual(await pending.list(), before)
})

test('startup retries an unreadable saved question even after a restart without a live session', async (t) => {
  const logs = new Map([
    [
      'saved',
      [
        {
          seq: 0,
          type: 'tool/call',
          time: 10,
          data: {
            callId: 'old',
            name: 'ask_user_question',
            arguments: JSON.stringify({ questions: [{ question: 'resume?' }] }),
          },
        },
      ],
    ],
  ])
  const host = await fixture(t, logs, undefined, new Set(['saved']))
  assert.deepEqual(await host.list(), [])
  await host.close()
  const restarted = await fixture(t, logs, host.snapshot())
  const [card] = await restarted.list()
  assert.equal(card.preview, 'resume?')
  await restarted.request({ ids: [card.id] })
  await restarted.close()
  const again = await fixture(t, logs, restarted.snapshot())
  assert.deepEqual(await again.list(), [])
})

for (const restart of [false, true]) {
  test(`failed receipt write recovers once on ${restart ? 'restart' : 'refresh'} without restoring an acknowledged result`, async (t) => {
    const logs = new Map([['work', []]])
    const host = await fixture(t, logs)
    finish(host, 'work', 1, 'already read')
    const [first] = await host.list()
    await host.request({ ids: [first.id] })
    host.failNextWrite()
    finish(host, 'work', 2, 'not yet read')
    if (restart) await host.close()
    const recovered = restart ? await fixture(t, logs, host.snapshot()) : host
    const cards = await recovered.list()
    assert.deepEqual(
      cards.map((card) => card.preview),
      ['not yet read'],
    )
    assert.deepEqual(await recovered.list(), cards)
    await recovered.request({ ids: [cards[0].id] })
    await recovered.close()
    const after = await fixture(t, logs, recovered.snapshot())
    assert.deepEqual(await after.list(), [])
    assert.ok(!JSON.stringify(after.snapshot()).includes('not yet read'))
  })
}
