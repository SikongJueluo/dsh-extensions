import assert from 'node:assert/strict'
import test from 'node:test'
import { connectInbox } from '../src/client/sync.ts'

const turn = () =>
  new Promise((resolve) => {
    setImmediate(resolve)
  })
const card = (id, sessionId, kind = 'result', preview = id) => ({
  id,
  sessionId,
  kind,
  title: sessionId,
  preview,
})
const approval = card('approval-1', 'A', 'approval')
const question = card('question-1', 'B', 'question')
const first = { ...card('first', 'C'), endSeq: 12 }
const second = { ...card('second', 'C'), endSeq: 24 }
const unreadable = { ...card('offline', 'C', 'result', null), endSeq: 3 }

function changes() {
  const listeners = new Set()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notify() {
      for (const listener of listeners) listener()
    },
  }
}

async function fixture(t, cards, initial = 'A') {
  let current = initial
  const list = changes()
  const sessions = new Map()
  function binding(id) {
    if (!sessions.has(id)) {
      const session = { ...changes(), openState: 'open', removed: false }
      session.getSnapshot = () => ({
        sessionId: id,
        openState: session.openState,
        removed: session.removed,
      })
      sessions.set(id, { session })
    }
    return sessions.get(id)
  }
  const page = { hidden: false }
  const originalFetch = globalThis.fetch
  const originalDocument = globalThis.document
  globalThis.document = page
  const calls = []
  const jumps = []
  const server = {
    cards,
    state: undefined,
    emissions: [],
    calls,
    jumps,
    page,
    read: () => Response.json({ cards: server.cards }),
    remove: () => Response.json({ ok: true }),
    navigate(id) {
      current = id
      list.notify()
    },
    update(id, state) {
      const { session } = binding(id)
      session.openState = state
      session.notify()
    },
    ids: () => server.state.cards.map((item) => item.id),
  }
  globalThis.fetch = async (path, options) => {
    if (path === '/dsh-mailbox/inbox') return server.read()
    assert.equal(path, '/dsh-mailbox/dismiss')
    assert.equal(options.method, 'POST')
    const { ids } = JSON.parse(options.body)
    calls.push(ids)
    const response = await server.remove()
    if (response.ok) server.cards = server.cards.filter((item) => !ids.includes(item.id))
    return response
  }
  list.getSnapshot = () => ({
    phase: 'ready',
    byId: current ? { [current]: { id: current, retainedBy: { mainView: 1 } } } : {},
  })
  const viewport = changes()
  viewport.readThrough = () => undefined
  server.bottom = (id, seq = first.endSeq) => {
    viewport.readThrough = (target) => (target === id ? seq : undefined)
    viewport.notify()
  }
  const actions = connectInbox(
    { list, binding },
    (id) => {
      jumps.push(id)
      server.navigate(id)
    },
    (state) => {
      server.state = state
      server.emissions.push(server.ids())
    },
    () => {},
    viewport,
  )
  t.after(() => {
    actions.dispose()
    globalThis.fetch = originalFetch
    if (originalDocument) globalThis.document = originalDocument
    else delete globalThis.document
  })
  await turn()
  return { actions, server }
}

test('scrolling to the bottom clears the current reply without another navigation', async (t) => {
  const { server } = await fixture(t, [first], 'C')
  assert.deepEqual(server.ids(), ['first'])
  server.bottom('C')
  await turn()
  assert.deepEqual(server.ids(), [])
  assert.deepEqual(server.calls, [['first']])
})

test('opening a session above the bottom keeps its result reminder', async (t) => {
  const { server } = await fixture(t, [first])
  server.navigate('C')
  await turn()
  assert.deepEqual(server.ids(), ['first'])
})

test('a reply arriving at the visible bottom never flashes a new reminder', async (t) => {
  const { actions, server } = await fixture(t, [], 'C')
  server.bottom('C')
  server.cards = [first]
  actions.retry()
  await turn()
  assert.deepEqual(server.calls, [['first']])
  assert.ok(server.emissions.every((ids) => ids.length === 0))
  server.bottom(null)
  actions.retry()
  await turn()
  assert.deepEqual(server.ids(), [])
})

test('an earlier rendered tail cannot acknowledge a newer reply, other sessions or pending input', async (t) => {
  const pending = card('pending', 'C', 'question')
  const other = { ...first, sessionId: 'D', id: 'other' }
  const { actions, server } = await fixture(t, [first, pending, other, unreadable], 'C')
  server.bottom('C')
  await turn()
  server.cards.push(second)
  actions.retry()
  await turn()
  assert.deepEqual(server.ids(), ['pending', 'other', 'offline', 'second'])
  server.bottom('C', second.endSeq)
  await turn()
  assert.deepEqual(server.calls, [['first'], ['second']])
  assert.deepEqual(server.ids(), ['pending', 'other', 'offline'])
})

test('only the visible open main session can acknowledge and failed writes restore reminders', async (t) => {
  const { actions, server } = await fixture(t, [first], 'C')
  server.page.hidden = true
  server.bottom('C')
  server.page.hidden = false
  server.update('C', 'loading')
  server.bottom('C')
  server.update('C', 'open')
  server.bottom('D')
  assert.deepEqual(server.calls, [])
  server.remove = () => new Response(null, { status: 503 })
  server.bottom('C')
  server.bottom('C')
  await turn()
  assert.deepEqual(server.calls, [['first']])
  assert.equal(server.state.error, 'sync')
  assert.deepEqual(server.ids(), ['first'])
  server.remove = () => Response.json({ ok: true })
  actions.retry()
  await turn()
  assert.deepEqual(server.ids(), [])
})

test('sidebar navigation only clears readable results at the newly opened session bottom', async (t) => {
  const { server } = await fixture(t, [approval, question, first, second, unreadable])
  server.navigate('B')
  await turn()
  server.bottom('C', second.endSeq)
  assert.deepEqual(server.calls, [])
  server.navigate('C')
  await turn()
  assert.deepEqual(server.calls, [['first', 'second']])
  assert.deepEqual(server.ids(), ['approval-1', 'question-1', 'offline'])
})

test('opening one question waits for history and leaves other pending requests intact', async (t) => {
  const { actions, server } = await fixture(t, [question, card('other', 'B', 'question'), approval])
  server.update('B', 'loading')
  actions.open(question)
  await turn()
  assert.equal(server.state.busy, question.id)
  assert.deepEqual(server.calls, [])
  server.update('B', 'open')
  await turn()
  assert.deepEqual(server.calls, [[question.id]])
  assert.deepEqual(server.ids(), ['other', 'approval-1'])
  actions.dismiss(approval)
  await turn()
  assert.deepEqual(server.jumps, ['B'])
  assert.deepEqual(server.ids(), ['other'])
})

test('a delayed history open cannot clear a later arrival or unreadable content', async (t) => {
  const { actions, server } = await fixture(t, [first, unreadable])
  server.update('C', 'loading')
  actions.open(first)
  server.cards = [first, second, unreadable]
  actions.retry()
  await turn()
  server.update('C', 'open')
  await turn()
  assert.deepEqual(server.calls, [['first']])
  assert.deepEqual(server.ids(), ['second', 'offline'])
})

test('opening a different session or failing to load leaves the reminder for retry', async (t) => {
  const { actions, server } = await fixture(t, [first, card('unrelated', 'D')])
  const navigate = server.navigate
  server.navigate = () => navigate('D')
  actions.open(first)
  await turn()
  assert.equal(server.state.error, 'open')
  assert.deepEqual(server.calls, [])
  server.navigate = navigate
  server.update('C', 'error')
  actions.retry()
  await turn()
  assert.equal(server.state.error, 'open')
  assert.deepEqual(server.calls, [])
  server.update('C', 'open')
  actions.retry()
  await turn()
  assert.deepEqual(server.calls, [['first']])
  assert.deepEqual(server.ids(), ['unrelated'])
})

test('superseded and disposed waits ignore late confirmations', async (t) => {
  const { actions, server } = await fixture(t, [first, question])
  server.update('C', 'loading')
  actions.open(first)
  server.navigate('B')
  await turn()
  server.update('C', 'open')
  await turn()
  assert.deepEqual(server.calls, [])
  server.update('C', 'loading')
  actions.open(first)
  actions.dispose()
  server.update('C', 'open')
  await turn()
  assert.deepEqual(server.calls, [])
})

test('initial restoration, background switches and further runs do not mark results read', async (t) => {
  const { server } = await fixture(t, [first, second], null)
  server.navigate('C')
  await turn()
  server.navigate('C')
  await turn()
  server.page.hidden = true
  server.navigate('A')
  await turn()
  server.navigate('C')
  await turn()
  assert.deepEqual(server.calls, [])
})

test('invalid reads or failed dismissals preserve cards, and old snapshots cannot undo a dismissal', async (t) => {
  const { actions, server } = await fixture(t, [question, first])
  server.read = () => Response.json({ cards: [{ id: 'incomplete' }] })
  actions.retry()
  await turn()
  assert.equal(server.state.error, 'sync')
  assert.deepEqual(server.ids(), ['question-1', 'first'])
  server.remove = () => new Response(null, { status: 503 })
  actions.dismiss(first)
  await turn()
  assert.equal(server.state.error, 'sync')
  assert.deepEqual(server.ids(), ['question-1', 'first'])
  const late = Promise.withResolvers()
  server.read = () => late.promise
  server.remove = () => Response.json({ ok: true })
  actions.retry()
  actions.dismiss(question)
  await turn()
  late.resolve(Response.json({ cards: [question, first] }))
  await turn()
  assert.deepEqual(server.ids(), ['first'])
  server.read = () => Response.json({ cards: [] })
  actions.retry()
  await turn()
  assert.equal(server.state.error, null)
  assert.deepEqual(server.ids(), [])
})

test('visibility loss or a broken synchronization invalidates a pending navigation', async (t) => {
  const { actions, server } = await fixture(t, [first])
  server.update('C', 'loading')
  actions.open(first)
  server.page.hidden = true
  server.update('C', 'open')
  await turn()
  assert.deepEqual(server.calls, [])
  assert.equal(server.state.error, 'open')
  server.page.hidden = false
  server.update('C', 'loading')
  actions.retry()
  server.read = () => new Response(null, { status: 503 })
  actions.retry()
  await turn()
  assert.equal(server.state.error, 'sync')
  assert.equal(server.state.busy, null)
  server.read = () => Response.json({ cards: [first] })
  actions.retry()
  await turn()
  server.update('C', 'open')
  await turn()
  assert.deepEqual(server.calls, [])
  assert.deepEqual(server.ids(), ['first'])
})
