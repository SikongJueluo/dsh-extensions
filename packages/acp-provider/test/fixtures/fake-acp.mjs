import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'

const [journal, behavior] = process.argv.slice(2)
const sessions = new Map()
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
function catalog() {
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

record({ event: 'start' })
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
    assert.ok(pending, 'permission reply must preserve string ID')
    permissions.delete(id)
    assert.deepEqual(packet.result.outcome, pending.expected)
    finish(pending.id)
    continue
  }
  const sessionId = params?.sessionId
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1)
    result(id, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
    })
  } else if (method === 'session/new') {
    assert.deepEqual(params.mcpServers, [])
    const created = `acp-${process.pid}-${++serial}`
    const state = catalog()
    sessions.set(created, state)
    record({ event: 'created', sessionId: created })
    result(id, { sessionId: created, ...state })
  } else if (method === 'session/resume') {
    assert.deepEqual(params.mcpServers, [])
    if (behavior === 'reject-resume') {
      send({ id, error: { code: -32001, message: 'fixture context is unavailable' } })
    } else {
      const known = readFileSync(journal, 'utf8')
        .trim()
        .split('\n')
        .map((row) => JSON.parse(row))
      assert.ok(known.some((row) => row.event === 'created' && row.sessionId === sessionId))
      const state = catalog()
      sessions.set(sessionId, state)
      result(id, state)
    }
  } else if (method === 'session/close') {
    assert.ok(sessions.delete(sessionId))
    assert.equal(held.has(sessionId), false, 'working session must not be evicted')
    result(id, {})
  } else if (method === 'session/set_model' || method === 'session/set_mode') {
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
  } else if (method === 'session/prompt') {
    assert.ok(sessions.has(sessionId))
    const text = params.prompt.map((block) => block.text).join('')
    update(sessionId, { sessionUpdate: 'usage_update', used: 16, size: 1048576 })
    if (text !== 'hold') {
      update(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking' },
      })
    }
    if (text === 'drop connection') process.exit(17)
    if (['hold', 'hold-deny-mode', 'hold-unchanged-mode', 'hold-ignore-cancel'].includes(text)) {
      held.set(sessionId, { id, text })
    } else {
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
      if (text === 'permission' || text === 'allow-only') {
        const key = String(++permissionId)
        const opts = [{ optionId: 'bad', name: 'Allow', kind: 'allow_once' }]
        if (text === 'permission')
          opts.push({ optionId: 'do-not-run', name: 'Deny', kind: 'reject_once' })
        permissions.set(key, {
          id,
          expected:
            text === 'permission'
              ? { outcome: 'selected', optionId: 'do-not-run' }
              : { outcome: 'cancelled' },
        })
        send({
          method: 'session/request_permission',
          id: key,
          params: {
            sessionId,
            options: opts,
            toolCall: { toolCallId: 'tool-1', status: 'pending', title: 'fixture operation' },
          },
        })
      } else {
        finish(id)
      }
    }
  } else if (method === 'session/cancel') {
    assert.equal(id, undefined, 'cancel must be a notification')
    const pending = held.get(sessionId)
    if (pending !== undefined && pending.text !== 'hold-ignore-cancel') {
      held.delete(sessionId)
      result(pending.id, { stopReason: 'cancelled' })
    }
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Unknown method: ${method}` } })
  }
}
