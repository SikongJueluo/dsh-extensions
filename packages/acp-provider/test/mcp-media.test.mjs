import assert from 'node:assert/strict'
import { afterEach, it } from 'vitest'
import plugin from '../src/index.js'
import { makeHost } from './fixtures/host.mjs'
import { emptyInput } from './fixtures/tools.mjs'

let host
async function open(options) {
  host = await makeHost(plugin, options)
  return host
}
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

const imageRef = (id) => ({
  attachmentId: id,
  mediaType: 'image/png',
  bytes: 24,
  width: 4096,
  height: 2048,
})
const fileRef = { attachmentId: 'sha256:e5f60718', name: 'report.pdf', bytes: 48120 }

function registerMediaTool(name, block) {
  return host.root.get('tools').register({
    name,
    description: `Fixture for ${name}`,
    parameters: emptyInput,
    output: { schema: { type: 'object' }, render: () => [block] },
    execute: async () => ({}),
  })
}

function registerMediaTools() {
  registerMediaTool('shot', { type: 'image', attachment: imageRef('sha256:a1b2c3d4') })
  registerMediaTool('shot-offloaded', {
    type: 'image',
    attachment: imageRef('sha256:0ff10441'),
    offloaded: true,
  })
  registerMediaTool('doc', { type: 'file', attachment: fileRef })
}

async function prompt(text) {
  host.addSession('media')
  await host.turn('media', text)
  const rows = await host.trace()
  return rows.filter(({ event }) => event === 'mcp-called')
}

it('returns image and file tool results as MCP content with the prompt image budget', async () => {
  await open({ tools: true, fixtureBehavior: 'image-capable' })
  registerMediaTools()
  const calls = await prompt('mcp-media')
  const shot = calls.find(({ name }) => name === 'shot')
  assert.equal(shot.message.result.isError, false)
  const content = shot.message.result.content
  assert.equal(content.length, 2)
  assert.ok(content[0].text.includes('request preview'))
  assert.deepEqual(content[1], {
    type: 'image',
    data: Buffer.from('png-bytes:sha256:a1b2c3d4').toString('base64'),
    mimeType: 'image/png',
  })
  const request = host.attachments.imageRequests[0]
  assert.deepEqual(
    { width: request.target.width, height: request.target.height },
    { width: 2048, height: 1024 },
  )
  assert.equal(request.target.maxBytes, 10 * 1024 * 1024)
  assert.ok(request.signal instanceof AbortSignal)
  assert.equal(request.abortedAtRead, false)

  const offloaded = calls.find(({ name }) => name === 'shot-offloaded')
  assert.deepEqual(
    offloaded.message.result.content.map(({ type }) => type),
    ['text'],
  )
  assert.match(
    offloaded.message.result.content[0].text,
    /image omitted to fit request image limits/u,
  )
  assert.equal(host.attachments.imageRequests.length, 1)

  const doc = calls.find(({ name }) => name === 'doc')
  const expectedPath = `/tmp/fake-files/${fileRef.attachmentId.replaceAll(':', '')}/${fileRef.name}`
  assert.deepEqual(doc.message.result.content[0], {
    type: 'resource_link',
    uri: `file://${expectedPath}`,
    name: fileRef.name,
  })
  assert.ok(doc.message.result.content[1].text.includes(expectedPath))
})

it('degrades image results to text-only placeholders for a text-only backend', async () => {
  await open({ tools: true })
  registerMediaTools()
  const calls = await prompt('mcp-media')
  const content = calls.find(({ name }) => name === 'shot').message.result.content
  assert.deepEqual(
    content.map(({ type }) => type),
    ['text'],
  )
  assert.match(content[0].text, /image omitted because this model accepts text only/u)
  assert.equal(host.attachments.imageRequests.length, 0)
})

it('degrades image and file results when no attachment store is mounted', async () => {
  await open({ tools: true, fixtureBehavior: 'image-capable', attachments: null })
  registerMediaTools()
  const calls = await prompt('mcp-media')
  const shot = calls.find(({ name }) => name === 'shot').message.result.content
  assert.deepEqual(
    shot.map(({ type }) => type),
    ['text'],
  )
  assert.match(shot[0].text, /image omitted because this model accepts text only/u)
  const doc = calls.find(({ name }) => name === 'doc').message.result.content
  assert.deepEqual(
    doc.map(({ type }) => type),
    ['text'],
  )
  assert.ok(doc[0].text.includes('cannot access a readable path'))
})

it('fails the tool call when the image bytes cannot be read', async () => {
  await open({ tools: true, fixtureBehavior: 'image-capable' })
  registerMediaTools()
  host.attachments.nextError = new Error('fixture image is corrupt')
  const calls = await prompt('mcp-media')
  const shot = calls.find(({ name }) => name === 'shot').message.result
  assert.equal(shot.isError, true)
  assert.match(shot.content[0].text, /fixture image is corrupt/u)
})
