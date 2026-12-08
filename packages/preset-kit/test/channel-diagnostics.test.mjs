import assert from 'node:assert/strict'
import { it, vi } from 'vitest'
import { parseDiagnostic, registerPresetKitRoutes } from '../src/channel.js'

const valid = {
  event: 'catalog-load-failed',
  code: 'gateway/service-unavailable',
  attempt: 2,
  generation: 7,
  failures: 3,
  at: '2026-12-07T09:12:33.120Z',
}

function request(
  body,
  { method = 'POST', url = '/dsh-preset-kit/diagnostics', contentType = 'application/json' } = {},
) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    url,
    method,
    headers: { 'content-type': contentType },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(text)
    },
  }
}

function response() {
  return {
    status: undefined,
    body: undefined,
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body
    },
  }
}

function harness() {
  const warn = vi.fn()
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  let handler
  const ctx = {
    effect(fn) {
      return fn()
    },
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        handler = route.handler
        return () => {}
      },
    },
    logger: { warn },
  }
  registerPresetKitRoutes(ctx, { snapshot: () => ({}) })
  return { handler, warn, consoleWarn }
}

it('logs one journal line for a valid diagnostic and answers 204', async () => {
  const { handler, warn, consoleWarn } = harness()
  const res = response()
  await handler(request(valid), res)
  assert.equal(res.status, 204)
  assert.equal(warn.mock.calls.length, 1)
  assert.match(
    warn.mock.calls[0][0],
    /code=gateway\/service-unavailable attempt=2\/2 generation=7 failures=3 /u,
  )
  assert.equal(consoleWarn.mock.calls.length, 1)
  assert.equal(consoleWarn.mock.calls[0][0], warn.mock.calls[0][0])
})

it('rejects a diagnostic carrying an unknown field and logs nothing', async () => {
  const { handler, warn } = harness()
  const res = response()
  await handler(request({ ...valid, extra: 'x' }), res)
  assert.equal(res.status, 400)
  assert.equal(warn.mock.calls.length, 0)
})

it('answers 204 for a second report inside the rate window but logs only the first', async () => {
  const { handler, warn } = harness()
  const first = response()
  await handler(request(valid), first)
  const second = response()
  await handler(request({ ...valid, failures: 4 }), second)
  assert.equal(first.status, 204)
  assert.equal(second.status, 204)
  assert.equal(warn.mock.calls.length, 1)
})

it('answers 400 for a calendar-invalid timestamp instead of rejecting the handler', async () => {
  const { handler, warn } = harness()
  const res = response()
  await handler(request({ ...valid, at: '2026-99-07T09:12:33.120Z' }), res)
  assert.equal(res.status, 400)
  assert.equal(warn.mock.calls.length, 0)
})

it('answers 404 for a non-POST diagnostic request', async () => {
  const { handler, warn } = harness()
  const res = response()
  await handler(request(valid, { method: 'GET' }), res)
  assert.equal(res.status, 404)
  assert.equal(warn.mock.calls.length, 0)
})

it('parseDiagnostic enforces the whitelist', () => {
  assert.deepEqual(parseDiagnostic(valid), valid)
  assert.equal(parseDiagnostic({ ...valid, attempt: 0 }), undefined)
  assert.equal(parseDiagnostic({ ...valid, attempt: 3 }), undefined)
  assert.equal(parseDiagnostic({ ...valid, code: '../etc/passwd' }), undefined)
  assert.equal(parseDiagnostic({ ...valid, at: 'yesterday' }), undefined)
  assert.equal(parseDiagnostic({ ...valid, at: '2026-02-30T09:12:33.120Z' }), undefined)
  assert.equal(parseDiagnostic({ ...valid, at: '2026-12-07T09:12:33Z' }), undefined)
  assert.equal(parseDiagnostic({ ...valid, at: '2026-99-07T09:12:33.120Z' }), undefined)
  assert.equal(parseDiagnostic({ ...valid, at: '2026-12-07T25:12:33.120Z' }), undefined)
  assert.doesNotThrow(() => parseDiagnostic({ ...valid, at: 'not-a-date' }))
  assert.equal(parseDiagnostic({ ...valid, event: 'other' }), undefined)
  const { failures: _failures, ...missing } = valid
  assert.equal(parseDiagnostic(missing), undefined)
})
