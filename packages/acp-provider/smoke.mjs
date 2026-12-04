import assert from 'node:assert/strict'
import plugin from './lib/index.js'
import { makeHost } from './test/fixtures/host.mjs'
import { registerTool, verdictInput } from './test/fixtures/tools.mjs'

const host = await makeHost(plugin, { tools: true, approval: true })
try {
  assert.equal(host.presets.get('acp').policy.models.exclusive, true)
  const models = await host.adapter.listModels('acp-antigravity')
  assert.ok(models.some(({ id }) => id === 'gemini-4-neon'))
  const { agent } = host.addSession('smoke')
  registerTool(
    agent.ctx,
    'trigger_signal',
    verdictInput,
    ({ verdict }, exec) => `${exec.agent.id}:${verdict}`,
  )
  host.root.on('approval/request', () => 'allowed-once')
  const chunks = await host.turn('smoke', 'acp-smoke')
  assert.equal(
    chunks
      .filter(({ type }) => type === 'text-delta')
      .map(({ text }) => text)
      .join(''),
    'reply:acp-smoke',
  )
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
  const rows = await host.trace()
  assert.deepEqual(
    rows.find(({ event }) => event === 'mcp-discovered').tools.map(({ name }) => name),
    ['trigger_signal'],
  )
  const invocation = rows.find(({ event }) => event === 'mcp-called')
  assert.deepEqual(invocation.message.result.content, [
    { type: 'text', text: 'Rendered smoke:deliver' },
  ])
  assert.deepEqual(rows.find(({ id }) => id === '1').result.outcome, {
    outcome: 'selected',
    optionId: 'bad',
  })
  assert.deepEqual(
    (await host.audit()).map(({ type }) => type),
    ['approval/asked', 'approval/decided'],
  )
  console.log(
    'dsh-acp-provider smoke: discovered models, called a tool over HTTP MCP, and audited a native approval',
  )
} finally {
  await host.cleanup()
}
