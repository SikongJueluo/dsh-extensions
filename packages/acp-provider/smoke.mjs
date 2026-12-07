import assert from 'node:assert/strict'
import plugin from './lib/index.js'
import { makeAttachmentStore, makeHost } from './test/fixtures/host.mjs'
import { registerTool, verdictInput } from './test/fixtures/tools.mjs'

const TOOL_RECORD = 'plugin:acp-provider/tool-call'

const store = makeAttachmentStore()
const host = await makeHost(plugin, {
  tools: true,
  approval: true,
  fixtureBehavior: 'image-capable',
  attachments: store,
})
try {
  assert.equal(host.presets.get('acp').policy.models.exclusive, true)
  assert.deepEqual(host.presets.get('acp').plugins, [
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
  ])
  const models = await host.adapter.listModels('acp-antigravity')
  assert.ok(models.some(({ id }) => id === 'gemini-4-neon'))
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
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
  const toolRecords = agent.session.snapshotEvents().filter(({ type }) => type === TOOL_RECORD)
  assert.deepEqual(
    toolRecords.map(({ data }) => [data.phase, data.status]),
    [
      ['start', 'pending'],
      ['update', 'completed'],
    ],
  )
  assert.ok(toolRecords.every(({ ignorable }) => ignorable === true))
  assert.equal(
    chunks
      .filter(({ type }) => type === 'reasoning-delta')
      .map(({ text }) => text)
      .join('')
      .includes('[Read fixture'),
    false,
  )
  assert.equal(JSON.stringify(agent.session.deriveMessages()).includes(TOOL_RECORD), false)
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

  host.addSession('attachments')
  await host.turn(
    'attachments',
    [
      [
        { type: 'text', text: '看图读文件' },
        {
          type: 'image',
          attachment: {
            attachmentId: 'sha256:smoke01',
            mediaType: 'image/png',
            bytes: 12,
            width: 512,
            height: 256,
          },
        },
        {
          type: 'file',
          attachment: { attachmentId: 'sha256:smoke02', name: 'brief.md', bytes: 77 },
        },
      ],
    ],
    { projectFiles: true },
  )
  const prompt = rows
    .concat(await host.trace())
    .findLast(({ method }) => method === 'session/prompt').params.prompt
  assert.ok(prompt.some((block) => block.type === 'image' && block.mimeType === 'image/png'))
  const link = prompt.find((block) => block.type === 'resource_link')
  assert.match(link.uri, /^file:\/\//u)
  assert.equal(link.name, 'brief.md')
  assert.equal(store.imageRequests.length, 1)
  console.log(
    'dsh-acp-provider smoke: discovered models, mounted skills, journalled tool calls, called a tool over HTTP MCP, audited a native approval, and relayed image plus file blocks',
  )
} finally {
  await host.cleanup()
}
