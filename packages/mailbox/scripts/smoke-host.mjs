/** @module mailbox/scripts/smoke-host */

import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION, Session } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { apply } from '../lib/index.js'

const secret = 'mailbox-private-text'
const first = `${secret} first.`
const second = `${secret} second.`

function createSession(id) {
  return Session.create(id, [], {
    version: SESSION_FORMAT_VERSION,
    id,
    cwd: '/tmp/mailbox-smoke-workspace',
    createdAt: Date.now(),
    isSeeded: false,
  })
}

/** Use the host domain's real validation and write queue over a disposable JSON backend. */
function storage(file) {
  const backend = {
    kv: {
      async open() {
        const snapshot = JSON.parse(await readFile(file, 'utf8'))
        async function save() {
          const raw = JSON.stringify(snapshot)
          assert.ok(!raw.includes(secret), 'the mailbox persisted message content')
          await writeFile(file, raw)
        }
        return {
          loadAll: async () => structuredClone(snapshot),
          async putRecord(table, key, value) {
            snapshot.tables[table] ??= {}
            snapshot.tables[table][key] = value
            await save()
          },
          async deleteRecord(table, key) {
            delete snapshot.tables[table][key]
            await save()
          },
          async deleteRecords(table, keys) {
            for (const key of keys) delete snapshot.tables[table][key]
            await save()
          },
          async setGlobal(value) {
            snapshot.global = value
            await save()
          },
          async close() {},
        }
      },
    },
  }
  return new DomainFacility(
    { storage: { backend: { get: () => backend } }, emit() {}, logger: console },
    { backend: 'smoke' },
  )
}

async function request(routes, endpoint, payload) {
  const url = `/dsh-mailbox/${endpoint}`
  const method = payload === undefined ? 'GET' : 'POST'
  const route = routes.find((spec) => url.startsWith(spec.path))
  assert.ok(route, `no route for ${url}`)
  const req = {
    method,
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield Buffer.from(JSON.stringify(payload))
    },
  }
  const res = {
    writeHead(status) {
      this.statusCode = status
    },
    setHeader() {},
    end(body) {
      this.body = body
    },
  }
  await route.handler(req, res)
  assert.equal(res.statusCode, 200, `${url}: ${res.body}`)
  return JSON.parse(res.body)
}

async function boot(file, live, saved) {
  const listeners = new Map()
  const events = {
    emit(name, ...args) {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
  const routes = []
  const disposers = []
  const unavailable = new Set()
  const ctx = {
    storageDomain: storage(file),
    sessions: { list: () => [...live.values()], get: (id) => live.get(id) },
    sessionQuery: {
      async listSessions() {
        return [...new Map([...saved, ...live]).values()].map(({ header }) => ({
          header,
          live: live.has(header.id),
          persisted: saved.has(header.id),
        }))
      },
      async observeSession(id) {
        if (unavailable.has(id)) throw new Error('temporary read failure')
        const session = live.get(id) ?? saved.get(id)
        if (!session) throw new SessionQueryError('not found', 'SESSION_QUERY_SESSION_NOT_FOUND')
        return {
          source: live.has(id) ? 'live' : 'prepared',
          header: session.header,
          events: session.snapshotEvents(),
          inheritedEventCount: 0,
          cursor: session.seq - 1,
          projections: ctx.sessionProjections.snapshot(session),
          [Symbol.dispose]() {},
        }
      },
    },
    sessionPersistence: {
      async stat(id) {
        const session = saved.get(id)
        return session && { header: session.header, revision: String(session.seq) }
      },
    },
    sessionProjections: {
      snapshot(session) {
        return {
          values: { title: `Session ${session.id}`, userQuestions: { active: [], settled: [] } },
        }
      },
    },
    connection: { requestRejection: () => undefined },
    webServer: {
      register(spec) {
        routes.push(spec)
        return () => routes.splice(routes.indexOf(spec), 1)
      },
    },
    logger: Object.assign(() => console, { warn: console.warn, error: console.error }),
    get: (key) => ctx[key],
    inject: (keys, callback) => callback(ctx),
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      const handlers = listeners.get(name)
      handlers.add(listener)
      return () => handlers.delete(listener)
    },
  }
  await apply(ctx)
  return {
    events,
    unavailable,
    async inbox() {
      return (await request(routes, 'inbox')).cards
    },
    async dismiss(...ids) {
      assert.deepEqual(await request(routes, 'dismiss', { ids }), { ok: true })
    },
    async close() {
      for (const dispose of disposers.toReversed()) await dispose()
      await ctx.storageDomain.closeAll()
    },
  }
}

function finish(events, session, turn, text, kind = 'completed') {
  const message = {
    role: 'assistant',
    source: { provider: 'test', model: 'test' },
    content: [{ type: 'text', text }],
  }
  const reply = session.append(
    'assistant/message',
    { turn, step: 1, stream: [], message },
    { surfaceOp: 'append' },
  )
  events?.emit('session/event', session, reply)
  const end = session.append('turn/end', { turn, reason: { kind } })
  events?.emit('session/event', session, end)
}

async function run(file) {
  const a = createSession('a')
  const b = createSession('b')
  const c = createSession('c')
  const live = new Map([a, b, c].map((session) => [session.id, session]))
  const saved = new Map(live)
  a.append('turn/start', { turn: 1 })
  a.append('approval/asked', { id: 'one', toolName: 'write', reason: `${secret} approve?` })
  b.append('turn/start', { turn: 1 })
  const questions = [{ id: 'choice', question: `${secret} question?` }]
  b.append('tool/call', {
    callId: 'choice',
    name: 'ask_user_question',
    arguments: JSON.stringify({ questions }),
    turn: 1,
    step: 1,
  })
  c.append('turn/start', { turn: 1 })
  finish(null, c, 1, 'before activation')
  c.append('turn/start', { turn: 2 })
  let host = await boot(file, live, saved)
  const initial = await host.inbox()
  assert.deepEqual(initial.map((card) => card.kind).toSorted(), ['approval', 'question'])
  const question = initial.find((card) => card.kind === 'question')
  assert.equal(question.sessionId, 'b')
  assert.ok(question.preview.includes('question'))
  const decision = a.append('approval/decided', { id: 'one', outcome: { kind: 'allow' } })
  host.events.emit('session/event', a, decision)
  assert.deepEqual(await host.inbox(), [question])
  await host.dismiss(question.id)
  assert.deepEqual(await host.inbox(), [])
  assert.equal(b.ownEvents().at(-1).type, 'tool/call')
  finish(host.events, c, 2, first)
  host.events.emit('session/event', c, c.append('turn/start', { turn: 3 }))
  finish(host.events, c, 3, second)
  host.events.emit('session/event', c, c.append('turn/start', { turn: 4 }))
  finish(host.events, c, 4, 'interrupted', 'cancelled')
  await host.close()
  const persisted = await readFile(file, 'utf8')
  assert.ok(!persisted.includes(secret))
  assert.notEqual(persisted, '{"tables":{},"global":null}')
  live.delete('c')
  host = await boot(file, live, saved)
  const results = await host.inbox()
  assert.deepEqual(results.map((card) => card.preview).toSorted(), [first, second])
  assert.ok(results.every((card) => card.kind === 'result' && card.sessionId === 'c'))
  assert.notEqual(results[0].id, results[1].id)
  assert.deepEqual(await host.inbox(), results)
  const old = results.find((card) => card.preview === first)
  const latest = results.find((card) => card.preview === second)
  await host.dismiss(old.id)
  await host.close()
  host = await boot(file, live, saved)
  assert.deepEqual(await host.inbox(), [latest])
  host.unavailable.add('c')
  const unavailable = await host.inbox()
  assert.equal(unavailable.length, 1)
  assert.equal(unavailable[0].id, latest.id)
  assert.equal(unavailable[0].preview, null)
  host.unavailable.delete('c')
  assert.deepEqual(await host.inbox(), [latest])
  const nextRequest = a.append('approval/asked', {
    id: 'two',
    toolName: 'write',
    reason: 'Confirm this change?',
  })
  host.events.emit('session/event', a, nextRequest)
  const beforeDeletion = await host.inbox()
  assert.equal(beforeDeletion.length, 2)
  const approval = beforeDeletion.find((card) => card.kind === 'approval')
  assert.equal(approval.sessionId, 'a')
  saved.delete('c')
  assert.deepEqual(await host.inbox(), [approval])
  await host.close()
}

const temp = await mkdtempDisposable(join(tmpdir(), 'mailbox-host-'))
try {
  const file = join(temp.path, 'store.json')
  await writeFile(file, '{"tables":{},"global":null}')
  await run(file)
  console.log('ok mailbox host: pending requests, offline turns, restart, dismiss, retry, deletion')
} finally {
  await temp.remove()
}
