import assert from 'node:assert/strict'
import { afterEach, it } from 'vitest'
import { Config, configuredBackends, resolveBackends } from '../src/config.ts'
import plugin from '../src/index.js'
import { makeHost } from './fixtures/host.mjs'

let host
async function open(options) {
  host = await makeHost(plugin, options)
  return host
}
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

function answer(mounted, { method = 'GET', url = '/dsh-acp-provider/status' } = {}) {
  let status
  let headers
  let body
  const res = {
    writeHead(code, next) {
      status = code
      headers = next
      return this
    },
    end(chunk) {
      body = chunk
      return this
    },
  }
  mounted.handler({ method, url }, res)
  return { status, headers, body }
}

function statusRoute() {
  const mounted = host.routes.find(({ path }) => path === '/dsh-acp-provider')
  assert.ok(mounted, 'the status route must be mounted when webServer is present')
  return mounted
}

it('reports registered, skipped, and disabled backends with their reason', () => {
  const config = Config({})
  assert.deepEqual(
    resolveBackends(config, (command) => command === 'agy').map(({ status }) => status),
    [
      {
        id: 'antigravity',
        builtin: true,
        command: 'agy',
        presetId: 'acp',
        status: 'registered',
      },
      {
        id: 'qoder',
        builtin: true,
        command: 'qodercli',
        presetId: 'acp-qoder',
        status: 'skipped',
        reason: 'command_not_found_on_path',
      },
    ],
  )
  assert.deepEqual(
    resolveBackends(Config({ backends: { qoder: { enabled: false } } }), () => false).map(
      ({ status }) => [status.id, status.status, status.reason],
    ),
    [
      ['antigravity', 'skipped', 'command_not_found_on_path'],
      ['qoder', 'disabled', undefined],
    ],
  )
  assert.deepEqual(
    configuredBackends(
      Config({ backends: { antigravity: { command: '/opt/agy' } } }),
      () => false,
    ).map(({ id, command }) => [id, command]),
    [['antigravity', '/opt/agy']],
  )
})

it('never treats an inherited object key as a built-in backend', () => {
  const config = Config({ backends: { constructor: { command: '/opt/custom-acp' } } })
  const status = resolveBackends(config, () => false).find(
    (backend) => backend.status.id === 'constructor',
  )?.status
  assert.deepEqual(status, {
    id: 'constructor',
    builtin: false,
    command: '/opt/custom-acp',
    presetId: 'acp-constructor',
    status: 'registered',
  })
})

it('answers the status route with GET and HEAD only', async () => {
  await open({ webServer: true })
  const mounted = statusRoute()
  const got = answer(mounted)
  assert.equal(got.status, 200)
  assert.equal(got.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(got.headers['content-length'], Buffer.byteLength(got.body))
  assert.deepEqual(JSON.parse(got.body), {
    backends: [
      {
        id: 'antigravity',
        builtin: true,
        command: process.execPath,
        presetId: 'acp',
        status: 'registered',
      },
      {
        id: 'qoder',
        builtin: true,
        command: 'qodercli',
        presetId: 'acp-qoder',
        status: 'disabled',
      },
    ],
  })
  assert.deepEqual(answer(mounted, { method: 'HEAD' }), {
    status: 200,
    headers: got.headers,
    body: undefined,
  })
  assert.deepEqual(answer(mounted, { method: 'POST' }), {
    status: 405,
    headers: undefined,
    body: undefined,
  })
  assert.equal(answer(mounted, { url: '/dsh-acp-provider/other' }).status, 404)
  assert.equal(answer(mounted, { url: '/dsh-acp-provider' }).status, 404)
})

it('reports a built-in backend skipped when its command is absent from PATH', async () => {
  const saved = process.env.PATH
  process.env.PATH = ''
  try {
    await open({ webServer: true, omitQoder: true })
  } finally {
    process.env.PATH = saved
  }
  const payload = JSON.parse(answer(statusRoute()).body)
  assert.deepEqual(payload.backends[1], {
    id: 'qoder',
    builtin: true,
    command: 'qodercli',
    presetId: 'acp-qoder',
    status: 'skipped',
    reason: 'command_not_found_on_path',
  })
})

it('mounts without a webServer service and registers no route', async () => {
  await open()
  assert.deepEqual(host.routes, [])
  assert.ok(host.adapters.has('acp-antigravity'))
})
