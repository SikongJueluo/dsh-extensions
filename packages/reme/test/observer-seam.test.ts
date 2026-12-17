import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ObserverProject, ObserverQuery } from '../src/observer/contract.js'
import { buildSnapshot, type ObserverSource } from '../src/observer/snapshot.js'
import { ReMeClient } from '../src/reme/client.js'

const PROJECT: ObserverProject = { key: 'repo:/work/project', label: 'project' }

const QUERY: ObserverQuery = {
  project: null,
  asOf: '2026-12-17T02:30:00.000Z',
  timeZone: 'Asia/Shanghai',
}

const STATUS = {
  success: true,
  answer: {
    observer: {
      configured: true,
      enabled: true,
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      started_at: '2026-12-13T09:00:00+08:00',
      pending_events: 0,
      unowned_events: 0,
      processed_events: 3,
      episodes: 1,
      blocked_batches: 0,
    },
  },
  metadata: {},
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function stubFetch(reply: (url: string) => Response): void {
  vi.stubGlobal('fetch', async (input: string) => reply(input))
}

function sourceOf(client: ReMeClient): ObserverSource {
  return {
    readStatus: () => client.observerStatus({ timeoutMs: 500 }),
    readUsage: (request) =>
      client.observerUsage(
        {
          project: request.project,
          since: request.since,
          until: request.until,
          ...(request.task === undefined ? {} : { task: request.task }),
        },
        { timeoutMs: 500 },
      ),
  }
}

function snapshotOf(): Promise<Awaited<ReturnType<typeof buildSnapshot>>> {
  const client = new ReMeClient('http://reme.test')
  return buildSnapshot({ source: sourceOf(client), projects: [PROJECT], query: QUERY })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('observer read seam', () => {
  it('reports a missing endpoint when a 404 body also carries an error text', async () => {
    stubFetch(() => json({ error: 'Not Found' }, 404))
    const snapshot = await snapshotOf()
    expect(snapshot.status).toEqual({ ok: false, code: 'missing-endpoint' })
    expect(snapshot.usage).toEqual({ ok: false, code: 'missing-endpoint' })
  })

  it('reports a forbidden answer as refused instead of unreachable', async () => {
    stubFetch((url) =>
      url.endsWith('/observer_status') ? json(STATUS) : json({ error: 'token rejected' }, 403),
    )
    const snapshot = await snapshotOf()
    expect(snapshot.usage).toEqual({ ok: false, code: 'refused' })
  })

  it('keeps a refused job distinct from an HTTP failure', async () => {
    stubFetch((url) =>
      url.endsWith('/observer_status')
        ? json({ success: false, error: 'no model is configured' })
        : json(STATUS),
    )
    const snapshot = await snapshotOf()
    expect(snapshot.status).toEqual({ ok: false, code: 'refused' })
  })

  it('reports a server error as unreachable', async () => {
    stubFetch((url) =>
      url.endsWith('/observer_status') ? json(STATUS) : json({ error: 'boom' }, 500),
    )
    const snapshot = await snapshotOf()
    expect(snapshot.usage).toEqual({ ok: false, code: 'unreachable' })
  })

  it('reports an unreadable answer as malformed', async () => {
    stubFetch((url) =>
      url.endsWith('/observer_status')
        ? json(STATUS)
        : new Response('not json', { headers: { 'content-type': 'application/json' } }),
    )
    const snapshot = await snapshotOf()
    expect(snapshot.usage).toEqual({ ok: false, code: 'malformed' })
  })
})
