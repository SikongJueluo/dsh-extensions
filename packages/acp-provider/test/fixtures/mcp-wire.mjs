import assert from 'node:assert/strict'

const protocol = '2025-03-26'

function authorization(server) {
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u)
  assert.equal(server.type, 'http')
  assert.equal(server.headers.length, 1)
  assert.equal(server.headers[0].name, 'Authorization')
  assert.match(server.headers[0].value, /^Bearer \S+$/u)
  return server.headers[0].value
}

export async function postMcp(server, method, params, { token, path, notification = false } = {}) {
  const response = await fetch(new URL(path ?? server.url, server.url), {
    method: 'POST',
    headers: {
      Authorization: token ?? authorization(server),
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': protocol,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notification ? {} : { id: 1 }) }),
    signal: AbortSignal.timeout(3000),
  })
  const body = await response.text()
  return {
    status: response.status,
    ...(response.headers.get('content-type')?.includes('application/json') && {
      message: JSON.parse(body),
    }),
  }
}

export async function inspectMcp(server) {
  const discovery = await postMcp(server, 'server/discover')
  const wrongBearer = await postMcp(server, 'tools/list', {}, { token: 'Bearer wrong' })
  const protectedResource = await postMcp(
    server,
    'tools/list',
    {},
    {
      path: '/.well-known/oauth-protected-resource/mcp',
    },
  )
  const initialize = await postMcp(server, 'initialize', {
    protocolVersion: protocol,
    clientInfo: { name: 'fixture-acp', version: '1' },
    capabilities: {},
  })
  assert.equal(initialize.status, 200)
  assert.equal(initialize.message.result.protocolVersion, protocol)
  assert.ok(initialize.message.result.capabilities.tools)
  const initialized = await postMcp(server, 'notifications/initialized', {}, { notification: true })
  assert.equal(initialized.status, 202)
  const list = await postMcp(server, 'tools/list')
  assert.equal(list.status, 200)
  return {
    wrongBearer: wrongBearer.status,
    protectedResource: protectedResource.status,
    discoveryError: discovery.message.error.code,
    tools: list.message.result.tools,
  }
}
