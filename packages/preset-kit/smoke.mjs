import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import presetKitPlugin from './lib/index.js'

const registrations = new Map()
const routes = []
const agents = new Map()
const root = new Context()
root.provide('agentPresets', {
  async register(definition) {
    registrations.set(definition.id, definition)
    return async () => registrations.delete(definition.id)
  },
  composedPreset: (agentCtx) => agentCtx.preset,
})
root.provide('agents', { get: (id) => agents.get(String(id)) })
root.provide('sessionQuery', {
  async observeSession() {
    return {
      projections: { values: { modelSelection: { next: null, lastUsed: null } } },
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
await root.plugin(presetKitPlugin, { policies: {} })

const owner = await root.plugin(async (ctx) => {
  await ctx.inject(['presetKit'], async (scope) => {
    await scope.presetKit.definePreset({
      id: 'acp',
      name: 'Antigravity (ACP)',
      plugins: [],
      policy: {
        models: {
          allowProviders: ['acp-antigravity'],
          exclusive: true,
          default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
        },
      },
    })
  })
})
const kit = root.presetKit
assert.equal(registrations.has('acp'), true)
assert.deepEqual(kit.snapshot().exclusiveProviders, { 'acp-antigravity': ['acp'] })
assert.deepEqual(kit.checkModel('acp', { provider: 'deepseek-official', model: 'deepseek-chat' }), {
  allowed: false,
  reason: 'Preset "acp" only allows providers: acp-antigravity',
})

const session = {
  id: 'acp-smoke',
  deriveMessages: () => [],
  ownEvents: () => [],
}
const agentCtx = root.extend({ preset: 'acp' })
const agent = {
  id: session.id,
  session,
  ctx: agentCtx,
  model: {
    select(selection) {
      this.selection = selection
    },
  },
}
agents.set(session.id, agent)
await root.serial('agent/created', { agent, source: 'startup' })
assert.deepEqual(agent.model.selection, {
  provider: 'acp-antigravity',
  model: 'gemini-4-neon',
})

const route = routes.find(({ path }) => path === '/dsh-preset-kit')
assert.ok(route)
const response = {
  status: 0,
  body: '',
  writeHead(status) {
    this.status = status
  },
  end(body) {
    this.body = body ?? ''
  },
}
await route.handler(
  {
    method: 'POST',
    url: '/dsh-preset-kit/select-model',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(
        JSON.stringify({
          sessionId: session.id,
          provider: 'acp-antigravity',
          model: 'gemini-4-neon',
        }),
      )
    },
  },
  response,
)
assert.equal(response.status, 200)
assert.deepEqual(JSON.parse(response.body), {
  ok: true,
  selected: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
})
assert.deepEqual(agent.model.selection, {
  provider: 'acp-antigravity',
  model: 'gemini-4-neon',
})

await owner.dispose()
assert.equal(registrations.has('acp'), false)
assert.deepEqual(kit.policyFor('acp'), {})
console.log(
  'dsh-preset-kit smoke: registration, model policy, startup default, and isolated select-model passed',
)
