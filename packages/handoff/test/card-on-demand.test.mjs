// @vitest-environment jsdom
import { mkdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as handoffPlugin from '../lib/index.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false })

const React = (await import('react')).default
const act = React.act
const { testHandles: T } = await import('../src/client/index.tsx')

const POLL_MS = 10
const sleep = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms)
  })

const SYNTHETIC_QUERY_COST_MS = { probe: 120, list: 200, catalog: 200 }
const OTHER_WORKSPACES = 6

const CATALOG = {
  default: { provider: 'prov', model: 'reasoner', reasoningEffort: 'low' },
  routableProviders: ['prov'],
  groups: [
    {
      id: 'prov',
      name: 'Provider',
      models: [
        {
          id: 'reasoner',
          name: 'Reasoner',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
        },
        { id: 'simple', name: 'Simple' },
      ],
    },
  ],
  failures: [],
}

const SESSIONS = [
  {
    sessionId: 'target-live',
    updatedAt: 2_000,
    running: false,
    agentAvailable: true,
    blank: false,
    cwd: '/repo/target',
    projections: { values: { title: 'Target live session' } },
  },
  {
    sessionId: 'target-cold',
    updatedAt: 1_000,
    running: false,
    agentAvailable: false,
    blank: false,
    cwd: '/repo/target',
    projections: { values: { title: 'Cold but running session' } },
  },
]

/** One registry entity: `status()` is the roster's directory check. */
function entity(id, path, title = id) {
  return { id, path, title, status: async () => 'ok' }
}

/** A promise whose settlement the test controls. */
function deferred() {
  let settle
  const promise = new Promise((done) => {
    settle = done
  })
  return { promise, settle }
}

/**
 * A host whose three expensive reads are already slow before any card exists. Every call a plain
 * handoff does not need is counted, so the assertions can say "not even once".
 */
function makeHost(originPath, options = {}) {
  const { preference, worktrees: withWorktrees = true, sessions: withSessions = true } = options
  const counts = { probe: 0, list: 0, catalog: 0 }
  const state = {
    commandDefs: new Map(),
    createdAgents: [],
    followups: new Map(),
    routes: [],
  }
  const origin = entity('', originPath, 'repo')
  const others = Array.from({ length: OTHER_WORKSPACES }, (_, index) =>
    entity(`ws-${String(index)}`, `${originPath}/other-${String(index)}`),
  )
  const workspaceRegistry = {
    async resolveByPath(path) {
      return path === origin.path ? origin : undefined
    },
    list() {
      return [origin, ...others]
    },
    get(id) {
      return [origin, ...others].find((row) => row.id === id)
    },
  }
  const preferenceTable = new Map(
    preference === undefined ? [] : [['default', { version: 1, choice: preference, updatedAt: 1 }]],
  )
  const domain = {
    table: () => ({
      get: () => preferenceTable.get('default'),
      put: async () => {},
      entries: () => preferenceTable.entries(),
      keys: () => preferenceTable.keys(),
      size: preferenceTable.size,
      delete: async () => false,
      update: async (_key, change) => change(preferenceTable.get('default')),
    }),
    close: async () => {},
  }
  const storages = {
    storageDomain: {
      get: (name) => (name === 'handoff' ? domain : undefined),
      open: async () => domain,
    },
    commands: {
      register(definition) {
        state.commandDefs.set(definition.name, definition)
        return () => state.commandDefs.delete(definition.name)
      },
    },
    agents: {
      async create(createOptions) {
        state.createdAgents.push(createOptions)
        return {
          agent: {
            id: createOptions.sessionId,
            options: createOptions.agentOptions ?? {},
            model: { current: () => createOptions.agentOptions, select() {} },
            session: { header: { cwd: createOptions.meta.cwd } },
            followup() {},
          },
          dispose: async () => {},
        }
      },
    },
    agentDefaultModel: { currentSelection: () => CATALOG.default },
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        state.routes.push(route)
        return () => {}
      },
    },
    workspaceRegistry,
  }
  if (withWorktrees) {
    storages.worktrees = {
      async status() {
        counts.probe += 1
        await sleep(SYNTHETIC_QUERY_COST_MS.probe)
        return { kind: 'jj', bookmarks: ['main'] }
      },
      async createDetached() {
        return { path: `${originPath}/.agents/worktrees/new`, vcs: 'jj' }
      },
    }
  }
  if (withSessions) {
    storages.sessionController = {
      async list() {
        counts.list += 1
        await sleep(SYNTHETIC_QUERY_COST_MS.list)
        return { items: SESSIONS }
      },
      async modelCatalog() {
        counts.catalog += 1
        await sleep(SYNTHETIC_QUERY_COST_MS.catalog)
        return CATALOG
      },
      async prompt() {
        return { accepted: true }
      },
    }
  }
  return { state, storages, counts }
}

async function boot(originPath, options) {
  const host = makeHost(originPath, options)
  const root = new Context()
  for (const [name, value] of Object.entries(host.storages)) root.provide(name, value)
  await root.plugin(handoffPlugin, {
    ...handoffPlugin.Config({}),
    confirm: true,
    pollMs: 100,
    timeoutMs: 1500,
    pickTimeoutMs: 120_000,
  })
  return { ...host, root }
}

/** One channel call exactly as the browser half sends it. */
async function channel(host, endpoint, payload) {
  const route = host.state.routes.find((entry) => entry.path === '/dsh-handoff')
  if (route === undefined) throw new Error('handoff channel route not mounted')
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: `it-${endpoint}`,
    method: endpoint,
    payload,
  })
  const req = {
    method: 'POST',
    url: `/dsh-handoff/${endpoint}`,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8')
    },
  }
  let status = 0
  let text = ''
  const res = {
    writeHead(code) {
      status = code
    },
    end(chunk) {
      text = chunk ?? ''
    },
    destroy() {},
  }
  await route.handler(req, res)
  if (status !== 200) throw new Error(`channel ${endpoint} -> HTTP ${String(status)}`)
  return JSON.parse(text).result
}

/** The card's whole transport, pointed at the real channel route. */
function operations(host, overrides = {}) {
  return {
    pending: () => channel(host, 'pending', {}),
    choose: (requestId, choice) => channel(host, 'choose', { requestId, choice }),
    cancel: (requestId) => channel(host, 'cancel', { requestId }),
    workspaces: (requestId) => channel(host, 'workspaces', { requestId }),
    createWorkspace: (requestId, path) => channel(host, 'create', { requestId, path }),
    sessions: (requestId) => channel(host, 'sessions', { requestId }),
    models: (requestId) => channel(host, 'models', { requestId }),
    ...overrides,
  }
}

function originAgent(host, label, originPath) {
  const id = `origin-${label}`
  host.state.followups.set(id, [])
  return {
    id,
    options: { provider: 'prov', model: 'reasoner' },
    model: { current: () => CATALOG.default, select() {} },
    session: { header: { cwd: originPath } },
    ctx: {},
    followup: (message) => host.state.followups.get(id).push(message),
  }
}

/** Poll the channel until the host publishes the pending request; returns it with its arrival time. */
async function awaitPublished(host, since) {
  for (;;) {
    const result = await channel(host, 'pending', {})
    const request = result.requests?.[0]
    if (request !== undefined) return { request, at: performance.now() - since }
    if (performance.now() - since > 10_000) throw new Error('timeout waiting for a published pick')
    await sleep(POLL_MS)
  }
}

/** Let the card's microtasks and React updates settle. */
async function flush() {
  await act(async () => {
    for (let round = 0; round < 4; round += 1) await Promise.resolve()
  })
}

/** Wait until the card shows something, letting its real channel round trips land. */
async function untilShown(check, what) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) return
    await act(async () => {
      await sleep(10)
    })
  }
  throw new Error(`timeout waiting for ${what}`)
}

let container

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  container.remove()
})

const cwd = resolve(process.cwd(), 'test/.smoke-card')
const cleanSmoke = () => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })

function buttons() {
  return [...container.querySelectorAll('button')]
}

function buttonWith(text) {
  return buttons().find((button) => (button.textContent ?? '').includes(text))
}

/** The change button of one summary row, addressed by that row's label. */
function changeButton(label) {
  return buttons().find(
    (button) =>
      (button.textContent ?? '') === '更改' &&
      (button.parentElement?.textContent ?? '').startsWith(label),
  )
}

async function click(node) {
  expect(node, 'the control is on the card').toBeTruthy()
  await act(async () => {
    node.click()
    await Promise.resolve()
  })
  await flush()
}

/** Mount the real card for one published request. */
async function mountCard(host, request, overrides) {
  let root
  await act(async () => {
    root = createRoot(container)
    root.render(
      React.createElement(T.Picker, {
        request,
        operations: operations(host, overrides),
        onSettled: () => {},
      }),
    )
    await Promise.resolve()
  })
  await flush()
  return root
}

/** Start `/handoff` and wait for the card, priming the channel so the host prefers the browser. */
async function startHandoff(host, originPath, label, rawInput = 'optimize the build') {
  await channel(host, 'pending', {})
  const since = performance.now()
  const command = host.state.commandDefs.get('handoff').handler({
    rawInput,
    agent: originAgent(host, label, originPath),
    signal: null,
  })
  const { request, at } = await awaitPublished(host, since)
  return { command, request, publishAt: at, since }
}

describe('a plain handoff', () => {
  it('is confirmable from the first published card and probes nothing', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { command, request, publishAt, since } = await startHandoff(host, cwd, 'plain')
      const root = await mountCard(host, request)
      const readyAt = performance.now() - since
      const start = buttonWith('开始交接')
      expect(start, 'the card offers the confirm button').toBeTruthy()
      expect(start.disabled, 'the default card is confirmable right away').toBe(false)

      await click(start)
      const answer = await command
      const doneAt = performance.now() - since
      console.log(
        `[card] inherit: published=${publishAt.toFixed(0)}ms ready=${readyAt.toFixed(0)}ms ` +
          `submitted=${doneAt.toFixed(0)}ms probes=${String(host.counts.probe)} ` +
          `lists=${String(host.counts.list)} catalogs=${String(host.counts.catalog)}`,
      )
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(host.counts.probe, 'no repository is probed before the card').toBe(0)
      expect(host.counts.list, 'the session roster is not listed before the card').toBe(0)
      expect(host.counts.catalog, 'no model catalog is fetched').toBe(0)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('reuses a remembered model and effort, and still publishes without a catalog', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'reasoner', reasoningEffort: 'low' },
    })
    try {
      const { command, request, publishAt, since } = await startHandoff(host, cwd, 'remembered')
      const root = await mountCard(host, request)
      const readyAt = performance.now() - since
      console.log(
        `[card] remembered: published=${publishAt.toFixed(0)}ms ready=${readyAt.toFixed(0)}ms ` +
          `catalogs=${String(host.counts.catalog)}`,
      )
      expect(request.defaultChoice, 'the remembered route is the default').toEqual({
        kind: 'model',
        provider: 'prov',
        model: 'reasoner',
        reasoningEffort: 'low',
      })
      expect(request.defaultChoiceIssue, 'nothing is verified before the card').toBeUndefined()
      expect(host.counts.catalog, 'the remembered route costs no catalog query').toBe(0)

      const start = buttonWith('开始交接')
      expect(start.disabled, 'a remembered route is confirmable right away').toBe(false)
      await click(start)
      const answer = await command
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(answer.text, 'the remembered route is what the handoff uses').toContain(
        'prov/reasoner',
      )
      expect(host.counts.catalog).toBe(0)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})

describe('each option loads only when opened', () => {
  it('reads the workspace roster without probing a single repository', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { request } = await startHandoff(host, cwd, 'roster')
      expect(request.switchWorkspace, 'the card may open the picker').toBe(true)
      expect(request.origin?.path).toBe(cwd)
      expect(request.workspaces, 'the roster does not ride the card').toBeUndefined()
      const root = await mountCard(host, request)
      expect(host.counts.probe).toBe(0)

      await click(changeButton('工作区'))
      await untilShown(
        () => buttons().some((button) => (button.textContent ?? '').includes('other-0')),
        'the workspace roster',
      )
      expect(host.counts.probe, 'listing workspaces never probes a repository').toBe(0)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('probes only the target the operator picks, and reuses that answer to submit', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { command, request } = await startHandoff(host, cwd, 'probe-one')
      const root = await mountCard(host, request)
      await click(changeButton('工作区'))
      await untilShown(() => buttonWith('原工作区') !== undefined, 'the workspace rows')
      await click(buttonWith('原工作区'))
      expect(host.counts.probe, 'only the picked directory was probed').toBe(1)
      await untilShown(
        () => !(container.textContent ?? '').includes('正在探测该仓库'),
        'the probe answer',
      )
      await click(buttonWith('新建工作区'))
      expect(container.textContent, 'the form shows the probed baselines').toContain('最近已提交层')

      await click(buttonWith('直接使用该工作区'))
      const start = buttonWith('开始交接')
      await click(start)
      const answer = await command
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(host.counts.probe, 'the submit check reused the probe').toBe(1)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('lists the sessions once, when delivery mode is entered', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { command, request } = await startHandoff(host, cwd, 'delivery')
      expect(request.deliveryAvailable, 'the card offers delivery').toBe(true)
      expect(request.delivery, 'the roster does not ride the card').toBeUndefined()
      const root = await mountCard(host, request)
      expect(host.counts.list, 'no roster before the mode is entered').toBe(0)

      await click(buttonWith('投递'))
      expect(host.counts.list, 'entering delivery mode lists once').toBe(1)
      await click(changeButton('会话'))
      await untilShown(() => buttonWith('Target live session') !== undefined, 'the session rows')
      await click(buttonWith('Target live session'))
      const start = buttonWith('开始交接')
      await click(start)
      const answer = await command
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(answer.text).toContain('target-live')
      expect(host.counts.list, 'the submit check reused the roster').toBe(1)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('fetches the model catalog once, reuses it, and reports a retired default', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'retired', reasoningEffort: 'low' },
    })
    try {
      const { request } = await startHandoff(host, cwd, 'retired')
      const root = await mountCard(host, request)
      expect(host.counts.catalog, 'the card itself asks for no catalog').toBe(0)

      await click(changeButton('模型'))
      expect(host.counts.catalog, 'opening the model option asks once').toBe(1)
      await untilShown(
        () => (container.textContent ?? '').includes('不可用'),
        'the catalog verdict',
      )

      await click(buttonWith('返回'))
      const start = buttonWith('开始交接')
      expect(start.disabled, 'a proven-stale default cannot be confirmed').toBe(true)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('reuses a loaded catalog when the option is opened twice', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { request } = await startHandoff(host, cwd, 'twice')
      const root = await mountCard(host, request)
      await click(changeButton('模型'))
      await click(buttonWith('返回'))
      await click(changeButton('模型'))
      expect(host.counts.catalog, 'one answer serves both entries').toBe(1)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})

describe('option failures stay inside their option', () => {
  it('keeps the confirm button usable while an option is still loading', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    const hold = deferred()
    try {
      const { command, request } = await startHandoff(host, cwd, 'hanging')
      const root = await mountCard(host, request, { models: () => hold.promise })
      await click(changeButton('模型'))
      expect(container.textContent, 'the option says it is loading').toContain('正在加载')
      await click(buttonWith('返回'))
      const start = buttonWith('开始交接')
      expect(start.disabled, 'an unfinished optional check blocks nothing').toBe(false)
      await click(start)
      const answer = await command
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      hold.settle({ ok: false, message: 'too late' })
      await flush()
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('shows a failed roster inside delivery mode and lets the operator go back', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { command, request } = await startHandoff(host, cwd, 'failed-roster')
      const root = await mountCard(host, request, {
        sessions: async () => ({
          ok: false,
          message: '宿主没有可用的会话列表，无法投递到已有会话。',
        }),
      })
      await click(buttonWith('投递'))
      await click(changeButton('会话'))
      await untilShown(
        () => (container.textContent ?? '').includes('没有可用的会话列表'),
        'the delivery failure',
      )

      await click(buttonWith('返回'))
      await click(buttonWith('新建'))
      const start = buttonWith('开始交接')
      expect(start.disabled, 'a plain handoff is still available').toBe(false)
      await click(start)
      const answer = await command
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('offers neither the workspace form nor delivery without those services', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, { worktrees: false, sessions: false })
    try {
      const { request } = await startHandoff(host, cwd, 'bare')
      expect(request.deliveryAvailable).toBeUndefined()
      const root = await mountCard(host, request)
      expect(buttonWith('投递'), 'no delivery toggle').toBeUndefined()
      await click(changeButton('工作区'))
      await click(buttonWith('原工作区'))
      expect(buttonWith('新建工作区'), 'no fresh-workspace option').toBeUndefined()
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})

describe('a late answer never reaches the next card', () => {
  it('leaves the following card untouched', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'retired', reasoningEffort: 'low' },
    })
    const hold = deferred()
    try {
      const first = await startHandoff(host, cwd, 'late-first')
      const root = await mountCard(host, first.request, { models: () => hold.promise })
      await click(changeButton('模型'))
      await click(buttonWith('返回'))
      await click(buttonWith('取消'))
      const settled = await first.command
      expect(settled.kind, JSON.stringify(settled)).toBe('success')
      act(() => root.unmount())

      const second = await startHandoff(host, cwd, 'late-second')
      expect(second.request.defaultChoiceIssue, 'the new card starts clean').toBeUndefined()
      const nextRoot = await mountCard(host, second.request)
      hold.settle({ ok: true, groups: [], failures: [], issue: '上次使用的模型已不可用' })
      await flush()
      expect(host.counts.catalog, 'the late answer fetched no further catalog').toBe(0)
      expect(buttonWith('开始交接').disabled, 'the new card is confirmable').toBe(false)
      act(() => nextRoot.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})
