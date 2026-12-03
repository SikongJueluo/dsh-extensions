import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecentDialogController } from '../src/client/recent-models.js'
import { createRecentServices } from '../src/client/recent-services.js'
import { deferred, recentAccessFixture } from './recent-fixtures.js'

const model = {
  provider: 'provider-a',
  model: 'model-a',
  usedAt: 1,
  providerName: 'Provider A',
  modelName: 'Model A',
}
const catalog = {
  ok: true,
  value: {
    groups: [
      {
        id: model.provider,
        name: model.providerName,
        models: [
          {
            id: model.model,
            name: model.modelName,
            reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] },
          },
        ],
      },
    ],
  },
}

function requireLease(fixture: ReturnType<typeof recentAccessFixture>) {
  const lease = fixture.access.getSnapshot()
  if (lease === null) throw new Error('expected active access')
  return lease
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Recent access lifecycle', () => {
  it('requires both permissions and a connected generation, disposing every subscription', () => {
    const fixture = recentAccessFixture()
    expect(fixture.access.getSnapshot()).toBeNull()
    fixture.catalog.set(true)
    expect(fixture.access.getSnapshot()).toBeNull()
    fixture.connect(undefined)
    fixture.selection.set(true)
    expect(fixture.access.getSnapshot()).toBeNull()
    fixture.connect(2)
    const lease = requireLease(fixture)
    fixture.access.dispose()
    expect(lease.signal.aborted).toBe(true)
    expect(fixture.catalog.observersCount).toBe(0)
    expect(fixture.selection.observersCount).toBe(0)
    expect(fixture.connectionObservers.size).toBe(0)
  })

  it.each(['catalog', 'selection'] as const)(
    'closes the dialog synchronously when %s access is revoked',
    (permission) => {
      const fixture = recentAccessFixture()
      fixture.grant()
      const lease = requireLease(fixture)
      const controller = createRecentDialogController()
      controller.open({
        sessionId: 'session-1',
        signal: lease.signal,
        models: [model],
        refreshFailure: undefined,
      })
      fixture[permission].set(false)
      expect(lease.signal.aborted).toBe(true)
      expect(controller.getSnapshot()).toBeNull()
      fixture[permission].set(true)
      expect(requireLease(fixture).signal).not.toBe(lease.signal)
      fixture.access.dispose()
    },
  )

  it.each([undefined, 2])(
    'invalidates an open dialog on generation change to %s even when permission snapshots remain allowed',
    (generation) => {
      const fixture = recentAccessFixture()
      fixture.grant()
      const lease = requireLease(fixture)
      const controller = createRecentDialogController()
      controller.open({
        sessionId: 'session-1',
        signal: lease.signal,
        models: [model],
        refreshFailure: undefined,
      })
      fixture.connect(generation)
      expect(lease.signal.aborted).toBe(true)
      expect(controller.getSnapshot()).toBeNull()
      fixture.connect(3)
      expect(requireLease(fixture).signal).not.toBe(lease.signal)
      fixture.access.dispose()
    },
  )

  it('does not send any RPC for an invalidated action', async () => {
    const fixture = recentAccessFixture()
    fixture.grant()
    const lease = requireLease(fixture)
    fixture.connect(undefined)
    const remote = { modelCatalog: vi.fn(), selectModel: vi.fn() }
    const services = createRecentServices(remote)
    await expect(services.load('session-1', lease.signal)).rejects.toThrow()
    await expect(services.select('session-1', model, 'unavailable', lease.signal)).rejects.toThrow()
    expect(remote.modelCatalog).not.toHaveBeenCalled()
    expect(remote.selectModel).not.toHaveBeenCalled()
    fixture.access.dispose()
  })

  it.each(['revoke', 'disconnect', 'replace'] as const)(
    'does not continue a pending selection after %s, even after recovery',
    async (change) => {
      const fixture = recentAccessFixture()
      fixture.grant()
      const lease = requireLease(fixture)
      const pending = deferred<unknown>()
      const remote = { modelCatalog: vi.fn(() => pending.promise), selectModel: vi.fn() }
      const selecting = createRecentServices(remote).select(
        'session-1',
        model,
        'unavailable',
        lease.signal,
      )
      const rejected = expect(selecting).rejects.toThrow()
      if (change === 'revoke') {
        fixture.selection.set(false)
        fixture.selection.set(true)
      } else {
        fixture.connect(change === 'replace' ? 2 : undefined)
        fixture.connect(3)
      }
      pending.resolve(catalog)
      await rejected
      expect(remote.selectModel).not.toHaveBeenCalled()
      fixture.access.dispose()
    },
  )

  it('does not fetch history after a pending catalog response crosses a disconnect', async () => {
    const fixture = recentAccessFixture()
    fixture.grant()
    const lease = requireLease(fixture)
    const pending = deferred<unknown>()
    const fetchHistory = vi.spyOn(globalThis, 'fetch')
    const remote = { modelCatalog: () => pending.promise, selectModel: vi.fn() }
    const rejected = expect(
      createRecentServices(remote).load('session-1', lease.signal),
    ).rejects.toThrow()
    fixture.connect(undefined)
    fixture.connect(2)
    pending.resolve(catalog)
    await rejected
    expect(fetchHistory).not.toHaveBeenCalled()
    fixture.access.dispose()
  })

  it('filters exclusive recent models and routes allowed selections through model directories', async () => {
    const recentModel = { provider: model.provider, model: model.model, usedAt: model.usedAt }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ models: [recentModel] }) })),
    )
    const remote = {
      modelCatalog: vi.fn(async () => catalog),
      selectModel: vi.fn(async () => ({ ok: true })),
    }
    const directory = {
      load: vi.fn(async () => ({ groups: [] as readonly { id: string }[] })),
      select: vi.fn(async () => {}),
    }
    const services = createRecentServices(remote, () => directory)
    const signal = new AbortController().signal

    expect(await services.load('session-1', signal)).toEqual([])
    await expect(services.select('session-1', model, 'unavailable', signal)).rejects.toThrow(
      'unavailable',
    )
    expect(remote.selectModel).not.toHaveBeenCalled()

    directory.load.mockResolvedValue({ groups: [{ id: model.provider }] })
    expect(await services.load('session-1', signal)).toHaveLength(1)
    await services.select('session-1', model, 'unavailable', signal)
    expect(directory.select).toHaveBeenCalledWith({
      provider: model.provider,
      model: model.model,
      reasoningEffort: 'high',
    })
    expect(remote.selectModel).not.toHaveBeenCalled()
  })

  it('surfaces returned native directory selection failures when preset-kit is absent', async () => {
    const remote = {
      modelCatalog: vi.fn(async () => catalog),
      selectModel: vi.fn(async () => ({ ok: true })),
    }
    const directory = {
      load: vi.fn(async () => ({ groups: [{ id: model.provider }] })),
      select: vi.fn(async () => ({
        ok: false,
        error: { code: 'session/writer-held', message: 'session writer is held' },
      })),
    }
    const services = createRecentServices(remote, () => directory)

    await expect(
      services.select('session-1', model, 'unavailable', new AbortController().signal),
    ).rejects.toThrow(/session\/writer-held/u)
    expect(remote.selectModel).not.toHaveBeenCalled()
  })

  it('selects with the current catalog default effort instead of the previously displayed effort', async () => {
    const remote = {
      modelCatalog: vi.fn(async () => catalog),
      selectModel: vi.fn(async () => ({ ok: true })),
    }
    await createRecentServices(remote).select(
      'session-1',
      { ...model, defaultEffort: { id: 'low', name: 'Low' } },
      'unavailable',
      new AbortController().signal,
    )
    expect(remote.selectModel).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: model.provider,
      model: model.model,
      reasoningEffort: 'high',
    })
  })
})
