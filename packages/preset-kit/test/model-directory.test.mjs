import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, it, vi } from 'vitest'
import { ModelDirectory, ModelDirectoryResolver } from '../src/client/model-directory.js'

const catalog = {
  default: { provider: 'deepseek-official', model: 'deepseek-chat' },
  routableProviders: ['deepseek-official', 'acp-antigravity'],
  groups: [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    },
    {
      id: 'acp-antigravity',
      name: 'Antigravity',
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
  ],
  failures: [],
}

const snapshot = {
  revision: 1,
  presets: {
    acp: { models: { allowProviders: ['acp-antigravity'], exclusive: true } },
    standard: { models: { allowProviders: ['deepseek-official', 'acp-antigravity'] } },
  },
  exclusiveProviders: { 'acp-antigravity': ['acp'] },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function catalogResult(value) {
  return { ok: true, value }
}

function makeCatalog(provider, model) {
  return {
    default: { provider, model },
    routableProviders: [provider],
    groups: [{ id: provider, name: provider, models: [{ id: model, name: model }] }],
    failures: [],
  }
}

function deferred() {
  let resolve
  const promise = new Promise((accept) => {
    resolve = accept
  })
  return { promise, resolve: (value) => resolve(value) }
}

function makeBinding(sessionId, presetId) {
  return {
    sessionId,
    session: {
      projections: {
        faceOf(name) {
          const value = name === 'agentPreset' ? presetId : { next: null, lastUsed: null }
          return { getSnapshot: () => value, subscribe: () => () => {} }
        },
      },
    },
  }
}

it('does not cache a catalog response superseded by a refresh', async () => {
  const refreshSnapshot = {
    revision: 1,
    presets: { standard: { models: { allowProviders: ['old-provider', 'new-provider'] } } },
    exclusiveProviders: {},
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => refreshSnapshot })),
  )
  const root = new Context()
  const remoteListeners = new Map()
  const oldCatalog = makeCatalog('old-provider', 'old-model')
  const newCatalog = makeCatalog('new-provider', 'new-model')
  const oldCatalogRequest = deferred()
  const newCatalogRequest = deferred()
  const modelCatalog = vi
    .fn()
    .mockReturnValueOnce(oldCatalogRequest.promise)
    .mockReturnValueOnce(newCatalogRequest.promise)
  const remote = {
    $on(event, listener) {
      remoteListeners.set(event, listener)
      return () => remoteListeners.delete(event)
    },
    session: { modelCatalog },
  }
  const sessionBinding = {
    sessionId: 'session-1',
    ctx: root.extend(),
    session: {
      projections: {
        faceOf(name) {
          const value = name === 'agentPreset' ? 'standard' : { next: null, lastUsed: null }
          return { getSnapshot: () => value, subscribe: () => () => {} }
        },
      },
    },
  }
  const plugin = await root.plugin(async (ctx) => {
    ctx.provide('sessions', { binding: () => sessionBinding })
    ctx.provide('remote', remote)
    ctx.provide('remote.session', remote.session)
    await ctx.plugin(ModelDirectoryResolver)
  })
  const resolver = root.get('modelDirectories')
  const directory = resolver.directoryFor('session-1')
  const staleLoad = directory.load()
  remoteListeners.get('llm/adapters-updated')()
  const currentLoad = directory.load()
  assert.equal(modelCatalog.mock.calls.length, 2)
  newCatalogRequest.resolve(catalogResult(newCatalog))
  assert.deepEqual(
    (await currentLoad).groups.map(({ id }) => id),
    ['new-provider'],
  )
  oldCatalogRequest.resolve(catalogResult(oldCatalog))
  await staleLoad
  assert.deepEqual(
    (await directory.load()).groups.map(({ id }) => id),
    ['new-provider'],
  )
  assert.equal(modelCatalog.mock.calls.length, 2)
  await plugin.dispose()
})

it('filters exclusive providers by preset and routes selection through the matching channel', async () => {
  const nativeSelect = vi.fn(async ({ provider, model }) => ({
    ok: true,
    value: { selected: { provider, model } },
  }))
  const context = { remote: { session: { selectModel: nativeSelect } } }
  const acpDirectory = new ModelDirectory(
    context,
    makeBinding('acp-session', 'acp'),
    async () => catalog,
    async () => snapshot,
  )
  const standardDirectory = new ModelDirectory(
    context,
    makeBinding('standard-session', 'standard'),
    async () => catalog,
    async () => snapshot,
  )

  assert.deepEqual(
    (await acpDirectory.load()).groups.map(({ id }) => id),
    ['acp-antigravity'],
  )
  assert.deepEqual(
    (await standardDirectory.load()).groups.map(({ id }) => id),
    ['deepseek-official'],
  )

  const fetch = vi.fn(async (_url, init) => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      selected: JSON.parse(init.body),
    }),
  }))
  vi.stubGlobal('fetch', fetch)
  await acpDirectory.select({ provider: 'acp-antigravity', model: 'gemini-4-neon' })
  assert.equal(fetch.mock.calls[0][0], '/dsh-preset-kit/select-model')
  assert.deepEqual(JSON.parse(fetch.mock.calls[0][1].body), {
    sessionId: 'acp-session',
    provider: 'acp-antigravity',
    model: 'gemini-4-neon',
  })
  assert.equal(nativeSelect.mock.calls.length, 0)
  await assert.rejects(
    standardDirectory.select({ provider: 'acp-antigravity', model: 'gemini-4-neon' }),
    /exclusive to presets: acp/u,
  )
  assert.equal(nativeSelect.mock.calls.length, 0)

  assert.deepEqual(
    await standardDirectory.selectEffective({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }),
    { provider: 'deepseek-official', model: 'deepseek-chat' },
  )
  assert.deepEqual(nativeSelect.mock.calls[0][0], {
    sessionId: 'standard-session',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })
  assert.equal(
    await standardDirectory.select({ provider: 'deepseek-official', model: 'deepseek-chat' }),
    undefined,
  )
})
