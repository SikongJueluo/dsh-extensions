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

function transientFailure(code = 'gateway/service-unavailable') {
  return {
    ok: false,
    error: Object.assign(new Error(`Active Service "sessionController" is unavailable (${code})`), {
      code,
    }),
  }
}

function stubCatalogFetch(snapshotValue) {
  const calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      calls.push({ url: String(url), init })
      if (String(url).endsWith('/snapshot')) {
        return { ok: true, status: 200, json: async () => snapshotValue }
      }
      return { ok: true, status: 204, json: async () => ({}) }
    }),
  )
  return calls
}

async function makeResolver(modelCatalog) {
  const root = new Context()
  const remoteListeners = new Map()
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
  return {
    plugin,
    root,
    remoteListeners,
    directory: root.get('modelDirectories').directoryFor('session-1'),
  }
}

it('retries once when the catalog provider is being rebuilt', async () => {
  const calls = stubCatalogFetch(snapshot)
  const modelCatalog = vi
    .fn()
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(catalogResult(catalog))
  const { directory, plugin } = await makeResolver(modelCatalog)
  const state = await directory.load()
  assert.equal(modelCatalog.mock.calls.length, 2)
  assert.equal(state.status, 'ready')
  assert.deepEqual(
    state.groups.map(({ id }) => id),
    ['deepseek-official'],
  )
  assert.equal(calls.filter((call) => call.url.endsWith('/diagnostics')).length, 0)
  await plugin.dispose()
})

it('stays idle, keeps the previous directory, and reports one diagnostic when the retry also fails', async () => {
  const calls = stubCatalogFetch(snapshot)
  const modelCatalog = vi
    .fn()
    .mockResolvedValueOnce(catalogResult(catalog))
    .mockResolvedValue(transientFailure())
  const { directory, plugin, remoteListeners } = await makeResolver(modelCatalog)
  await directory.load()
  assert.deepEqual(
    directory.store.getSnapshot().groups.map(({ id }) => id),
    ['deepseek-official'],
  )
  const reports = () => calls.filter((call) => call.url.endsWith('/diagnostics'))
  remoteListeners.get('llm/adapters-updated')()
  await vi.waitFor(() => {
    assert.equal(reports().length, 1)
  })
  assert.equal(modelCatalog.mock.calls.length, 3)
  const state = directory.store.getSnapshot()
  assert.equal(state.status, 'idle')
  assert.equal(state.error, null)
  assert.deepEqual(
    state.groups.map(({ id }) => id),
    ['deepseek-official'],
  )
  assert.equal(reports()[0].init.method, 'POST')
  const body = JSON.parse(reports()[0].init.body)
  assert.equal(body.event, 'catalog-load-failed')
  assert.equal(body.code, 'gateway/service-unavailable')
  assert.equal(body.attempt, 2)
  assert.equal(body.generation, 0)
  assert.equal(body.failures, 1)
  assert.match(body.at, /^\d{4}-\d{2}-\d{2}T/u)
  await plugin.dispose()
})

it('does not retry or report a non-transient catalog failure', async () => {
  const calls = stubCatalogFetch(snapshot)
  const modelCatalog = vi.fn().mockResolvedValue(transientFailure('gateway/cancelled'))
  const { directory, plugin } = await makeResolver(modelCatalog)
  await assert.rejects(directory.load())
  assert.equal(modelCatalog.mock.calls.length, 1)
  assert.equal(directory.store.getSnapshot().status, 'error')
  assert.equal(calls.filter((call) => call.url.endsWith('/diagnostics')).length, 0)
  await plugin.dispose()
})

it('resets the reported failure count after a successful read', async () => {
  const calls = stubCatalogFetch(snapshot)
  const modelCatalog = vi
    .fn()
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(catalogResult(catalog))
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(transientFailure())
  const { directory, plugin, remoteListeners } = await makeResolver(modelCatalog)
  await assert.rejects(directory.load())
  remoteListeners.get('llm/adapters-updated')()
  await vi.waitFor(() => {
    assert.equal(directory.store.getSnapshot().status, 'ready')
  })
  remoteListeners.get('llm/adapters-updated')()
  await vi.waitFor(() => {
    assert.equal(modelCatalog.mock.calls.length, 5)
  })
  const reports = calls.filter((call) => call.url.endsWith('/diagnostics'))
  assert.equal(reports.length, 2)
  assert.equal(JSON.parse(reports[0].init.body).failures, 1)
  assert.equal(JSON.parse(reports[1].init.body).failures, 1)
  await plugin.dispose()
})

it('neither retries nor reports a transient failure superseded by a refresh', async () => {
  const calls = stubCatalogFetch(snapshot)
  const stale = deferred()
  const modelCatalog = vi
    .fn()
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(catalogResult(catalog))
  const { directory, plugin, remoteListeners } = await makeResolver(modelCatalog)
  const staleLoad = directory.load()
  remoteListeners.get('llm/adapters-updated')()
  stale.resolve(transientFailure())
  await assert.rejects(staleLoad)
  assert.equal(modelCatalog.mock.calls.length, 2)
  assert.equal(calls.filter((call) => call.url.endsWith('/diagnostics')).length, 0)
  await vi.waitFor(() => {
    assert.equal(directory.store.getSnapshot().status, 'ready')
  })
  await plugin.dispose()
})

it('keeps the failure count when a superseded read later succeeds', async () => {
  const calls = stubCatalogFetch(snapshot)
  const stale = deferred()
  const modelCatalog = vi
    .fn()
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(transientFailure())
    .mockResolvedValueOnce(transientFailure())
  const { directory, plugin, remoteListeners } = await makeResolver(modelCatalog)
  const diagnostics = () => calls.filter((call) => call.url.endsWith('/diagnostics'))
  const staleLoad = directory.load()
  remoteListeners.get('llm/adapters-updated')()
  await vi.waitFor(() => {
    assert.equal(diagnostics().length, 1)
  })
  stale.resolve(catalogResult(catalog))
  await staleLoad
  remoteListeners.get('llm/adapters-updated')()
  await vi.waitFor(() => {
    assert.equal(diagnostics().length, 2)
  })
  assert.deepEqual(
    diagnostics().map((call) => JSON.parse(call.init.body).failures),
    [1, 2],
  )
  await plugin.dispose()
})

it('reports and warns exactly once per exhausted read', async () => {
  const calls = stubCatalogFetch(snapshot)
  const modelCatalog = vi.fn().mockResolvedValue(transientFailure())
  const { directory, plugin, root } = await makeResolver(modelCatalog)
  await assert.rejects(directory.load())
  assert.equal(calls.filter((call) => call.url.endsWith('/diagnostics')).length, 1)
  const warns = root.logger.buffer.filter(
    (message) => message.type === 'warn' && message.name === 'dsh-preset-kit',
  )
  assert.equal(warns.length, 1)
  await plugin.dispose()
})

it('keeps the read failure intact when the diagnostic report rejects', async () => {
  const modelCatalog = vi.fn().mockResolvedValue(transientFailure())
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      if (String(url).endsWith('/snapshot')) {
        return { ok: true, status: 200, json: async () => snapshot }
      }
      throw new Error('diagnostics offline')
    }),
  )
  const { directory, plugin } = await makeResolver(modelCatalog)
  await assert.rejects(directory.load(), (error) => error.code === 'gateway/service-unavailable')
  assert.equal(directory.store.getSnapshot().status, 'idle')
  assert.equal(directory.store.getSnapshot().error, null)
  await plugin.dispose()
})

it('does not wait for a diagnostic report that never settles', async () => {
  const modelCatalog = vi.fn().mockResolvedValue(transientFailure())
  vi.stubGlobal(
    'fetch',
    vi.fn((url) => {
      if (String(url).endsWith('/snapshot')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => snapshot })
      }
      return new Promise(() => {})
    }),
  )
  const { directory, plugin } = await makeResolver(modelCatalog)
  await assert.rejects(directory.load(), (error) => error.code === 'gateway/service-unavailable')
  await plugin.dispose()
})

it('keeps the last selected model across a connection reset', async () => {
  const directory = new ModelDirectory(
    { remote: { session: { selectModel: vi.fn() } } },
    makeBinding('reset-session', 'standard'),
    async () => catalog,
    async () => snapshot,
  )
  const loaded = await directory.load()
  assert.deepEqual(loaded.current, catalog.default)
  directory.resetConnected()
  const state = directory.store.getSnapshot()
  assert.deepEqual(state.current, catalog.default)
  assert.equal(state.status, 'idle')
  directory.dispose()
})
