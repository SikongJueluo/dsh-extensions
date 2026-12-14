import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReMeClient, type ReMeOutcome, type ReMeScopedSearch } from '../src/reme/client.js'

interface Call {
  readonly url: string
  readonly body: unknown
  readonly signal: AbortSignal | null
  readonly headers: Record<string, string>
}

const CWD = '/home/me/formem/packages/reme'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function stubFetch(reply: (call: Call) => Promise<Response>): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(init?.headers ?? {})) {
      if (typeof value === 'string') headers[key.toLowerCase()] = value
    }
    const call: Call = {
      url: input,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init?.signal ?? null,
      headers,
    }
    calls.push(call)
    return reply(call)
  })
  return calls
}

function options(timeoutMs = 500): { timeoutMs: number } {
  return { timeoutMs }
}

function scopeReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    applied: true,
    cwd: CWD,
    owner: 'repo:/home/me/formem',
    episodes: 2,
    included: 1,
    ...overrides,
  }
}

function searchBody(results: unknown, scope: Record<string, unknown> = scopeReceipt()): unknown {
  return { success: true, answer: 'rendered', metadata: { results, scope } }
}

function search(): Promise<ReMeOutcome<ReMeScopedSearch>> {
  return new ReMeClient('http://127.0.0.1:2333').searchScoped('query', 3, 0.25, CWD, options())
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ReMeClient.searchScoped', () => {
  it('posts the scoped job with the session directory and maps hits', async () => {
    const calls = stubFetch(async () =>
      jsonResponse(
        searchBody([
          {
            text: 'body text',
            path: 'digest/wiki/note.md',
            start_line: 5,
            end_line: 7,
            scores: { keyword: 0.9, score: 0.87 },
          },
        ]),
      ),
    )
    const outcome = await search()
    expect(outcome).toEqual({
      ok: true,
      value: {
        answer: 'rendered',
        hits: [
          { text: 'body text', path: 'digest/wiki/note.md', startLine: 5, endLine: 7, score: 0.87 },
        ],
        scope: { owner: 'repo:/home/me/formem' },
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://127.0.0.1:2333/search_scoped')
    expect(calls[0]?.body).toEqual({ query: 'query', limit: 3, min_score: 0.25, cwd: CWD })
  })

  it('accepts a genuinely empty result set', async () => {
    stubFetch(async () => jsonResponse(searchBody([])))
    expect(await search()).toEqual({
      ok: true,
      value: { answer: 'rendered', hits: [], scope: { owner: 'repo:/home/me/formem' } },
    })
  })

  it('accepts an unknown owner when the service confirms the scope applied', async () => {
    stubFetch(async () => jsonResponse(searchBody([], scopeReceipt({ cwd: '', owner: null }))))
    const outcome = await new ReMeClient('http://127.0.0.1:2333').searchScoped(
      'q',
      5,
      0,
      '',
      options(),
    )
    expect(outcome).toEqual({
      ok: true,
      value: { answer: 'rendered', hits: [], scope: { owner: null } },
    })
  })

  it('keeps valid hits and drops broken ones', async () => {
    stubFetch(async () =>
      jsonResponse(
        searchBody([
          { text: 'good', path: 'a.md', start_line: 1, end_line: 2, scores: { score: 0.4 } },
          { text: '', path: 'b.md', start_line: 1, end_line: 2 },
          { text: 'no lines', path: 'c.md' },
          'nope',
        ]),
      ),
    )
    const outcome = await search()
    expect(outcome.ok ? outcome.value.hits.map((hit) => hit.path) : []).toEqual(['a.md'])
  })

  it('rejects line numbers that are not 1-based or not ordered', async () => {
    stubFetch(async () =>
      jsonResponse(
        searchBody([
          { text: 'zero', path: 'a.md', start_line: 0, end_line: 3 },
          { text: 'negative', path: 'b.md', start_line: -1, end_line: 3 },
          { text: 'float', path: 'c.md', start_line: 1.5, end_line: 3 },
          { text: 'reversed', path: 'd.md', start_line: 4, end_line: 2 },
          { text: 'blank path', path: '   ', start_line: 1, end_line: 2 },
        ]),
      ),
    )
    expect(await search()).toEqual({ ok: false, error: 'malformed search payload' })
  })

  it('reports a payload where every hit is broken', async () => {
    stubFetch(async () => jsonResponse(searchBody([{ text: 'x', path: 'a.md' }, 'nope'])))
    expect(await search()).toEqual({ ok: false, error: 'malformed search payload' })
  })

  it('reports a payload without the results array', async () => {
    stubFetch(async () =>
      jsonResponse({ success: true, answer: 'rendered', metadata: { scope: scopeReceipt() } }),
    )
    expect(await search()).toEqual({ ok: false, error: 'malformed search payload' })
  })

  it('refuses hits the service did not confirm it scoped', async () => {
    stubFetch(async () =>
      jsonResponse({ success: true, answer: 'rendered', metadata: { results: [] } }),
    )
    expect(await search()).toEqual({
      ok: false,
      error: 'the service did not confirm project-scoped recall',
    })
  })

  it('refuses a receipt that echoes a different directory', async () => {
    stubFetch(async () => jsonResponse(searchBody([], scopeReceipt({ cwd: '/elsewhere' }))))
    expect(await search()).toEqual({
      ok: false,
      error: 'the service did not confirm project-scoped recall',
    })
  })

  it('refuses a receipt that says the scope was not applied', async () => {
    stubFetch(async () => jsonResponse(searchBody([], scopeReceipt({ applied: false }))))
    expect(await search()).toEqual({
      ok: false,
      error: 'the service did not confirm project-scoped recall',
    })
  })

  it('refuses an owner of an unexpected type', async () => {
    stubFetch(async () => jsonResponse(searchBody([], scopeReceipt({ owner: 42 }))))
    expect(await search()).toEqual({
      ok: false,
      error: 'the service did not confirm project-scoped recall',
    })
  })

  it('reports a refused envelope', async () => {
    stubFetch(async () => jsonResponse({ success: false, error: 'workspace missing' }))
    expect(await search()).toEqual({ ok: false, error: 'workspace missing' })
  })

  it('reports a transport status when the body is not JSON', async () => {
    stubFetch(async () => new Response('bad gateway', { status: 502 }))
    expect(await search()).toEqual({ ok: false, error: 'HTTP 502' })
  })

  it('reports a service that has no scoped job', async () => {
    stubFetch(async () => jsonResponse({ detail: 'Not Found' }, 404))
    expect(await search()).toEqual({ ok: false, error: 'HTTP 404' })
  })

  it('strips credentials out of error text', async () => {
    stubFetch(async () =>
      jsonResponse({ success: false, error: 'connect http://user:secret@host:2333' }),
    )
    const outcome = await search()
    expect(outcome.ok ? '' : outcome.error).not.toContain('secret')
  })

  it('gives up at the latency budget', async () => {
    stubFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.signal?.addEventListener('abort', () => {
            reject(new Error('aborted by timeout'))
          })
        }),
    )
    const outcome = await new ReMeClient('http://127.0.0.1:2333').searchScoped(
      'q',
      5,
      0,
      CWD,
      options(20),
    )
    expect(outcome).toEqual({ ok: false, error: 'aborted by timeout' })
  })
})

describe('ReMeClient.dispatch', () => {
  it('posts the payload to the job path and stops at the transport status', async () => {
    const calls = stubFetch(async () => jsonResponse({ accepted: true }))
    const outcome = await new ReMeClient('http://127.0.0.1:2333/').dispatch(
      '/ingest_turn',
      { v: 1 },
      options(),
    )
    expect(outcome).toEqual({ ok: true, value: undefined })
    expect(calls[0]?.url).toBe('http://127.0.0.1:2333/ingest_turn')
    expect(calls[0]?.body).toEqual({ v: 1 })
    expect(calls[0]?.headers['content-type']).toBe('application/json')
  })

  it('reports a missing job without throwing', async () => {
    stubFetch(async () => jsonResponse({ detail: 'Not Found' }, 404))
    const outcome = await new ReMeClient('http://127.0.0.1:2333').dispatch(
      '/ingest_turn',
      {},
      options(),
    )
    expect(outcome).toEqual({ ok: false, error: 'HTTP 404' })
  })

  it('never repeats a server error body that may hold conversation text', async () => {
    stubFetch(async () => jsonResponse({ error: '私密对话样本' }, 500))
    const outcome = await new ReMeClient('http://127.0.0.1:2333').dispatch(
      '/ingest_turn',
      {},
      options(),
    )
    expect(outcome).toEqual({ ok: false, error: 'HTTP 500' })
  })

  it('reports an unreachable service without throwing', async () => {
    stubFetch(() => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:1')))
    const outcome = await new ReMeClient('http://127.0.0.1:1').dispatch(
      '/ingest_turn',
      {},
      options(),
    )
    expect(outcome.ok).toBe(false)
  })
})

describe('ReMeClient.healthCheck', () => {
  it('returns the service answer', async () => {
    stubFetch(async () => jsonResponse({ success: true, answer: 'healthy' }))
    const outcome = await new ReMeClient('http://127.0.0.1:2333').healthCheck(options())
    expect(outcome).toEqual({ ok: true, value: 'healthy' })
  })
})
