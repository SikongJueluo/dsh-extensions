// @vitest-environment jsdom
import { mkdir, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
function entity(id, path, title, counts, missing = false) {
  return {
    id,
    path,
    title,
    status: async () => {
      counts.roster += 1
      return missing ? 'missing' : 'ok'
    },
  }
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
  const {
    preference,
    worktrees: withWorktrees = true,
    sessions: withSessions = true,
    presets = false,
    catalogHold,
    missingOthers = false,
    catalogFailures = 0,
    extraProvider = false,
  } = options
  const counts = { probe: 0, list: 0, catalog: 0, roster: 0 }
  const state = {
    commandDefs: new Map(),
    createdAgents: [],
    followups: new Map(),
    routes: [],
  }
  const origin = entity('', originPath, 'repo', counts)
  const others = Array.from({ length: OTHER_WORKSPACES }, (_, index) =>
    entity(
      `ws-${String(index)}`,
      `${originPath}/other-${String(index)}`,
      undefined,
      counts,
      missingOthers,
    ),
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
        if (counts.catalog <= catalogFailures) throw new Error('catalog backend down')
        if (catalogHold !== undefined) return catalogHold.promise
        await sleep(SYNTHETIC_QUERY_COST_MS.catalog)
        if (!extraProvider) return CATALOG
        return {
          ...CATALOG,
          groups: [
            ...CATALOG.groups,
            { id: 'other', name: 'Other', models: [{ id: 'new-route', name: 'New route' }] },
          ],
        }
      },
      async prompt() {
        return { accepted: true }
      },
    }
  }
  if (presets !== false) {
    const exclusiveProviders = presets === 'exclusive' ? { prov: ['preset-b'] } : {}
    storages.agentPresets = {
      composedPreset: () => 'preset-a',
      list: async () => [
        { id: 'preset-a', name: 'Preset A' },
        { id: 'preset-b', name: 'Preset B' },
      ],
    }
    storages.presetKit = {
      policyFor: () =>
        presets === 'exclusive'
          ? {}
          : { models: { allowProviders: presets === 'narrow' ? ['other'] : ['prov'] } },
      snapshot: () => ({ exclusiveProviders }),
      checkModel: (id, route) => {
        const owners = exclusiveProviders[route.provider]
        if (owners === undefined) return { allowed: true }
        return { allowed: owners.includes(id ?? 'preset-a') }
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

/** Mount the card for one hand-built request and transport. */
async function mountPicker(request, ops) {
  let root
  await act(async () => {
    root = createRoot(container)
    root.render(React.createElement(T.Picker, { request, operations: ops, onSettled: () => {} }))
    await Promise.resolve()
  })
  await flush()
  return root
}

/** Mount the real overlay so its poll loop and the card share one lifecycle. */
async function mountOverlay(ops) {
  let root
  await act(async () => {
    root = createRoot(container)
    root.render(React.createElement(T.Overlay, { operations: ops }))
    await Promise.resolve()
  })
  return root
}

/** Advance the overlay's poll interval once and let its answer land. */
async function poll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500)
  })
  await flush()
}

/** Type into a controlled input the way the browser does. */
async function typeInto(input, value) {
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setValue.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

/** One card as the overlay receives it from the poll. */
function card(id, task) {
  return {
    id,
    task,
    inherited: { provider: 'deepseek', model: 'chat' },
    fallback: { provider: 'deepseek', model: 'chat' },
    defaultChoice: { kind: 'inherit' },
    origin: { id: 'origin', title: 'Origin repo', path: '/repo' },
    review: { defaultRounds: 5 },
  }
}

const MODEL_GROUPS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    models: [
      { id: 'chat', name: 'Chat' },
      { id: 'reasoner', name: 'Reasoner' },
    ],
  },
]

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
      preference: { kind: 'model', provider: 'prov', model: 'simple', reasoningEffort: 'low' },
    })
    try {
      const { command, request, publishAt, since } = await startHandoff(host, cwd, 'remembered')
      const root = await mountCard(host, request)
      const readyAt = performance.now() - since
      const publishedAt = publishAt
      expect(request.defaultChoice, 'the remembered route is the default').toEqual({
        kind: 'model',
        provider: 'prov',
        model: 'simple',
        reasoningEffort: 'low',
      })
      expect(request.origin?.path).toBe(cwd)
      expect(request.defaultChoiceIssue, 'nothing is verified before the card').toBeUndefined()

      const start = buttonWith('开始交接')
      expect(start.disabled, 'a remembered route is confirmable right away').toBe(false)
      await click(start)
      const answer = await command
      console.log(
        `[card] remembered: published=${publishedAt.toFixed(0)}ms ready=${readyAt.toFixed(0)}ms ` +
          `submitted=${(performance.now() - since).toFixed(0)}ms`,
      )
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(answer.text, 'the remembered route is what the handoff uses').toContain('prov/simple')
      expect(host.counts.probe, 'a remembered route probes no repository').toBe(0)
      expect(host.counts.list, 'a remembered route lists no session').toBe(0)
      expect(host.counts.catalog, 'a remembered route costs no catalog query').toBe(0)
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
      expect(host.counts.roster, 'only the origin row is read before the picker opens').toBe(1)

      await click(changeButton('工作区'))
      await untilShown(
        () => buttons().some((button) => (button.textContent ?? '').includes('other-0')),
        'the workspace roster',
      )
      expect(host.counts.probe, 'listing workspaces never probes a repository').toBe(0)
      expect(host.counts.roster, 'the roster rows are read once').toBe(1 + OTHER_WORKSPACES)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('probes only the target the operator asks to create, and reuses that answer to submit', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      const { command, request } = await startHandoff(host, cwd, 'probe-one')
      const root = await mountCard(host, request)
      await click(changeButton('工作区'))
      await untilShown(() => buttonWith('原工作区') !== undefined, 'the workspace rows')
      await click(buttonWith('原工作区'))
      expect(host.counts.probe, 'picking a target probes nothing').toBe(0)

      await click(buttonWith('新建工作区'))
      expect(host.counts.probe, 'asking for a fresh workspace probes that target once').toBe(1)
      await untilShown(
        () => (container.textContent ?? '').includes('最近已提交层'),
        'the probed baselines',
      )
      await click(buttonWith('创建并使用该工作区'))
      await click(buttonWith('开始交接'))
      const answer = await command
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(host.counts.probe, 'the submit check reused the probe').toBe(1)
      const briefPath = answer.text.match(/`([^`]+\.md)`/u)?.[1]
      expect(briefPath, 'the result names the brief').toBeTruthy()
      const meta = JSON.parse(await readFile(briefPath.replace(/\.md$/u, '.meta.json'), 'utf8'))
      expect(meta.createWorkspace, 'the submit carries the creation request').toEqual({
        from: '@-',
      })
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
      const { command, request } = await startHandoff(host, cwd, 'twice')
      const root = await mountCard(host, request)
      await click(changeButton('模型'))
      await untilShown(() => (container.textContent ?? '').includes('Reasoner'), 'the model list')
      await click(buttonWith('返回'))
      await click(changeButton('模型'))
      expect(host.counts.catalog, 'one answer serves both entries').toBe(1)
      await click(buttonWith('返回'))
      await click(buttonWith('开始交接'))
      expect((await command).kind).toBe('success')
      expect(host.counts.catalog, 'the submit check adds no query').toBe(1)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('keeps a proven-stale verdict while the same route stays selected', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'retired', reasoningEffort: 'low' },
      presets: true,
    })
    try {
      const { request } = await startHandoff(host, cwd, 'verdict-route')
      const root = await mountCard(host, request)
      await click(changeButton('模型'))
      await untilShown(
        () => (container.textContent ?? '').includes('不可用'),
        'the catalog verdict',
      )
      await click(buttonWith('返回'))
      await click(changeButton('Preset'))
      await click(buttonWith('Preset B'))
      expect(buttonWith('开始交接').disabled, 'another preset keeps the same route blocked').toBe(
        true,
      )
      await click(changeButton('模型'))
      await untilShown(() => (container.textContent ?? '').includes('Simple'), 'the other models')
      await click(buttonWith('Simple'))
      expect(buttonWith('开始交接').disabled, 'a different route clears the verdict').toBe(false)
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

  it('fails the option when its request is rejected, and retries on reopening', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    let calls = 0
    try {
      const { command, request } = await startHandoff(host, cwd, 'rejected')
      const root = await mountCard(host, request, {
        models: () => {
          calls += 1
          return Promise.reject(new Error('network down'))
        },
      })
      await click(changeButton('模型'))
      await untilShown(
        () => (container.textContent ?? '').includes('network down'),
        'the rejected request as the option failure',
      )
      await click(buttonWith('返回'))
      await click(changeButton('模型'))
      expect(calls, 'reopening retries a failed option').toBe(2)
      await click(buttonWith('返回'))
      await click(buttonWith('开始交接'))
      expect((await command).kind).toBe('success')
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

describe('a route verdict', () => {
  it('survives an effort change while the model stays selected', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'retired', reasoningEffort: 'low' },
    })
    try {
      const { request } = await startHandoff(host, cwd, 'verdict-effort')
      const root = await mountCard(host, request)
      await click(changeButton('思考强度'))
      await untilShown(
        () => (container.textContent ?? '').includes('不可用'),
        'the catalog verdict',
      )
      await click(buttonWith('模型默认强度'))
      expect(buttonWith('开始交接').disabled, 'dropping the effort keeps the model blocked').toBe(
        true,
      )
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('does not render-crash when the preset forbids both base routes', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, { presets: 'exclusive' })
    try {
      const { request } = await startHandoff(host, cwd, 'forbidden-both')
      const root = await mountCard(host, request)
      expect(container.textContent, 'the card says the route does not fit').toContain(
        '所选模型不适用于目标预设',
      )
      await click(changeButton('模型'))
      expect(host.counts.catalog, 'opening the model option still asks once').toBe(1)
      await untilShown(
        () => (container.textContent ?? '').includes('没有可用的模型'),
        'the option saying the preset allows none of them',
      )
      const answer = await channel(host, 'models', { requestId: request.id })
      expect(
        answer.groups?.some((group) => group.id === 'prov'),
        'the host reports the whole deployment catalog, not this preset’s slice',
      ).toBe(true)
      expect(
        answer.verdict,
        'a model the deployment catalog lists is not judged gone',
      ).toBeUndefined()
      await click(buttonWith('返回'))
      await click(changeButton('Preset'))
      await click(buttonWith('Preset B'))
      await click(changeButton('模型'))
      await untilShown(
        () => (container.textContent ?? '').includes('Reasoner'),
        'the models the other preset allows',
      )
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})

describe('the selection', () => {
  it('does not move when a catalog arrives', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'reasoner', reasoningEffort: 'low' },
      presets: 'exclusive',
      extraProvider: true,
    })
    try {
      const { request } = await startHandoff(host, cwd, 'stable-route')
      expect(request.defaultChoice, 'the host resolved the remembered route').toMatchObject({
        provider: 'prov',
        model: 'reasoner',
      })
      const root = await mountCard(host, request)
      expect(container.textContent, 'the card names the remembered route').toContain(
        'prov/reasoner',
      )
      await click(changeButton('模型'))
      await untilShown(
        () => (container.textContent ?? '').includes('New route'),
        'the catalog the option asked for',
      )
      await click(buttonWith('返回'))
      expect(container.textContent, 'the late catalog did not replace the route').toContain(
        'prov/reasoner',
      )
      expect(buttonWith('开始交接').disabled, 'the route still does not fit the preset').toBe(true)
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})

describe('a preset-scoped policy verdict', () => {
  it('drops once the operator switches to a preset that allows the route', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'reasoner', reasoningEffort: 'low' },
      presets: 'exclusive',
    })
    try {
      const { request } = await startHandoff(host, cwd, 'policy-preset')
      expect(request.defaultChoiceIssue, 'the host reports the preset mismatch').toBeTruthy()
      const root = await mountCard(host, request)
      expect(buttonWith('开始交接').disabled, 'the card refuses the mismatched route').toBe(true)
      await click(changeButton('Preset'))
      await click(buttonWith('Preset B'))
      expect(buttonWith('开始交接').disabled, 'the accepting preset unblocks the same route').toBe(
        false,
      )
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })

  it('keeps the catalog verdict after that preset switch', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'retired', reasoningEffort: 'low' },
      presets: 'exclusive',
    })
    try {
      const { request } = await startHandoff(host, cwd, 'policy-and-catalog')
      const root = await mountCard(host, request)
      await click(changeButton('模型'))
      await untilShown(
        () => (container.textContent ?? '').includes('没有可用的模型'),
        'the catalog answering',
      )
      await click(buttonWith('返回'))
      await click(changeButton('Preset'))
      await click(buttonWith('Preset B'))
      expect(
        buttonWith('开始交接').disabled,
        'the catalog keeps the proven-gone route blocked',
      ).toBe(true)
      expect(container.textContent, 'the catalog verdict is what blocks it').toContain('不可用')
      act(() => root.unmount())
    } finally {
      await cleanSmoke()
    }
  })
})

describe('a confirmation never waits for an optional answer', () => {
  it('does not await a catalog request the card left in flight', async () => {
    await mkdir(cwd, { recursive: true })
    const hold = deferred()
    const host = await boot(cwd, {
      preference: { kind: 'model', provider: 'prov', model: 'retired', reasoningEffort: 'low' },
      catalogHold: hold,
    })
    try {
      const { command, request } = await startHandoff(host, cwd, 'in-flight')
      const models = channel(host, 'models', { requestId: request.id })
      void models
      const started = performance.now()
      const choose = await channel(host, 'choose', {
        requestId: request.id,
        choice: { kind: 'inherit' },
      })
      expect(choose.ok, 'the plain answer is accepted').toBe(true)
      const answer = await command
      const waited = performance.now() - started
      console.log(`[card] in-flight catalog: command settled in ${waited.toFixed(0)}ms`)
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      expect(waited, 'the command does not wait for the catalog').toBeLessThan(1000)
      hold.settle(CATALOG)
    } finally {
      await cleanSmoke()
    }
  })
})

describe('the flag fast path', () => {
  it('still asks when the origin can make a fresh workspace', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, { missingOthers: true })
    try {
      await channel(host, 'pending', {})
      const command = host.state.commandDefs.get('handoff').handler({
        rawInput: '--model prov/reasoner ship it',
        agent: originAgent(host, 'flag-create', cwd),
        signal: null,
      })
      const { request } = await awaitPublished(host, performance.now())
      expect(request.modelFixed, 'the card only settles the workspace question').toBe(true)
      expect(request.createWorkspace, 'the origin can create one').toBe(true)
      expect(host.counts.probe, 'offering the option probes nothing').toBe(0)
      await channel(host, 'cancel', { requestId: request.id })
      expect((await command).text, 'the card settles the command').toContain('Handoff cancelled')
    } finally {
      await cleanSmoke()
    }
  })

  it('probes no repository before the card', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd)
    try {
      await channel(host, 'pending', {})
      const command = host.state.commandDefs.get('handoff').handler({
        rawInput: '--model prov/reasoner ship it',
        agent: originAgent(host, 'flag-probes', cwd),
        signal: null,
      })
      const { request } = await awaitPublished(host, performance.now())
      expect(host.counts.roster, 'the roster decides whether a question is worth asking').toBe(
        1 + OTHER_WORKSPACES,
      )
      expect(host.counts.probe, 'no repository is probed for that decision').toBe(0)
      await channel(host, 'cancel', { requestId: request.id })
      expect((await command).text, 'the card settles the command').toContain('Handoff cancelled')
    } finally {
      await cleanSmoke()
    }
  })

  it('skips the card when the only other workspace is gone', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, {
      worktrees: false,
      missingOthers: true,
    })
    try {
      await channel(host, 'pending', {})
      const answer = await host.state.commandDefs.get('handoff').handler({
        rawInput: '--model prov/reasoner ship it',
        agent: originAgent(host, 'flag-bypass', cwd),
        signal: null,
      })
      expect(answer.kind, JSON.stringify(answer)).toBe('success')
      const listed = await channel(host, 'pending', {})
      expect(listed.requests, 'no card was published').toEqual([])
    } finally {
      await cleanSmoke()
    }
  })
})

describe('an optional answer that fails', () => {
  it('can be retried once the host backend recovers', async () => {
    await mkdir(cwd, { recursive: true })
    const host = await boot(cwd, { catalogFailures: 1 })
    try {
      const { request } = await startHandoff(host, cwd, 'catalog-retry')
      const first = await channel(host, 'models', { requestId: request.id })
      expect(first.ok, 'the first lookup fails').toBe(false)
      const second = await channel(host, 'models', { requestId: request.id })
      expect(second.ok, 'the failure does not stick for the card').toBe(true)
      expect(host.counts.catalog, 'the host asked its backend again').toBe(2)
      expect(second.groups?.length, 'the recovered catalog arrives').toBeGreaterThan(0)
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

describe('an answer only affects the card it belongs to', () => {
  it('keeps the next card when the cancelled one answers late', async () => {
    vi.useFakeTimers()
    try {
      const ack = deferred()
      const picked = []
      let pendingCards = [card('req-a', 'first task')]
      const ops = {
        pending: async () => ({ requests: pendingCards }),
        choose: async (requestId, choice) => {
          picked.push({ requestId, choice })
          return { ok: true }
        },
        cancel: () => ack.promise,
        workspaces: async () => ({ ok: true, workspaces: [] }),
        createWorkspace: async () => ({ ok: true }),
        sessions: async () => ({ ok: true, sessions: [] }),
        models: async () => ({ ok: true, groups: MODEL_GROUPS, failures: [] }),
      }
      const root = await mountOverlay(ops)
      await flush()
      expect(container.textContent, 'the first card is on screen').toContain('first task')

      await click(buttonWith('取消'))
      pendingCards = [card('req-b', 'second task')]
      await poll()
      expect(container.textContent, 'the next card is on screen').toContain('second task')

      await click(changeButton('模型'))
      await flush()
      await click(buttonWith('Reasoner'))
      expect(container.textContent, 'the new card keeps its own choice').toContain(
        'deepseek/reasoner',
      )

      ack.settle({ ok: true })
      await flush()
      expect(container.textContent, 'the late answer left the new card alone').toContain(
        'second task',
      )
      expect(container.textContent, 'the new card kept its choice').toContain('deepseek/reasoner')
      await click(buttonWith('开始交接'))
      expect(picked.at(-1)?.requestId, 'the new card is what gets submitted').toBe('req-b')
      expect(picked.at(-1)?.choice).toMatchObject({
        kind: 'model',
        provider: 'deepseek',
        model: 'reasoner',
      })
      act(() => root.unmount())
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the next card when a submitted one answers late', async () => {
    vi.useFakeTimers()
    try {
      const ack = deferred()
      let pendingCards = [card('req-c', 'first task')]
      const ops = {
        pending: async () => ({ requests: pendingCards }),
        choose: () => ack.promise,
        cancel: async () => ({ ok: true }),
        workspaces: async () => ({ ok: true, workspaces: [] }),
        createWorkspace: async () => ({ ok: true }),
        sessions: async () => ({ ok: true, sessions: [] }),
        models: async () => ({ ok: true, groups: MODEL_GROUPS, failures: [] }),
      }
      const root = await mountOverlay(ops)
      await flush()
      expect(container.textContent, 'the first card is on screen').toContain('first task')

      await click(buttonWith('开始交接'))
      pendingCards = [card('req-d', 'second task')]
      await poll()
      expect(container.textContent, 'the next card is on screen').toContain('second task')

      ack.settle({ ok: true })
      await flush()
      expect(container.textContent, 'the late answer left the new card alone').toContain(
        'second task',
      )
      expect(buttonWith('开始交接'), 'the new card is still confirmable').toBeTruthy()
      act(() => root.unmount())
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a poll answer that arrives after a newer one', async () => {
    vi.useFakeTimers()
    try {
      const slow = deferred()
      let call = 0
      const ops = {
        pending: async () => {
          call += 1
          return call === 1 ? { requests: [] } : slow.promise
        },
        choose: async () => ({ ok: true }),
        cancel: async () => ({ ok: true }),
        workspaces: async () => ({ ok: true, workspaces: [] }),
        createWorkspace: async () => ({ ok: true }),
        sessions: async () => ({ ok: true, sessions: [] }),
        models: async () => ({ ok: true, groups: MODEL_GROUPS, failures: [] }),
      }
      const root = await mountOverlay(ops)
      await flush()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      const stale = call
      const pendingCards = [card('req-e', 'second task')]
      ops.pending = async () => {
        call += 1
        return { requests: pendingCards }
      }
      await poll()
      expect(call, 'the stale answer is still in flight').toBeGreaterThan(stale)
      expect(container.textContent, 'the newer answer is on screen').toContain('second task')

      slow.settle({ requests: [] })
      await flush()
      expect(container.textContent, 'the stale answer did not clear the card').toContain(
        'second task',
      )
      act(() => root.unmount())
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a create draft belongs to one repository', () => {
  it('resets the name and baseline when the target changes', async () => {
    const picked = []
    const request = {
      id: 'req-draft',
      task: 'draft task',
      inherited: { provider: 'deepseek', model: 'chat' },
      fallback: { provider: 'deepseek', model: 'chat' },
      defaultChoice: { kind: 'inherit' },
      origin: { id: 'origin', title: 'Origin repo', path: '/repo/a' },
      switchWorkspace: true,
      createWorkspace: true,
      review: { defaultRounds: 5 },
    }
    const ops = {
      pending: async () => ({ requests: [] }),
      choose: async (_requestId, choice) => {
        picked.push(choice)
        return { ok: true }
      },
      cancel: async () => ({ ok: true }),
      workspaces: async () => ({
        ok: true,
        workspaces: [{ id: 'ws-b', title: 'Beta repo', path: '/repo/b', missing: false }],
      }),
      createWorkspace: async (_requestId, path) => ({
        ok: true,
        create:
          path === '/repo/a'
            ? {
                git: false,
                baselines: [
                  { label: 'A 提交层', from: '@-' },
                  { label: 'A 工作副本', from: '@' },
                  { label: 'branchA', from: 'branchA' },
                  { label: 'A 第四项', from: 'a4' },
                ],
              }
            : {
                git: false,
                baselines: [
                  { label: 'B 提交层', from: '@-' },
                  { label: 'branchB', from: 'branchB' },
                ],
              },
      }),
      sessions: async () => ({ ok: true, sessions: [] }),
      models: async () => ({ ok: true, groups: MODEL_GROUPS, failures: [] }),
    }
    const root = await mountPicker(request, ops)

    await click(changeButton('工作区'))
    await untilShown(() => buttonWith('原工作区') !== undefined, 'the workspace rows')
    await click(buttonWith('原工作区'))
    await untilShown(() => buttonWith('新建工作区') !== undefined, 'the form for A')
    await click(buttonWith('新建工作区'))
    await untilShown(() => (container.textContent ?? '').includes('branchA'), 'the A baselines')
    const nameA = container.querySelector('[aria-label="新工作区名字"]')
    await typeInto(nameA, 'draft-a')
    await click(buttonWith('branchA'))

    await click(buttonWith('返回'))
    await untilShown(() => buttonWith('Beta repo') !== undefined, 'the workspace rows again')
    await click(buttonWith('Beta repo'))
    await untilShown(() => buttonWith('新建工作区') !== undefined, 'the form for B')
    await click(buttonWith('新建工作区'))
    await untilShown(() => (container.textContent ?? '').includes('B 提交层'), 'the B baselines')

    const nameB = container.querySelector('[aria-label="新工作区名字"]')
    expect(nameB.value, 'B starts with its own empty name').toBe('')
    expect(container.textContent, 'B does not show A baselines').not.toContain('branchA')
    const currentB = buttons().find((button) => (button.textContent ?? '').includes('B 提交层'))
    expect(currentB.textContent, 'B defaults to its first baseline').toContain('当前')

    await click(buttonWith('创建并使用该工作区'))
    expect(container.textContent, 'the summary uses B defaults').toContain('自动命名 · B 提交层')
    await click(buttonWith('开始交接'))
    expect(picked.at(-1)?.createWorkspace, 'the submit carries B defaults').toEqual({ from: '@-' })
    act(() => root.unmount())
  })
})

describe('a delivery hint', () => {
  it('is gone once the operator switches back to a new session', async () => {
    const picked = []
    const request = {
      id: 'req-hint',
      task: 'hint task',
      inherited: { provider: 'deepseek', model: 'chat' },
      fallback: { provider: 'deepseek', model: 'chat' },
      defaultChoice: { kind: 'inherit' },
      origin: { id: 'origin', title: 'Origin repo', path: '/repo/a' },
      deliveryAvailable: true,
      review: { defaultRounds: 5 },
    }
    const ops = {
      pending: async () => ({ requests: [] }),
      choose: async (_requestId, choice) => {
        picked.push(choice)
        return { ok: true }
      },
      cancel: async () => ({ ok: true }),
      workspaces: async () => ({ ok: true, workspaces: [] }),
      createWorkspace: async () => ({ ok: true }),
      sessions: async () => ({
        ok: true,
        sessions: [
          {
            id: 's-1',
            title: 'Live one',
            updatedAt: 1,
            running: false,
            live: true,
            blank: false,
          },
        ],
      }),
      models: async () => ({ ok: true, groups: MODEL_GROUPS, failures: [] }),
    }
    const root = await mountPicker(request, ops)

    await click(buttonWith('投递'))
    await click(buttonWith('开始交接'))
    expect(container.textContent, 'the card asks for a delivery target').toContain(
      '先选一个要投递的会话',
    )

    await click(buttonWith('新建'))
    expect(container.textContent, 'the delivery hint is gone').not.toContain('先选一个要投递的会话')
    await click(buttonWith('开始交接'))
    expect(picked.at(-1), 'the new-session answer is what gets submitted').toMatchObject({
      kind: 'inherit',
    })
    act(() => root.unmount())
  })
})
