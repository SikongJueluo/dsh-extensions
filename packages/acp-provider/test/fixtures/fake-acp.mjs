import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { inspectMcp, postMcp } from './mcp-wire.mjs'

const [journal, behavior] = process.argv.slice(2)
const toolCallPrefix = 'acp-tool-call:'
const sessions = new Map()
const mcpServers = new Map()
const held = new Map()
const permissions = new Map()
let serial = 0
let permissionId = 0
const usage = {
  inputTokens: 11,
  outputTokens: 7,
  cachedReadTokens: 2,
  cachedWriteTokens: 1,
  thoughtTokens: 3,
  totalTokens: 18,
}

function record(packet) {
  appendFileSync(journal, `${JSON.stringify({ pid: process.pid, ...packet })}\n`)
}
function send(packet) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...packet })}\n`)
}
function result(id, value) {
  send({ id, result: value })
}
function update(sessionId, value) {
  send({ method: 'session/update', params: { sessionId, update: value } })
}
function option(id, currentValue, values) {
  return {
    id,
    name: id,
    type: 'select',
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  }
}
const qoderModes = ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']
const qoderEfforts = [
  ['xhigh', 'Extra High'],
  ['high', 'High'],
  ['low', 'Low'],
  ['max', 'Max'],
  ['medium', 'Medium'],
  ['none', 'None'],
]
function qoderState() {
  return {
    configOptions: [
      {
        ...option('model', 'auto', ['smodel']),
        name: 'Model',
        options: [{ value: 'smodel', name: 'Sonus (default)' }],
      },
    ],
    models: {
      currentModelId: 'auto',
      availableModels: [{ modelId: 'smodel', name: 'Sonus (default)' }],
    },
    modes: {
      currentModeId: 'default',
      availableModes: qoderModes.map((id) => ({ id, name: id })),
    },
  }
}
function reasoningEffortOption() {
  return {
    id: 'reasoning_effort',
    name: 'Reasoning Effort',
    type: 'select',
    category: 'thought_level',
    currentValue: 'xhigh',
    options: qoderEfforts.map(([value, name]) => ({ value, name })),
  }
}
function catalog() {
  if (behavior === 'qoder') return qoderState()
  if (behavior === 'opaque-controls' || behavior === 'model-only') {
    const model = { ...option('o-17', 'fixture-a', ['fixture-a', 'fixture-b']), category: 'model' }
    if (behavior === 'model-only') return { configOptions: [model] }
    return {
      configOptions: [
        model,
        { ...option('o-25', 'brief', ['brief', 'deep']), category: 'thought_level' },
        { ...option('o-38', 'default', ['plan', 'default', 'auto']), category: 'mode' },
      ],
    }
  }
  if (behavior === 'legacy-controls') {
    return {
      models: {
        currentModelId: 'fixture-a',
        availableModels: ['fixture-a', 'fixture-b'].map((modelId) => ({ modelId, name: modelId })),
      },
      modes: {
        currentModeId: 'default',
        availableModes: ['plan', 'default', 'auto'].map((id) => ({ id, name: id })),
      },
    }
  }
  return {
    configOptions: [
      option('model', 'gemini-4-neon', [
        'gemini-4-neon',
        'claude-opus-5-5',
        'gemini-pro-orchestrator-neon',
      ]),
      option('thought_level', 'high', ['low', 'high', 'xhigh']),
      option('mode', 'default', ['default', 'accept-edits', 'plan', 'auto']),
    ],
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        'gemini-4-neon-low',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
        'claude-opus-5-5-high',
        'gemini-pro-orchestrator-neon',
      ].map((modelId) => ({ modelId, name: modelId })),
    },
  }
}
function finish(id) {
  result(id, { stopReason: 'end_turn', usage })
}

async function connectMcp(sessionId, servers) {
  assert.ok(Array.isArray(servers) && servers.length <= 1)
  const [server] = servers
  if (!server) return
  mcpServers.set(sessionId, server)
  record({ event: 'mcp-discovered', sessionId, ...(await inspectMcp(server)) })
}

async function callMcp(sessionId, name, args) {
  const server = mcpServers.get(sessionId)
  assert.ok(server, 'ACP session must advertise the MCP bridge')
  const reply = await postMcp(server, 'tools/call', { name, arguments: args })
  record({ event: 'mcp-called', sessionId, name, ...reply })
}

async function callHeldMcp(sessionId) {
  try {
    await callMcp(sessionId, 'trigger_signal', { verdict: 'hold' })
  } catch (error) {
    record({ event: 'mcp-failed', message: String(error) })
  }
}

function holdMcpPrompt(sessionId, id, text) {
  held.set(sessionId, { id, text, completion: callHeldMcp(sessionId) })
}

function askPermission(id, sessionId, text, cwd) {
  const sequence = ++permissionId
  const key = text === 'acp-number-id' ? sequence : String(sequence)
  const allow = { optionId: 'bad', name: 'Allow', kind: 'allow_once' }
  const reject = { optionId: 'do-not-run', name: 'Deny', kind: 'reject_once' }
  const options =
    text === 'allow-only' ? [allow] : text === 'acp-reject-only' ? [reject] : [allow, reject]
  const toolCall = { toolCallId: 'tool-1', status: 'pending', title: 'fixture operation' }
  if (text.startsWith(toolCallPrefix)) {
    Object.assign(toolCall, JSON.parse(text.slice(toolCallPrefix.length)))
  } else if (text.startsWith('acp-')) {
    Object.assign(toolCall, {
      kind: 'execute',
      title: 'Run fixture command',
      rawInput: { CommandLine: 'printf fixture', Cwd: cwd, toolSummary: 'Print fixture text' },
    })
  }
  permissions.set(key, { id, text })
  send({ method: 'session/request_permission', id: key, params: { sessionId, options, toolCall } })
}

record({ event: 'start', argv: process.argv.slice(2) })
process.once('SIGTERM', () => {
  record({ event: 'SIGTERM' })
  process.exit(0)
})

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  const packet = JSON.parse(line)
  assert.equal(packet.jsonrpc, '2.0')
  record(packet)
  const { method, id, params } = packet
  if (!method) {
    const pending = permissions.get(id)
    assert.ok(pending, 'permission reply must preserve the original JSON-RPC ID')
    permissions.delete(id)
    if (pending.text === 'permission') {
      assert.deepEqual(packet.result.outcome, { outcome: 'selected', optionId: 'do-not-run' })
    } else if (pending.text === 'allow-only') {
      assert.deepEqual(packet.result.outcome, { outcome: 'cancelled' })
    }
    if (pending.id !== undefined) finish(pending.id)
    continue
  }
  const sessionId = params?.sessionId
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1)
    const promptCapabilities =
      behavior === 'qoder'
        ? { image: true, embeddedContext: true }
        : behavior === 'image-capable'
          ? { image: true, audio: false, embeddedContext: true }
          : behavior === 'no-capabilities'
            ? undefined
            : { image: false, audio: false, embeddedContext: true }
    result(id, {
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities:
          behavior === 'qoder'
            ? { close: {}, resume: {}, fork: {}, list: {}, delete: {}, additionalDirectories: {} }
            : { resume: {}, close: {} },
        ...(behavior === 'qoder' ? { mcpCapabilities: { http: true, sse: true } } : {}),
        ...(promptCapabilities ? { promptCapabilities } : {}),
      },
    })
  } else if (method === 'session/new') {
    const created = `acp-${process.pid}-${++serial}`
    const state = catalog()
    sessions.set(created, state)
    await connectMcp(created, params.mcpServers)
    record({ event: 'created', sessionId: created })
    result(id, { sessionId: created, ...state })
  } else if (method === 'session/resume') {
    if (behavior === 'reject-resume') {
      send({ id, error: { code: -32001, message: 'fixture context is unavailable' } })
    } else {
      const known = readFileSync(journal, 'utf8')
        .trim()
        .split('\n')
        .map((row) => JSON.parse(row))
      assert.ok(known.some((row) => row.event === 'created' && row.sessionId === sessionId))
      const state = behavior === 'qoder' ? (sessions.get(sessionId) ?? qoderState()) : catalog()
      sessions.set(sessionId, state)
      await connectMcp(sessionId, params.mcpServers)
      result(id, state)
    }
  } else if (method === 'session/close') {
    if (behavior === 'reject-probe-close') {
      send({ id, error: { code: -32000, message: 'probe cleanup refused' } })
    } else {
      assert.ok(sessions.delete(sessionId))
      mcpServers.delete(sessionId)
      assert.equal(held.has(sessionId), false, 'working session must not be evicted')
      result(id, {})
    }
  } else if (method === 'session/set_model' || method === 'session/set_mode') {
    if (behavior === 'qoder' && method === 'session/set_mode') {
      const state = sessions.get(sessionId)
      assert.ok(state.modes.availableModes.some(({ id: modeId }) => modeId === params.modeId))
      state.modes.currentModeId = params.modeId
      result(id, {})
      continue
    }
    assert.equal(behavior, 'legacy-controls')
    const { models, modes } = sessions.get(sessionId)
    if (method === 'session/set_model') {
      assert.ok(models.availableModels.some(({ modelId }) => modelId === params.modelId))
      models.currentModelId = params.modelId
    } else {
      assert.ok(modes.availableModes.some(({ id: modeId }) => modeId === params.modeId))
      modes.currentModeId = params.modeId
    }
    result(id, {})
  } else if (method === 'session/set_config_option') {
    const { configOptions } = sessions.get(sessionId)
    const target = configOptions.find(({ id: key }) => key === params.configId)
    assert.ok(target?.options.some(({ value }) => value === params.value))
    const pending = held.get(sessionId)
    if (
      behavior === 'delay-model' &&
      params.configId === 'model' &&
      params.value === 'claude-opus-5-5'
    ) {
      record({ event: 'model-held', sessionId })
      const deadline = Date.now() + 4000
      while (!existsSync(`${journal}.release`)) {
        assert.ok(Date.now() < deadline, 'test must release the model configuration RPC')
        await delay(5)
      }
    }
    if (behavior === 'qoder') {
      target.currentValue = params.value
      if (
        params.configId === 'model' &&
        !configOptions.some(({ id: key }) => key === 'reasoning_effort')
      )
        configOptions.push(reasoningEffortOption())
      result(id, { configOptions })
      continue
    }
    if (
      params.configId === 'mode' &&
      params.value === 'plan' &&
      pending?.text === 'hold-deny-mode'
    ) {
      send({ id, error: { code: -32001, message: 'fixture mode change rejected' } })
      continue
    }
    if (
      params.configId === 'mode' &&
      params.value === 'plan' &&
      pending?.text === 'hold-unchanged-mode'
    ) {
      target.currentValue = 'auto'
    } else {
      target.currentValue = params.value
    }
    result(id, { configOptions })
    if (behavior === 'ask-on-mode-change' && params.configId === 'mode') {
      askPermission(undefined, sessionId, 'acp-command', dirname(journal))
    }
  } else if (method === 'session/prompt') {
    assert.ok(sessions.has(sessionId))
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('')
    update(sessionId, { sessionUpdate: 'usage_update', used: 16, size: 1048576 })
    if (text !== 'hold') {
      update(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking' },
      })
    }
    if (text === 'drop connection') process.exit(17)
    if (text === 'tool-cards') {
      const big = 'fill'.repeat(5000)
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-exec',
        title: 'Run ls',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', Cwd: dirname(journal), toolSummary: 'List files' },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-exec',
        title: 'Run ls',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la', Cwd: dirname(journal), toolSummary: 'List files' },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-exec',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'total 4\n[exit code: 0]' } }],
      })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-read',
        title: 'Read package.json',
        kind: 'read',
        status: 'in_progress',
        locations: [{ path: '/tmp/pkg/package.json', line: 1 }],
        rawInput: { Path: '/tmp/pkg/package.json', StartLine: 1, EndLine: 3 },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-read',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: big } }],
      })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-edit',
        title: 'Edit package.json',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: '/tmp/pkg/package.json' }],
        content: [{ type: 'diff', path: '/tmp/pkg/package.json', oldText: 'a', newText: 'b' }],
      })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-fail',
        title: 'Run false',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'false', Cwd: dirname(journal) },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-fail',
        status: 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: 'command failed\n[exit code: 1]' } },
        ],
      })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-generic',
        name: 'mcp__write',
        kind: 'other',
        status: 'completed',
        locations: [{ path: '' }, { path: '/tmp/a.txt' }],
        rawInput: { path: '/tmp/a.txt', content: 'hello' },
        rawOutput: 'written',
      })
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'tool-cards' },
      })
      finish(id)
      continue
    }
    if (behavior === 'qoder' && text === 'qoder-tools') {
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'qoder-call',
        title: 'Run ls',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'ls', description: 'list files' },
        _meta: { qoder: { toolName: 'Bash' } },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'qoder-call',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }],
      })
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'qoder-tools' },
      })
      finish(id)
      continue
    }
    if (text === 'mcp-media') {
      await callMcp(sessionId, 'shot', {})
      await callMcp(sessionId, 'shot-offloaded', {})
      await callMcp(sessionId, 'doc', {})
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'mcp-media' },
      })
      finish(id)
      continue
    }
    if (text === 'mcp-hold') {
      holdMcpPrompt(sessionId, id, text)
    } else if (
      ['hold', 'hold-deny-mode', 'hold-unchanged-mode', 'hold-ignore-cancel'].includes(text)
    ) {
      held.set(sessionId, { id, text })
    } else {
      if (text === 'mcp-call' || text === 'acp-smoke') {
        await callMcp(sessionId, 'trigger_signal', { verdict: 'deliver' })
        if (text === 'mcp-call') await callMcp(sessionId, 'web_research', {})
      }
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read fixture',
        kind: 'read',
        status: 'pending',
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
      })
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `reply:${text}` },
      })
      if (text === 'permission' || text === 'allow-only' || text.startsWith('acp-')) {
        askPermission(id, sessionId, text, dirname(journal))
      } else {
        finish(id)
      }
    }
  } else if (method === 'session/cancel') {
    assert.equal(id, undefined, 'cancel must be a notification')
    const pending = held.get(sessionId)
    if (pending !== undefined && pending.text !== 'hold-ignore-cancel') {
      held.delete(sessionId)
      if (pending.text === 'mcp-hold') {
        update(sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'cancelling' },
        })
      }
      result(pending.id, { stopReason: 'cancelled' })
      await pending.completion
    }
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Unknown method: ${method}` } })
  }
}
