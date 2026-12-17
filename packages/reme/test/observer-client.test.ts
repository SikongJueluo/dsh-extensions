import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReMeClient } from '../src/reme/client.js'

interface Call {
  readonly url: string
  readonly body: unknown
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function stubFetch(reply: (call: Call) => Response): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const call: Call = {
      url: input,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    return reply(call)
  })
  return calls
}

const client = new ReMeClient('http://reme.test')
const options = { timeoutMs: 500 }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('observerStatus', () => {
  it('returns the answer object of the status job', async () => {
    const calls = stubFetch(() =>
      jsonResponse({
        success: true,
        answer: { observer: { configured: true, enabled: false } },
        metadata: {},
      }),
    )
    const outcome = await client.observerStatus(options)
    expect(calls[0]?.url).toBe('http://reme.test/observer_status')
    expect(calls[0]?.body).toEqual({})
    expect(outcome).toEqual({ ok: true, value: { observer: { configured: true, enabled: false } } })
  })

  it('keeps the answer status when a missing endpoint still carries an error text', async () => {
    stubFetch(() => jsonResponse({ error: 'Not Found' }, 404))
    expect(await client.observerStatus(options)).toEqual({
      ok: false,
      status: 404,
      detail: 'Not Found',
      refused: false,
      malformed: false,
    })
  })

  it('keeps the answer status for a forbidden answer', async () => {
    stubFetch(() => jsonResponse({ error: 'token rejected' }, 403))
    expect(await client.observerStatus(options)).toEqual({
      ok: false,
      status: 403,
      detail: 'token rejected',
      refused: false,
      malformed: false,
    })
  })

  it('marks a job refusal apart from a transport failure', async () => {
    stubFetch(() => jsonResponse({ success: false, error: 'no model is configured' }))
    expect(await client.observerStatus(options)).toEqual({
      ok: false,
      status: null,
      detail: 'no model is configured',
      refused: true,
      malformed: false,
    })
  })
  it('strips credentials from a job refusal text', async () => {
    stubFetch(() =>
      jsonResponse({
        success: false,
        error: 'fetch http://user:hunter2@reme.internal/x failed',
      }),
    )
    expect(await client.observerStatus(options)).toEqual({
      ok: false,
      status: null,
      detail: 'fetch http://reme.internal/x failed',
      refused: true,
      malformed: false,
    })
  })

  it('keeps a body read failure apart from a JSON syntax error', async () => {
    const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' })
    stubFetch(
      () => new Response(new ReadableStream({ start: (controller) => controller.error(aborted) })),
    )
    const first = await client.observerStatus(options)
    expect(first).toMatchObject({ ok: false, refused: false, malformed: false, status: null })
    const terminated = new TypeError('terminated')
    stubFetch(
      () =>
        new Response(new ReadableStream({ start: (controller) => controller.error(terminated) })),
    )
    const second = await client.observerStatus(options)
    expect(second).toMatchObject({ ok: false, refused: false, malformed: false, status: null })
  })
})

describe('observerUsage', () => {
  const window = { since: '2026-12-17T00:00:00.000000+08:00', until: '2026-12-17T02:30:00.000Z' }

  it('sends the task and project only when they are set', async () => {
    const calls = stubFetch(() => jsonResponse({ success: true, answer: { calls: 0 } }))
    await client.observerUsage({ ...window, project: null }, options)
    await client.observerUsage(
      { ...window, project: 'repo:/work/app', task: 'incremental' },
      options,
    )
    expect(calls[0]?.body).toEqual({ since: window.since, until: window.until })
    expect(calls[1]?.body).toEqual({
      since: window.since,
      until: window.until,
      project: 'repo:/work/app',
      task: 'incremental',
    })
    expect(calls[1]?.url).toBe('http://reme.test/observer_usage')
  })

  it('omits a blank project filter instead of querying it', async () => {
    const calls = stubFetch(() => jsonResponse({ success: true, answer: {} }))
    await client.observerUsage({ ...window, project: '' }, options)
    expect(calls[0]?.body).toEqual({ since: window.since, until: window.until })
  })

  it('marks an unreadable answer apart from a transport failure', async () => {
    stubFetch(
      () =>
        new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    expect(await client.observerUsage({ ...window, project: null }, options)).toEqual({
      ok: false,
      status: 200,
      detail: 'invalid JSON response',
      refused: false,
      malformed: true,
    })
  })
})
