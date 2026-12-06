import assert from 'node:assert/strict'
import { afterEach, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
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

const imageRef = (id, overrides = {}) => ({
  attachmentId: id,
  mediaType: 'image/png',
  bytes: 24,
  width: 4096,
  height: 2048,
  ...overrides,
})
const fileRef = (id, name = 'report.pdf') => ({ attachmentId: id, name, bytes: 48120 })

function prompts(rows) {
  return rows.filter(({ method }) => method === 'session/prompt')
}

function blockText(prompt) {
  return prompt
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

it('negotiates image input modalities from initialize promptCapabilities and honors explicit overrides', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  assert.deepEqual((await host.adapter.listModels('acp-antigravity'))[0].inputModalities, [
    'text',
    'image',
  ])
  assert.deepEqual(
    (await host.adapter.resolveModel('acp-antigravity', 'gemini-4-neon')).inputModalities,
    ['text', 'image'],
  )
  await host.cleanup()

  await open({ fixtureBehavior: 'no-capabilities' })
  assert.deepEqual((await host.adapter.listModels('acp-antigravity'))[0].inputModalities, ['text'])
  assert.deepEqual(
    (await host.adapter.resolveModel('acp-antigravity', 'gemini-4-neon')).inputModalities,
    ['text'],
  )
  for (const [id, image, expected] of [
    ['override-on', true, ['text', 'image']],
    ['override-off', false, ['text']],
  ]) {
    const dispose = await host.root.acpProvider.registerBackend({
      ...host.backend,
      id,
      displayName: 'Override',
      capabilities: { image },
    })
    try {
      const provider = `acp-${id}`
      const models = await host.adapters.get(provider).listModels(provider)
      assert.deepEqual(models[0].inputModalities, expected)
      assert.deepEqual(
        (await host.adapters.get(provider).resolveModel(provider, 'gemini-4-neon')).inputModalities,
        expected,
      )
    } finally {
      await dispose()
    }
  }
})

it('sends inlined request images with handle text and reads bytes through the attachment store', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('shots')
  const ref = imageRef('sha256:a1b2c3d4')
  await host.turn('shots', [
    [
      { type: 'text', text: '帮我看下这张截图' },
      { type: 'image', attachment: ref },
    ],
  ])
  const rows = await host.trace()
  const prompt = prompts(rows).at(-1).params.prompt
  assert.equal(host.attachments.imageRequests.length, 1)
  const request = host.attachments.imageRequests[0]
  assert.deepEqual(
    { width: request.target.width, height: request.target.height },
    { width: 2048, height: 1024 },
  )
  assert.equal(request.target.maxBytes, 10 * 1024 * 1024)
  assert.equal(request.signal.aborted, false)
  assert.ok(prompt.some((block) => block.type === 'text' && block.text.includes('request preview')))
  const image = prompt.find((block) => block.type === 'image')
  assert.equal(image.mimeType, 'image/png')
  assert.equal(image.data, Buffer.from(`png-bytes:${ref.attachmentId}`).toString('base64'))
  assert.ok(
    prompt.some((block) => block.type === 'text' && block.text.includes('/tmp/fake-images/')),
  )
})

it('allows image-only prompts without any text', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('pure-image')
  await host.turn('pure-image', [[{ type: 'image', attachment: imageRef('sha256:ff00ff00') }]])
  const rows = await host.trace()
  const prompt = prompts(rows).at(-1).params.prompt
  assert.ok(prompt.length > 0)
  assert.ok(prompt.some((block) => block.type === 'image'))
  assert.ok(prompt.every((block) => block.type === 'image' || /^[I[]/u.test(block.text)))
})

it('keeps offloaded images as placeholders without reading bytes', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('shed')
  await host.turn('shed', [
    [
      { type: 'image', attachment: imageRef('sha256:0ff10441'), offloaded: true },
      { type: 'text', text: '回顾' },
    ],
  ])
  assert.equal(host.attachments.imageRequests.length, 0)
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.ok(
    prompt.some(
      (block) =>
        block.type === 'text' && /image omitted to fit request image limits/u.test(block.text),
    ),
  )
  assert.equal(
    prompt.some((block) => block.type === 'image'),
    false,
  )
})

it('degrades images to text-only placeholders when the backend cannot accept images', async () => {
  await open()
  host.addSession('textonly')
  await host.turn('textonly', [
    [
      { type: 'text', text: '描述一下' },
      { type: 'image', attachment: imageRef('sha256:ab12cd34') },
    ],
  ])
  assert.equal(host.attachments.imageRequests.length, 0)
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.ok(
    prompt.some(
      (block) =>
        block.type === 'text' &&
        /image omitted because this model accepts text only/u.test(block.text),
    ),
  )
  assert.equal(
    prompt.some((block) => block.type === 'image'),
    false,
  )
})

it('fails closed when a capable backend meets an unmounted attachment service', async () => {
  await open({ fixtureBehavior: 'image-capable', attachments: null })
  host.addSession('no-store')
  await assert.rejects(
    host.turn('no-store', [
      [
        { type: 'text', text: '看图' },
        { type: 'image', attachment: imageRef('sha256:99887766') },
      ],
    ]),
    (error) => error instanceof LlmError && error.code === 'UNSUPPORTED_CONTENT',
  )
  assert.equal(prompts(await host.trace()).length, 0)
})

it('forwards file uploads as resource links with handle text and falls back when no host path resolves', async () => {
  await open()
  host.addSession('docs')
  const ref = fileRef('sha256:e5f60718')
  await host.turn('docs', [
    [
      { type: 'text', text: '读这份报告' },
      { type: 'file', attachment: ref },
    ],
  ])
  let prompt = prompts(await host.trace()).at(-1).params.prompt
  const link = prompt.find((block) => block.type === 'resource_link')
  const expectedPath = `/tmp/fake-files/${ref.attachmentId.replaceAll(':', '')}/${ref.name}`
  assert.deepEqual(link, {
    type: 'resource_link',
    uri: `file://${expectedPath}`,
    name: ref.name,
    size: ref.bytes,
  })
  const handle = prompt.find(
    (block) => block.type === 'text' && block.text.includes('verbatim read-only copy'),
  )
  assert.ok(handle.text.includes(expectedPath))

  host.attachments.hideFiles = true
  await host.turn('docs', [[{ type: 'file', attachment: fileRef('sha256:11223344', 'notes.txt') }]])
  prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.equal(
    prompt.some((block) => block.type === 'resource_link'),
    false,
  )
  assert.ok(
    prompt.some(
      (block) => block.type === 'text' && block.text.includes('cannot access a readable path'),
    ),
  )
})

it('allows file-only prompts without any text', async () => {
  await open()
  host.addSession('pure-file')
  await host.turn('pure-file', [[{ type: 'file', attachment: fileRef('sha256:beefcafe') }]])
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.ok(prompt.some((block) => block.type === 'resource_link'))
  assert.ok(blockText(prompt).length > 0)
})

it('mounts skill-filesystem on the preset by default and honors skills config', async () => {
  await open()
  const plugins = host.presets.get('acp').plugins
  assert.deepEqual(plugins, [{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' }])
  const dispose = await host.root.acpProvider.registerBackend({
    ...host.backend,
    id: 'custom',
    displayName: 'Custom',
    skills: { customSkillDirs: ['/opt/skills', '/opt/more'] },
  })
  try {
    assert.deepEqual(host.presets.get('acp-custom').plugins, [
      {
        id: 'skill-filesystem',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { customSkillDirs: ['/opt/skills', '/opt/more'] },
      },
    ])
  } finally {
    await dispose()
  }
  const disposeOff = await host.root.acpProvider.registerBackend({
    ...host.backend,
    id: 'noskill',
    displayName: 'No skills',
    skills: { enabled: false },
  })
  try {
    assert.deepEqual(host.presets.get('acp-noskill').plugins, [])
  } finally {
    await disposeOff()
  }
})

it('keeps pure attachment prompts from being rejected as empty', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('mixed')
  await host.turn('mixed', [
    [
      { type: 'text', text: '综合' },
      { type: 'image', attachment: imageRef('sha256:1a2b3c4d') },
      { type: 'file', attachment: fileRef('sha256:2b3c4d5e') },
    ],
  ])
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.ok(prompt.some((block) => block.type === 'image'))
  assert.ok(prompt.some((block) => block.type === 'resource_link'))
  assert.ok(prompt.some((block) => block.type === 'text' && block.text === '综合'))
})

it('still reads a re-attached image whose earlier occurrence was offloaded', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('reattach')
  const ref = imageRef('sha256:5eed5eed')
  await host.turn('reattach', [[{ type: 'image', attachment: ref, offloaded: true }]])
  host.attachments.imageRequests.length = 0
  await host.turn('reattach', [[{ type: 'image', attachment: ref }]])
  assert.equal(host.attachments.imageRequests.length, 1)
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.ok(prompt.some((block) => block.type === 'image'))
  assert.equal(
    prompt.filter((block) => block.type === 'text' && /image omitted/u.test(block.text)).length,
    0,
  )
})

it('scopes offload marks to the occurrence inside one message', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('partial')
  const shared = imageRef('sha256:c0ffee00')
  const chunks = await host.turn('partial', [
    [
      { type: 'image', attachment: shared },
      { type: 'image', attachment: shared, offloaded: true },
    ],
  ])
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.equal(prompt.filter((block) => block.type === 'image').length, 1)
  assert.equal(
    prompt.filter(
      (block) =>
        block.type === 'text' && /image omitted to fit request image limits/u.test(block.text),
    ).length,
    1,
  )
  assert.equal(host.attachments.imageRequests.length, 1)
})

it('recovers file links after the host projected file blocks into handle text', async () => {
  await open()
  host.addSession('projected')
  const ref = fileRef('sha256:d0c5d0c5', 'plan.md')
  await host.turn(
    'projected',
    [
      [
        { type: 'text', text: 'review this plan' },
        { type: 'file', attachment: ref },
      ],
    ],
    { projectFiles: true },
  )
  const rows = await host.trace()
  const prompt = prompts(rows).at(-1).params.prompt
  const expectedPath = `/tmp/fake-files/${ref.attachmentId.replaceAll(':', '')}/${ref.name}`
  assert.deepEqual(prompt, [
    { type: 'text', text: 'review this plan' },
    {
      type: 'resource_link',
      uri: `file://${expectedPath}`,
      name: ref.name,
      size: ref.bytes,
    },
    {
      type: 'text',
      text: `[File "plan.md" (48120 bytes, sha256:d0c5d0c5): verbatim read-only copy saved at ${JSON.stringify(expectedPath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]`,
    },
  ])
})

it('recovers a pure-file prompt after the host projected the file block into text', async () => {
  await open()
  host.addSession('projected-only')
  const ref = fileRef('sha256:badfade42', 'notes.txt')
  await host.turn('projected-only', [[{ type: 'file', attachment: ref }]], {
    projectFiles: true,
  })
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.equal(prompt[0].type, 'resource_link')
  assert.match(prompt[1].text, /verbatim read-only copy/u)
})

it('reads request images with the caller-provided signal and an ordered prompt array', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  host.addSession('ordered')
  const controller = new AbortController()
  const ref = imageRef('sha256:0ddba115', { name: 'shot.png' })
  await host.turn(
    'ordered',
    [
      [
        { type: 'text', text: '帮我看下这张截图' },
        { type: 'image', attachment: ref },
      ],
    ],
    { signal: controller.signal },
  )
  assert.equal(host.attachments.imageRequests.length, 1)
  assert.equal(host.attachments.imageRequests[0].signal, controller.signal)
  const prompt = prompts(await host.trace()).at(-1).params.prompt
  assert.equal(prompt.length, 3)
  assert.equal(prompt[0].text, '帮我看下这张截图')
  assert.match(prompt[1].text, /^Image "shot\.png"/u)
  assert.equal(prompt[2].type, 'image')
  assert.equal(prompt[2].data, Buffer.from(`png-bytes:${ref.attachmentId}`).toString('base64'))
})

it('lets capabilities.image: false override a negotiated image-capable backend', async () => {
  await open({ fixtureBehavior: 'image-capable' })
  const dispose = await host.root.acpProvider.registerBackend({
    ...host.backend,
    id: 'clamp-text',
    displayName: 'Clamp to text',
    capabilities: { image: false },
  })
  try {
    const provider = 'acp-clamp-text'
    const adapter = host.adapters.get(provider)
    assert.deepEqual((await adapter.listModels(provider))[0].inputModalities, ['text'])
    assert.deepEqual((await adapter.resolveModel(provider, 'gemini-4-neon')).inputModalities, [
      'text',
    ])
  } finally {
    await dispose()
  }
})
