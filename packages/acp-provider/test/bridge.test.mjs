import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, it } from 'vitest'
import plugin from '../src/index.js'
import { makeHost } from './fixtures/host.mjs'
import { postMcp } from './fixtures/mcp-wire.mjs'
import { emptyInput, registerTool, verdictInput } from './fixtures/tools.mjs'
const commandChoices = {
  allow: { outcome: 'selected', optionId: 'bad' },
  reject: { outcome: 'selected', optionId: 'do-not-run' },
  cancel: { outcome: 'cancelled' },
}

let host
async function open(options) {
  host = await makeHost(plugin, options)
  return host
}
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

function names(discovery) {
  return discovery.tools.map(({ name }) => name).toSorted()
}
function mcpFrom(rows, method = 'session/new') {
  const mcpServers = rows.findLast((row) => row.method === method).params.mcpServers
  assert.equal(mcpServers.length, 1)
  return mcpServers[0]
}
function mcpCalls(rows) {
  return rows.filter(({ event }) => event === 'mcp-called')
}
function permissionReplies(rows) {
  return rows.filter((row) => row.result?.outcome).map((row) => [row.id, row.result.outcome])
}

it('authenticates genuine HTTP MCP discovery and advertises the raw schemas visible in the ACP scope', async () => {
  await open({ tools: true })
  registerTool(host.root, 'trigger_signal', verdictInput)
  for (const name of ['web_research', 'bash', 'spine_open', 'plugin_manager', 'hidden']) {
    registerTool(host.root, name)
  }
  registerTool(host.root, 'inactive', emptyInput, () => 'never', { when: () => false })
  const { agent } = host.addSession('scoped')
  agent.ctx.get('tools').restrict({ deny: ['hidden'] })
  await host.turn('scoped', 'identify tools')
  const rows = await host.trace()
  assert.equal(mcpFrom(rows).name, 'dsh')
  const discovery = rows.find(({ event }) => event === 'mcp-discovered')
  assert.equal(discovery.protectedResource, 404)
  assert.equal(discovery.wrongBearer, 401)
  assert.equal(discovery.discoveryError, -32601)
  assert.deepEqual(names(discovery), ['trigger_signal', 'web_research'])
  assert.deepEqual(
    discovery.tools.find(({ name }) => name === 'trigger_signal').inputSchema,
    verdictInput,
  )
})

it('intersects allow and deny with the default block list and warns above the schema limit', async () => {
  await open({
    tools: true,
    backend: {
      tools: {
        allow: ['trigger_signal', 'web_research', 'bash'],
        deny: ['web_research'],
        serverName: 'fixture',
        warnTokenThreshold: 1,
      },
    },
  })
  for (const name of ['trigger_signal', 'web_research', 'bash', 'other']) {
    registerTool(host.root, name)
  }
  host.addSession('filtered')
  await host.turn('filtered', 'identify tools')
  const rows = await host.trace()
  assert.equal(mcpFrom(rows).name, 'fixture')
  assert.deepEqual(names(rows.find(({ event }) => event === 'mcp-discovered')), ['trigger_signal'])
  assert.ok(
    host.root.logger.buffer.some(
      ({ type, args }) => type === 'warn' && /token/iu.test(args.join(' ')),
    ),
  )
})

it.each([{ enabled: false }, { allow: ['bash'] }])(
  'omits mcpServers when no tools are exported (%j)',
  async (tools) => {
    await open({ tools: true, backend: { tools } })
    registerTool(host.root, 'bash')
    registerTool(host.root, 'trigger_signal', verdictInput)
    host.addSession('empty')
    await host.turn('empty', 'no MCP server')
    const rows = await host.trace()
    assert.deepEqual(rows.findLast(({ method }) => method === 'session/new').params.mcpServers, [])
    assert.equal(
      rows.some(({ event }) => event === 'mcp-discovered'),
      false,
    )
  },
)

it('resumes an existing ACP session when its first eligible tools become available', async () => {
  await open({ tools: true })
  let eligible = false
  const when = () => eligible
  registerTool(host.root, 'trigger_signal', verdictInput, undefined, { when })
  registerTool(host.root, 'web_research', emptyInput, undefined, { when })
  host.addSession('dynamic-tools')
  await host.turn('dynamic-tools', 'no tools yet')
  const first = await host.trace()
  const firstPrompt = first.find(({ method }) => method === 'session/prompt')
  assert.deepEqual(first.findLast(({ method }) => method === 'session/new').params.mcpServers, [])

  eligible = true
  assert.equal((await host.turn('dynamic-tools', 'mcp-call')).at(-1).reason.kind, 'stop')
  const resumed = (await host.trace()).slice(first.length)
  assert.equal(
    resumed.some(({ method }) => method === 'session/new'),
    false,
  )
  assert.equal(
    resumed.find(({ method }) => method === 'session/resume').params.sessionId,
    firstPrompt.params.sessionId,
  )
  assert.equal(mcpFrom(resumed, 'session/resume').name, 'dsh')
  assert.equal(
    resumed.find(({ method }) => method === 'session/prompt').params.sessionId,
    firstPrompt.params.sessionId,
  )
  assert.deepEqual(names(resumed.find(({ event }) => event === 'mcp-discovered')), [
    'trigger_signal',
    'web_research',
  ])
  assert.deepEqual(
    mcpCalls(resumed).map(({ name, message }) => [name, message.result.content[0].text]),
    [
      ['trigger_signal', 'Rendered trigger_signal'],
      ['web_research', 'Rendered web_research'],
    ],
  )
})

it('executes through the scoped pipeline and leaves MCP calls out of both the log and conversation history', async () => {
  await open({ tools: true })
  const { agent } = host.addSession('tools')
  const controller = new AbortController()
  const executions = []
  registerTool(
    agent.ctx,
    'trigger_signal',
    verdictInput,
    ({ verdict }, exec) => {
      executions.push({ agent: exec.agent, signal: exec.signal, aborted: exec.signal.aborted })
      return `${exec.agent.id}:${verdict}`
    },
    { when: ({ modelSelection }) => modelSelection.model === 'gemini-4-neon' },
  )
  registerTool(host.root, 'web_research', emptyInput, () => assert.fail('denied tool executed'))
  host.root.tools.guard(({ name }) =>
    name === 'web_research' ? 'blocked by fixture guard' : undefined,
  )
  const chunks = await host.turn('tools', 'mcp-call', { signal: controller.signal })
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const [call, denied] = mcpCalls(await host.trace())
  assert.equal(call.status, 200)
  assert.ok(call.message.result, JSON.stringify(call.message))
  assert.deepEqual(call.message.result.content, [{ type: 'text', text: 'Rendered tools:deliver' }])
  assert.equal(executions.length, 1)
  assert.equal(executions[0].agent, agent)
  assert.ok(executions[0].signal instanceof AbortSignal)
  assert.equal(executions[0].aborted, false)
  assert.equal(denied.message.result.isError, true)
  assert.match(denied.message.result.content[0].text, /blocked by fixture guard/u)
  assert.equal(
    agent.session
      .snapshotEvents()
      .some(({ type }) => type === 'tool/call' || type === 'tool/result'),
    false,
  )
  assert.deepEqual(
    agent.session.deriveMessages().map(({ role }) => role),
    ['user', 'assistant'],
  )
})

it('fails closed between prompts, cancels an in-flight tool synchronously and revokes the closed session token', async () => {
  await open({ tools: true, backend: { maxActiveSessions: 1 } })
  const started = new EventTarget()
  const controller = new AbortController()
  let aborted = false
  registerTool(
    host.root,
    'trigger_signal',
    verdictInput,
    (_args, exec) =>
      new Promise((resolve) => {
        exec.signal.addEventListener(
          'abort',
          () => {
            aborted = true
            resolve('cancelled')
          },
          { once: true },
        )
        started.dispatchEvent(new Event('start'))
      }),
  )
  host.addSession('closing')
  await host.turn('closing', 'establish session')
  const old = mcpFrom(await host.trace())
  const inactive = await postMcp(old, 'tools/call', {
    name: 'trigger_signal',
    arguments: { verdict: 'hold' },
  })
  assert.equal(inactive.status, 200)
  assert.ok(inactive.message.error || inactive.message.result?.isError)
  const running = host.turn('closing', 'mcp-hold', { signal: controller.signal })
  try {
    await once(started, 'start', { signal: AbortSignal.timeout(2000) })
    controller.abort()
    assert.equal(aborted, true)
    assert.equal((await running).at(-1).reason.kind, 'aborted')
    const result = await host.waitWire(({ event }) => event === 'mcp-called')
    assert.equal(result.message.result.isError, true)
  } finally {
    controller.abort()
    await running
  }
  host.addSession('next')
  await host.turn('next', 'evict old session')
  const rows = await host.trace()
  const newer = mcpFrom(rows)
  assert.equal(newer.url, old.url)
  assert.notEqual(newer.headers[0].value, old.headers[0].value)
  assert.ok(rows.some(({ method }) => method === 'session/close'))
  assert.equal((await postMcp(old, 'tools/list')).status, 401)
})

it('keeps the DSH step open until an aborted MCP tool finishes cleanup', async () => {
  await open({ tools: true })
  const { agent } = host.addSession('tool-cleanup')
  const controller = new AbortController()
  const started = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  let sawAbort = false
  registerTool(host.root, 'trigger_signal', verdictInput, async (_args, { signal }) => {
    const aborted = Promise.withResolvers()
    signal.addEventListener(
      'abort',
      () => {
        sawAbort = true
        aborted.resolve()
      },
      { once: true },
    )
    started.resolve()
    await aborted.promise
    await cleanup.promise
    return 'cleaned up'
  })
  const running = host.turn('tool-cleanup', 'mcp-hold', { signal: controller.signal })
  try {
    await Promise.race([
      started.promise,
      running.then(() => assert.fail('ACP prompt finished before starting the MCP tool')),
    ])
    controller.abort()
    assert.equal(sawAbort, true)
    await host.waitWire(({ method }) => method === 'session/cancel')
    const stepState = await Promise.race([running.then(() => 'ended'), delay(100, 'open')])
    assert.equal(stepState, 'open', 'ACP cancellation reply must not end the step during cleanup')
    assert.equal(
      agent.session.snapshotEvents().some(({ type }) => type === 'step/end'),
      false,
    )
  } finally {
    controller.abort()
    cleanup.resolve()
    await running
  }
  assert.equal((await running).at(-1).reason.kind, 'aborted')
  const reply = await host.waitWire(({ event }) => event === 'mcp-called')
  assert.equal(reply.message.result.isError, true)
})

it('drains the stopped subprocess’s MCP tools before disposing its provider', async () => {
  await open({ tools: true })
  host.addSession('tool-dispose')
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  registerTool(host.root, 'trigger_signal', verdictInput, async (_args, { signal }) => {
    signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    started.resolve()
    await aborted.promise
    await cleanup.promise
    return 'cleaned up'
  })
  const turn = assert.rejects(host.turn('tool-dispose', 'mcp-hold'), /ACP/u)
  let remount
  try {
    await Promise.race([
      started.promise,
      turn.then(() => assert.fail('ACP prompt stopped before starting the MCP tool')),
    ])
    remount = host.remount()
    await aborted.promise
    const state = await Promise.race([remount.then(() => 'disposed'), delay(100, 'draining')])
    assert.equal(state, 'draining')
  } finally {
    cleanup.resolve()
    await Promise.all([turn, remount])
  }
})

it('resumes the same ACP conversation with fresh credentials on a new subprocess and bridge port', async () => {
  await open({ tools: true })
  registerTool(host.root, 'trigger_signal', verdictInput)
  registerTool(host.root, 'web_research')
  host.addSession('restart')
  await host.turn('restart', 'mcp-call')
  const before = await host.trace()
  const old = mcpFrom(before)
  const first = before.find(({ method }) => method === 'session/prompt')
  await assert.rejects(host.turn('restart', 'drop connection'), /ACP/u)
  assert.equal((await postMcp(old, 'tools/list')).status, 401)
  await host.turn('restart', 'mcp-call')
  const recovery = (await host.trace()).slice(before.length)
  const resumed = recovery.find(({ method }) => method === 'session/resume')
  assert.equal(resumed.params.sessionId, first.params.sessionId)
  assert.notEqual(resumed.pid, first.pid)
  const current = mcpFrom(recovery, 'session/resume')
  assert.notEqual(current.url, old.url)
  assert.notEqual(current.headers[0].value, old.headers[0].value)
  assert.equal((await postMcp(old, 'tools/list')).status, 401)
  assert.equal(
    (await postMcp(current, 'tools/list', {}, { token: old.headers[0].value })).status,
    401,
  )
  assert.deepEqual(names(recovery.find(({ event }) => event === 'mcp-discovered')), [
    'trigger_signal',
    'web_research',
  ])
  assert.deepEqual(
    mcpCalls(recovery).map(({ name, message }) => [name, message.result.content[0].text]),
    [
      ['trigger_signal', 'Rendered trigger_signal'],
      ['web_research', 'Rendered web_research'],
    ],
  )
})

it.each([
  ['allowed-once', 'acp-command', '1', commandChoices.allow],
  ['rejected', 'acp-number-id', 1, commandChoices.reject],
  ['unavailable', 'acp-command', '1', commandChoices.reject],
  ['cancelled', 'acp-command', '1', commandChoices.cancel],
  ['allowed-once', 'acp-reject-only', '1', commandChoices.reject],
])(
  'maps native approval %s for %s with a paired audit record',
  async (outcome, prompt, id, expected) => {
    await open({ approval: true })
    const { agent } = host.addSession('approval')
    let request
    let evidence
    host.root.on('approval/request', (req) => {
      request = req
      evidence = host.root.acpProvider.approvalEvidence(req)
      return outcome
    })
    assert.equal((await host.turn('approval', prompt)).at(-1).reason.kind, 'stop')
    assert.deepEqual(permissionReplies(await host.trace()), [[id, expected]])
    assert.ok(request)
    assert.equal(request.agent, agent)
    assert.deepEqual(Object.keys(request).toSorted(), ['agent', 'reason', 'signal', 'toolName'])
    assert.match(request.toolName, /^acp:/u)
    assert.ok(request.signal instanceof AbortSignal)
    assert.deepEqual(evidence, {
      kind: 'command',
      command: 'printf fixture',
      workdir: host.directory,
      description: 'Print fixture text',
      sandboxPermissions: 'workspace-write',
      suppressNotice: true,
    })
    assert.equal(host.root.acpProvider.approvalEvidence(request), undefined)
    const audit = await host.audit()
    assert.equal(audit.length, 2)
    const [asked, decided] = audit
    assert.equal(asked.type, 'approval/asked')
    assert.equal(decided.type, 'approval/decided')
    assert.equal(asked.data.id, decided.data.id)
    assert.equal(asked.data.toolName, request.toolName)
    assert.equal(decided.data.outcome, outcome)
    assert.equal(agent.session.eventAt(asked.seq).type, 'approval/asked')
    assert.equal(agent.session.eventAt(decided.seq).type, 'approval/decided')
  },
)

it('shows the ACP command for manual approval without sandbox policy evidence', async () => {
  await open({ approval: true, sandboxPolicy: false })
  host.addSession('manual-approval', 'workspace-write')
  let seen
  host.root.on('approval/request', (req) => {
    seen = { reason: req.reason, evidence: host.root.acpProvider.approvalEvidence(req) }
    return 'rejected'
  })
  assert.equal((await host.turn('manual-approval', 'acp-command')).at(-1).reason.kind, 'stop')
  assert.deepEqual(permissionReplies(await host.trace()), [['1', commandChoices.reject]])
  assert.deepEqual(seen, { reason: 'Print fixture text\nprintf fixture', evidence: undefined })
})

it('rejects ACP permission without a mounted approval service', async () => {
  await open()
  host.addSession('no-approval')
  const chunks = await host.turn('no-approval', 'acp-command')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const rows = await host.trace()
  assert.deepEqual(permissionReplies(rows), [['1', commandChoices.reject]])
  assert.deepEqual(rows.findLast(({ method }) => method === 'session/new').params.mcpServers, [])
  assert.deepEqual(await host.audit(), [])
})

it('rejects an ACP permission request outside a prompt without opening an approval', async () => {
  await open({ approval: true, fixtureBehavior: 'ask-on-mode-change' })
  host.addSession('idle-approval')
  await host.turn('idle-approval', 'establish session')
  let asked = false
  host.root.on('approval/request', () => {
    asked = true
    return 'allowed-once'
  })
  await host.changePermission('idle-approval', 'read-only')
  const reply = await host.waitWire(({ id, result }) => id === '1' && result?.outcome)
  assert.deepEqual(reply.result.outcome, commandChoices.reject)
  assert.equal(asked, false)
  assert.deepEqual(await host.audit(), [])
})

it('cancels the open approval and audits the cancellation when the prompt aborts', async () => {
  await open({ approval: true })
  host.addSession('abort-approval')
  const controller = new AbortController()
  const started = new EventTarget()
  let sawAbort = false
  host.root.on(
    'approval/request',
    (req) =>
      new Promise((resolve) => {
        req.signal.addEventListener(
          'abort',
          () => {
            sawAbort = true
            resolve('cancelled')
          },
          { once: true },
        )
        started.dispatchEvent(new Event('start'))
      }),
  )
  const running = host.turn('abort-approval', 'acp-command', { signal: controller.signal })
  try {
    await once(started, 'start', { signal: AbortSignal.timeout(2000) })
    controller.abort()
    assert.equal(sawAbort, true)
    assert.equal((await running).at(-1).reason.kind, 'aborted')
    const reply = await host.waitWire(({ id, result }) => id === '1' && result?.outcome)
    assert.deepEqual(reply.result.outcome, commandChoices.cancel)
    const [asked, decided] = await host.audit()
    assert.equal(asked.data.id, decided.data.id)
    assert.equal(decided.data.outcome, 'cancelled')
  } finally {
    controller.abort()
    await running
  }
})
