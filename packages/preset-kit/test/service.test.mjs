import assert from 'node:assert/strict'
import { it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import presetKitPlugin from '../src/index.js'

function makeHost(config = {}) {
  const registrations = new Map()
  const routes = []
  const selected = new Map()
  const agents = new Map()
  const modelSelections = new Map()
  const presets = {
    async register(definition) {
      if (registrations.has(definition.id)) throw new Error(`duplicate preset ${definition.id}`)
      registrations.set(definition.id, definition)
      return async () => registrations.delete(definition.id)
    },
    composedPreset(agentCtx) {
      return agentCtx.preset
    },
  }
  const root = new Context()
  root.provide('agentPresets', presets)
  root.provide('agents', { get: (id) => agents.get(String(id)) })
  root.provide('sessionQuery', {
    async observeSession(id) {
      return {
        projections: {
          values: {
            modelSelection: modelSelections.get(String(id)) ?? { next: null, lastUsed: null },
          },
        },
        [Symbol.dispose]() {},
      }
    },
  })
  root.provide('connection', { requestRejection: () => undefined })
  root.provide('llm', { resolveCallConfig: async (selection) => selection })
  root.provide('webServer', {
    register(route) {
      routes.push(route)
      return () => {}
    },
  })
  return {
    root,
    registrations,
    routes,
    selected,
    agents,
    modelSelections,
    async mount() {
      await root.plugin(presetKitPlugin, config)
      return root.presetKit
    },
  }
}

function makeAgent(root, id, preset, { messages = [], events = [] } = {}) {
  const session = {
    id,
    deriveMessages: () => messages,
    ownEvents: () => events,
  }
  const agentCtx = root.extend({ preset })
  const agent = {
    id,
    session,
    ctx: agentCtx,
    model: {
      current: () => undefined,
      select: (selection) => {
        agent.model.selection = selection
      },
    },
  }
  return agent
}

function request(url, method, body) {
  return {
    method,
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body ?? {}))
    },
  }
}

function response() {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

it('definePreset registers policy, rejects duplicate ids, and unloads with its caller fiber', async () => {
  const host = makeHost()
  const kit = await host.mount()
  const owner = await host.root.plugin(async (ctx) => {
    await ctx.inject(['presetKit'], async (scope) => {
      await scope.presetKit.definePreset({
        id: 'acp',
        name: 'ACP',
        plugins: [],
        policy: { models: { allowProviders: ['acp-antigravity'], exclusive: true } },
      })
    })
  })
  assert.equal(host.registrations.has('acp'), true)
  assert.equal(kit.policyFor('acp').models?.exclusive, true)
  await assert.rejects(kit.definePreset({ id: 'acp', plugins: [], policy: {} }), /already defined/u)
  await owner.dispose()
  assert.equal(host.registrations.has('acp'), false)
  assert.deepEqual(kit.policyFor('acp'), {})
})

it('rolls back policy state when the native preset registry rejects registration', async () => {
  const host = makeHost()
  const kit = await host.mount()
  host.registrations.set('personal', { id: 'personal' })

  await assert.rejects(
    kit.definePreset({
      id: 'personal',
      plugins: [],
      policy: { models: { allowProviders: ['acp-antigravity'], exclusive: true } },
    }),
    /duplicate preset personal/u,
  )
  assert.deepEqual(kit.policyFor('personal'), {})
  assert.deepEqual(kit.snapshot().exclusiveProviders, {})

  host.registrations.delete('personal')
  const dispose = await kit.definePreset({
    id: 'personal',
    plugins: [],
    policy: { models: { allowProviders: ['acp-antigravity'], exclusive: true } },
  })
  assert.equal(host.registrations.has('personal'), true)
  await dispose()
  assert.deepEqual(kit.policyFor('personal'), {})
})

it('snapshot route includes resolved policy and exclusive-provider reverse index', async () => {
  const host = makeHost({ policies: { acp: { features: { handoffDefaultPreset: 'personal' } } } })
  const kit = await host.mount()
  kit.registerPolicy('acp', {
    models: { allowProviders: ['acp-antigravity'], exclusive: true },
  })
  const route = host.routes.find((entry) => entry.path === '/dsh-preset-kit')
  assert.ok(route)
  const res = response()
  await route.handler(request('/dsh-preset-kit/snapshot', 'GET'), res)
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    revision: 1,
    presets: {
      acp: {
        models: { allowProviders: ['acp-antigravity'], exclusive: true },
        features: { handoffDefaultPreset: 'personal' },
      },
    },
    exclusiveProviders: { 'acp-antigravity': ['acp'] },
  })
})

it('blank startup selects the policy default, while resumed or nonblank sessions retain their model', async () => {
  const host = makeHost()
  const kit = await host.mount()
  kit.registerPolicy('acp', {
    models: {
      allowProviders: ['acp-antigravity'],
      exclusive: true,
      default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
    },
  })
  const blank = makeAgent(host.root, 'blank', 'acp')
  await host.root.serial('agent/created', { agent: blank, source: 'startup' })
  assert.deepEqual(blank.model.selection, {
    provider: 'acp-antigravity',
    model: 'gemini-4-neon',
  })
  const resumed = makeAgent(host.root, 'resumed', 'acp')
  await host.root.serial('agent/created', { agent: resumed, source: 'resume' })
  assert.equal(resumed.model.selection, undefined)
  const nonblank = makeAgent(host.root, 'nonblank', 'acp', { messages: [{ role: 'user' }] })
  await host.root.serial('agent/created', { agent: nonblank, source: 'startup' })
  assert.equal(nonblank.model.selection, undefined)
  const selected = makeAgent(host.root, 'selected', 'acp')
  host.modelSelections.set('selected', {
    next: { provider: 'deepseek-official', model: 'deepseek-chat' },
    lastUsed: null,
  })
  await host.root.serial('agent/created', { agent: selected, source: 'startup' })
  assert.equal(selected.model.selection, undefined)
})

it('pre-step rejects routes outside either side of the exclusive boundary', async () => {
  const host = makeHost()
  const kit = await host.mount()
  kit.registerPolicy('acp', {
    models: { allowProviders: ['acp-antigravity'], exclusive: true },
  })
  const acp = makeAgent(host.root, 'acp-session', 'acp')
  const ordinary = makeAgent(host.root, 'ordinary-session', 'standard')
  const decision = (agent, provider) =>
    host.root.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider, model: 'model' },
      },
      async () => ({ kind: 'enter', messages: [] }),
    )
  assert.equal((await decision(acp, 'deepseek-official')).kind, 'reject')
  assert.equal((await decision(ordinary, 'acp-antigravity')).kind, 'reject')
  assert.equal((await decision(acp, 'acp-antigravity')).kind, 'enter')
})

it('exclusive select-model route updates only the session Agent selection', async () => {
  const host = makeHost()
  const kit = await host.mount()
  kit.registerPolicy('acp', {
    models: { allowProviders: ['acp-antigravity'], exclusive: true },
  })
  const agent = makeAgent(host.root, 'acp-select', 'acp')
  host.agents.set('acp-select', agent)
  let savedGlobalDefault = 0
  host.root.provide('agentDefaultModel', {
    saveSelection: async () => {
      savedGlobalDefault += 1
    },
  })
  const route = host.routes.find((entry) => entry.path === '/dsh-preset-kit')
  assert.ok(route)
  const res = response()
  await route.handler(
    request('/dsh-preset-kit/select-model', 'POST', {
      sessionId: 'acp-select',
      provider: 'acp-antigravity',
      model: 'gemini-4-neon',
    }),
    res,
  )
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    selected: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
  })
  assert.deepEqual(agent.model.selection, { provider: 'acp-antigravity', model: 'gemini-4-neon' })
  assert.equal(savedGlobalDefault, 0)
})
