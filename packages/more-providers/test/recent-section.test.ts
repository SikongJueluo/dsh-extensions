import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecentModelSection } from '../src/client/recent-section.js'
import { createRecentServices } from '../src/client/recent-services.js'
import { recentAccessFixture } from './recent-fixtures.js'

const abort = (): AbortSignal => new AbortController().signal

const refs: { provider: string; model: string }[] = [
  { provider: 'provider-b', model: 'shared-name' },
  { provider: 'provider-a', model: 'shared-name' },
]

const history = {
  models: [
    { provider: 'provider-b', model: 'shared-name', usedAt: 20 },
    { provider: 'provider-a', model: 'shared-name', usedAt: 10 },
  ],
}

function remote() {
  return {
    modelCatalog: async (): Promise<unknown> => ({ ok: true, value: { groups: [] } }),
    selectModel: async (): Promise<unknown> => ({ ok: true }),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Recent model section', () => {
  it('returns no refs and skips history until catalog and selection access are granted', async () => {
    const fixture = recentAccessFixture()
    const loadRefs = vi.fn(async () => refs)
    const section = createRecentModelSection({
      title: () => 'Recent models',
      refs: loadRefs,
      accessForSession: () => fixture.access,
    })
    const invalidate = vi.fn<() => void>()
    const unsubscribe = section.subscribe?.('session-1', invalidate)

    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual([])
    expect(loadRefs).not.toHaveBeenCalled()

    fixture.grant()
    expect(invalidate).toHaveBeenCalledTimes(1)
    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual(refs)
    expect(loadRefs).toHaveBeenCalledTimes(1)

    unsubscribe?.()
    fixture.access.dispose()
  })

  it('aborts an in-flight history fetch and rejects its stale result when access is lost', async () => {
    const fixture = recentAccessFixture()
    fixture.grant()
    const loadRefs = vi.fn(
      (signal: AbortSignal) =>
        new Promise<readonly { provider: string; model: string }[]>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('history fetch aborted')), {
            once: true,
          })
        }),
    )
    const section = createRecentModelSection({
      title: () => 'Recent models',
      refs: loadRefs,
      accessForSession: () => fixture.access,
    })

    const loading = section.load({ sessionId: 'session-1', signal: abort() })
    const [signal] = loadRefs.mock.calls[0] ?? []
    fixture.connect(undefined)
    expect(signal?.aborted).toBe(true)
    await expect(loading).rejects.toThrow('history fetch aborted')
    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual([])

    fixture.access.dispose()
  })

  it('invalidates the section when the connection generation is replaced', async () => {
    const fixture = recentAccessFixture()
    fixture.grant()
    const invalidate = vi.fn<() => void>()
    const section = createRecentModelSection({
      title: () => 'Recent models',
      refs: async () => refs,
      accessForSession: () => fixture.access,
    })
    section.subscribe?.('session-1', invalidate)

    fixture.connect(2)
    expect(invalidate).toHaveBeenCalledTimes(1)
    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual(refs)

    fixture.access.dispose()
  })

  it('cancels the real history fetch and rejects its stale result when access is revoked', async () => {
    const fixture = recentAccessFixture()
    fixture.grant()
    const signals: AbortSignal[] = []
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) throw new Error('expected an abort signal')
      signals.push(signal)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('history fetch aborted')), {
          once: true,
        })
      })
    })
    const section = createRecentModelSection({
      title: () => 'Recent models',
      refs: (signal) => createRecentServices(remote()).refs(signal),
      accessForSession: () => fixture.access,
    })

    const loading = section.load({ sessionId: 'session-1', signal: abort() })
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    fixture.catalog.set(false)
    expect(signals[0]?.aborted).toBe(true)
    await expect(loading).rejects.toThrow('history fetch aborted')
    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual([])

    fixture.access.dispose()
  })

  it('reloads fresh history after access is revoked and granted again', async () => {
    const fixture = recentAccessFixture()
    fixture.grant()
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify(history))
    })
    const section = createRecentModelSection({
      title: () => 'Recent models',
      refs: (signal) => createRecentServices(remote()).refs(signal),
      accessForSession: () => fixture.access,
    })

    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual(refs)
    fixture.catalog.set(false)
    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual([])
    fixture.catalog.set(true)
    await expect(section.load({ sessionId: 'session-1', signal: abort() })).resolves.toEqual(refs)
    expect(urls).toHaveLength(2)

    fixture.access.dispose()
  })
})

describe('Recent refs', () => {
  it('reads the history route only, keeping host order for repeated model names', async () => {
    const urls: string[] = []
    const catalog = vi.fn(async () => ({ ok: true, value: { groups: [] } }))
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify(history))
    })
    const services = createRecentServices({ ...remote(), modelCatalog: catalog })

    await expect(services.refs(abort())).resolves.toEqual(refs)
    expect(urls).toEqual(['/dsh-more-providers/recent-models'])
    expect(catalog).not.toHaveBeenCalled()
  })
})
