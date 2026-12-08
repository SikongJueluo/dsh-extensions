import { createHash } from 'node:crypto'
import { readFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { antigravityDialect, parseCatalog, qoderDialect } from '../src/dialect.ts'
import { AcpLlmAdapter } from '../src/adapter.ts'
import plugin from '../src/index.js'
import { AcpRuntime } from '../src/runtime.ts'
import { openCatalogCache, openMappings } from '../src/storage.ts'
import { makeCatalogCache, makeHost } from './fixtures/host.mjs'

const select = (id, currentValue, values) => ({
  id,
  currentValue,
  type: 'select',
  options: values.map((value) => ({ value, name: value.toUpperCase() })),
})
const wire = {
  configOptions: [
    select('model', 'neon', ['neon', 'opus', 'no-effort']),
    select('thought_level', 'high', ['low', 'high', 'xhigh']),
  ],
  models: {
    currentModelId: 'neon-high',
    availableModels: ['neon-low', 'neon-high', 'neon-xhigh', 'opus-high', 'no-effort'].map(
      (modelId) => ({ modelId, name: modelId }),
    ),
  },
}

const user = (text) => ({ id: text, role: 'user', content: [{ type: 'text', text }] })
const source = () => ({
  cwd: '/work',
  mode: 'plan',
  agent: { session: {} },
  inputs: new Map([
    ['second', user('second')],
    ['third', user('third')],
    ['image-ask', user('image-ask')],
  ]),
})

describe('ACP adapter boundary', () => {
  const options = {
    model: 'neon',
    provider: 'acp-fake',
    sessionId: 's',
    messages: [
      user('first'),
      { role: 'assistant', content: [] },
      user('second'),
      { role: 'developer', content: [] },
      user('third'),
      { ...user('system reminder'), source: { kind: 'runtime-context' } },
      { role: 'developer', content: [] },
    ],
  }
  it('forwards only new user content and preserves block order across interleaved kinds', async () => {
    const adapter = new AcpLlmAdapter(
      { id: 'fake', displayName: 'Fake' },
      {
        catalog: async () => antigravityDialect.parseCatalog(wire),
        async prompt(turn, update) {
          expect(turn.prompt).toEqual([
            { type: 'text', text: 'second' },
            { type: 'text', text: '\n' },
            { type: 'text', text: 'third' },
          ])
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't' } })
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'foo', status: 'completed' })
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } })
          update({ sessionUpdate: 'usage_update', size: 1024, used: 100 })
          return {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 101,
              outputTokens: 22,
              thoughtTokens: 12,
              cachedReadTokens: 17,
              cachedWriteTokens: 1,
              totalTokens: 141,
            },
          }
        },
      },
      source,
    )
    const chunks = await Array.fromAsync(adapter.stream(options))
    expect(chunks.filter((c) => c.type === 'block-end').map((c) => c.block.type)).toEqual([
      'reasoning',
      'text',
    ])
    expect(
      chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.text)
        .join(''),
    ).toBe('ab')
    expect(chunks.at(-2)).toEqual({
      type: 'usage',
      usage: { inputTokens: 100, outputTokens: 22, reasoningTokens: 12, totalTokens: 122 },
    })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(await adapter.resolveModel('acp-fake', 'neon')).toMatchObject({
      context: { contextWindow: 1024 },
    })
    expect(await adapter.resolveModel('acp-fake', 'opus')).not.toHaveProperty('context')
  })
  it('reads the active permission again if the turn waits before dispatch', async () => {
    let mode = 'auto'
    const adapter = new AcpLlmAdapter(
      {},
      {
        catalog: async () => antigravityDialect.parseCatalog(wire),
        async prompt(turn) {
          mode = 'plan'
          expect(turn.mode).toBe('plan')
          return { stopReason: 'end_turn' }
        },
      },
      () => ({ ...source(), mode }),
    )
    await Array.fromAsync(adapter.stream(options))
  })
  it('delivers live deltas and waits for prompt cleanup when the consumer leaves', async () => {
    const cancelled = Promise.withResolvers()
    const cleanup = Promise.withResolvers()
    const adapter = new AcpLlmAdapter(
      {},
      {
        catalog: async () => antigravityDialect.parseCatalog(wire),
        async prompt(turn, update) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live' } })
          turn.signal.addEventListener('abort', cancelled.resolve, { once: true })
          await cancelled.promise
          await cleanup.promise
          return { stopReason: 'cancelled' }
        },
      },
      source,
    )
    const stream = adapter.stream(options)
    expect((await stream.next()).value.type).toBe('block-start')
    expect((await stream.next()).value).toMatchObject({ type: 'text-delta', text: 'live' })
    const returned = stream.return()
    try {
      await cancelled.promise
      const state = await Promise.race([returned.then(() => 'returned'), setImmediate('pending')])
      expect(state).toBe('pending')
    } finally {
      cleanup.resolve()
      await returned
    }
  })
  it('does not send title, missing-session or stale prompts to ACP', async () => {
    const adapter = new AcpLlmAdapter(
      {},
      {
        catalog: async () => antigravityDialect.parseCatalog(wire),
        prompt() {
          throw new Error('unexpected call')
        },
      },
      source,
    )
    for (const changes of [
      { purpose: 'title' },
      { sessionId: undefined },
      { messages: [user('old'), { role: 'assistant', content: [] }] },
    ]) {
      await expect(
        Array.fromAsync(adapter.stream({ ...options, ...changes })),
      ).rejects.toMatchObject({ name: 'LlmError' })
    }
  })
  it('projects image blocks into text-only placeholders for a text-only backend', async () => {
    const sent = []
    const adapter = new AcpLlmAdapter(
      {},
      {
        catalog: async () => antigravityDialect.parseCatalog(wire),
        async prompt(turn) {
          sent.push(...turn.prompt)
          return { stopReason: 'end_turn' }
        },
      },
      () => ({
        cwd: '/work',
        mode: 'plan',
        inputs: new Map([
          [
            'image-ask',
            {
              id: 'image-ask',
              role: 'user',
              content: [
                { type: 'text', text: 'describe' },
                {
                  type: 'image',
                  attachment: {
                    attachmentId: 'sha256:0123feed',
                    mediaType: 'image/png',
                    bytes: 3,
                    width: 8,
                    height: 8,
                  },
                },
              ],
            },
          ],
        ]),
      }),
    )
    await Array.fromAsync(
      adapter.stream({
        ...options,
        messages: [
          {
            id: 'image-ask',
            role: 'user',
            content: [{ type: 'text', text: 'describe' }, { type: 'image' }],
          },
        ],
      }),
    )
    expect(sent).toHaveLength(2)
    expect(sent[0]).toEqual({ type: 'text', text: 'describe' })
    expect(sent[1].type).toBe('text')
    expect(sent[1].text).toContain('image omitted because this model accepts text only')
  })
})

describe('ACP catalogs', () => {
  it('crosses advertised base and expanded ids without leaking efforts to another model', () => {
    const catalog = antigravityDialect.parseCatalog(wire)
    expect(catalog.defaultModel).toBe('neon')
    expect(catalog.models.map((m) => [m.id, m.efforts?.map((e) => e.id), m.defaultEffort])).toEqual(
      [
        ['neon', ['low', 'high', 'xhigh'], 'high'],
        ['opus', ['high'], 'high'],
        ['no-effort', undefined, undefined],
      ],
    )
    expect(antigravityDialect.sessionNewMeta('append only')).toEqual({
      antigravity: { systemPrompt: { append: 'append only' } },
    })
  })
  it('honors semantic config categories with opaque control ids and keeps efforts scoped to the active model', () => {
    const catalog = parseCatalog({
      configOptions: [
        select('model', 'wrong', ['wrong']),
        { ...select('vendor-choice', 'a-fast', ['a-fast', 'b']), category: 'model' },
        { ...select('budget', 'tiny', ['tiny', 'super']), category: 'thought_level' },
      ],
    })
    expect(catalog).toMatchObject({
      defaultModel: 'a-fast',
      models: [
        {
          id: 'a-fast',
          efforts: [
            { id: 'tiny', name: 'TINY' },
            { id: 'super', name: 'SUPER' },
          ],
          defaultEffort: 'tiny',
        },
        { id: 'b', name: 'B' },
      ],
    })
    expect(catalog.models[1]).not.toHaveProperty('efforts')
  })
  it('uses an advertised reasoning_effort control when a backend omits categories', () => {
    const catalog = parseCatalog({
      models: wire.models,
      configOptions: [select('reasoning_effort', 'budget-3', ['budget-1', 'budget-3'])],
    })
    expect(catalog.models.find((m) => m.id === 'neon-high')).toMatchObject({
      efforts: [{ id: 'budget-1' }, { id: 'budget-3' }],
      defaultEffort: 'budget-3',
    })
    expect(catalog.models.find((m) => m.id === 'neon-low')).not.toHaveProperty('efforts')
  })
  it('keeps generic model ids opaque instead of interpreting vendor effort suffixes', () => {
    const catalog = parseCatalog({ models: wire.models })
    expect(catalog.models[0]).toEqual({ id: 'neon-low', name: 'neon-low' })
    expect(catalog.defaultModel).toBe('neon-high')
    expect(() => parseCatalog({})).toThrow(/catalog|model/iu)
  })
})

let host
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

async function journalRows(path) {
  let contents
  try {
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return contents
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function started(rows) {
  return rows.filter(({ event }) => event === 'start')
}

function makeRuntime(fixture, { command = process.execPath, args, cache, mappings }) {
  return new AcpRuntime(
    { id: 'qoder', displayName: 'Qoder', command, args, dialect: qoderDialect },
    mappings ?? { get: async () => undefined, put: async () => {} },
    fixture.root,
    new WeakMap(),
    () => undefined,
    cache,
  )
}

describe('ACP persistent catalog cache', () => {
  it('writes the probed catalog into the catalog domain and leaves the mapping domain alone', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-cache.ndjson')
    const args = [FAKE, journal, 'qoder']
    const cache = await openCatalogCache(host.root)
    const runtime = makeRuntime(host, { args, cache })
    try {
      const catalog = await runtime.catalog()
      expect(catalog.defaultModel).toBe('smodel')
      expect(catalog.promptCapabilities).toEqual({ image: true, embeddedContext: true })
    } finally {
      await runtime.dispose()
    }
    const rows = host.storageRows('acp_provider_catalog')
    expect(rows).toHaveLength(1)
    const [key, row] = rows[0]
    expect(key).toBe(
      createHash('sha256')
        .update(JSON.stringify(['qoder', process.execPath, args]))
        .digest('hex'),
    )
    expect(row).toMatchObject({ backendId: 'qoder', command: process.execPath, args })
    expect(row.catalog.models.map(({ id }) => id)).toEqual(['smodel'])
    expect(row.catalog.defaultEffort).toBe('xhigh')
    expect(row.catalog.models[0].efforts.map(({ id }) => id)).toEqual([
      'xhigh',
      'high',
      'low',
      'max',
      'medium',
    ])
    expect(row.catalog.promptCapabilities).toEqual({ image: true, embeddedContext: true })
    expect(typeof row.updatedAt).toBe('number')
    expect(host.storageRows('acp_provider')).toEqual([])
  })

  it('serves a stopped backend from the cache without starting a process', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-warm.ndjson')
    const args = [FAKE, journal, 'qoder']
    const cache = makeCatalogCache()
    const first = makeRuntime(host, { args, cache })
    try {
      await first.catalog()
    } finally {
      await first.dispose()
    }
    const warm = await journalRows(journal)
    expect(started(warm)).toHaveLength(1)
    const second = makeRuntime(host, { args, cache })
    try {
      const catalog = await second.catalog()
      expect(catalog.defaultModel).toBe('smodel')
      expect(catalog.defaultEffort).toBe('xhigh')
      expect(catalog.promptCapabilities).toEqual({ image: true, embeddedContext: true })
    } finally {
      await second.dispose()
    }
    expect(await journalRows(journal)).toEqual(warm)
  })

  it('reprobes when the command or the argv changes', async () => {
    host = await makeHost(plugin, { qoder: true })
    const cache = makeCatalogCache()
    const journal = join(host.directory, 'wire-argv.ndjson')
    const args = [FAKE, journal, 'qoder']
    const first = makeRuntime(host, { args, cache })
    try {
      await first.catalog()
    } finally {
      await first.dispose()
    }
    expect(started(await journalRows(journal))).toHaveLength(1)
    const moved = [FAKE, join(host.directory, 'wire-argv-moved.ndjson'), 'qoder']
    const second = makeRuntime(host, { args: moved, cache })
    try {
      await second.catalog()
    } finally {
      await second.dispose()
    }
    expect(started(await journalRows(moved[1]))).toHaveLength(1)
    const alias = join(host.directory, 'node-alias')
    await symlink(process.execPath, alias)
    const third = makeRuntime(host, { command: alias, args, cache })
    try {
      await third.catalog()
    } finally {
      await third.dispose()
    }
    expect(started(await journalRows(journal))).toHaveLength(2)
    expect(cache.rows.size).toBe(3)
  })

  it('refreshes the cached catalog when a real session is created', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-session.ndjson')
    const args = [FAKE, journal, 'qoder']
    const cache = await openCatalogCache(host.root)
    const mappings = await openMappings(host.root)
    await cache.put('qoder', process.execPath, args, {
      models: [{ id: 'stale', name: 'stale' }],
    })
    const runtime = makeRuntime(host, { args, cache, mappings })
    const session = host.root.sessions.create('cache-session', {
      meta: { cwd: host.directory, agentPreset: 'acp-qoder' },
    })
    const turn = (text) => ({
      sessionId: 'cache-session',
      cwd: host.directory,
      mode: 'dontAsk',
      model: 'smodel',
      effort: 'xhigh',
      prompt: [{ type: 'text', text }],
      agent: { session },
      signal: new AbortController().signal,
    })
    try {
      const response = await runtime.prompt(turn('hello'), () => {})
      expect(response.stopReason).toBe('end_turn')
    } finally {
      await runtime.dispose()
    }
    const catalogRows = host.storageRows('acp_provider_catalog')
    expect(catalogRows).toHaveLength(1)
    expect(catalogRows[0][1].catalog.models.map(({ id }) => id)).toEqual(['smodel'])
    expect(catalogRows[0][1].catalog.defaultEffort).toBe('xhigh')
    expect(catalogRows[0][1].catalog.promptCapabilities).toEqual({
      image: true,
      embeddedContext: true,
    })
    const mappingRows = host.storageRows('acp_provider')
    expect(mappingRows).toHaveLength(1)
    expect(mappingRows[0][1]).toMatchObject({ backendId: 'qoder', cwd: host.directory })
  })

  it('keeps serving the live catalog when the cache cannot be read or written', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-broken.ndjson')
    const args = [FAKE, journal, 'qoder']
    const cache = makeCatalogCache()
    cache.failReads = true
    cache.failWrites = true
    const runtime = makeRuntime(host, { args, cache })
    try {
      const catalog = await runtime.catalog()
      expect(catalog.defaultModel).toBe('smodel')
      expect(catalog.defaultEffort).toBe('xhigh')
    } finally {
      await runtime.dispose()
    }
    expect(started(await journalRows(journal))).toHaveLength(1)
  })

  it('refreshes the cached catalog when an existing session is resumed on a new process', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-resume.ndjson')
    const args = [FAKE, journal, 'qoder']
    const cache = await openCatalogCache(host.root)
    const mappings = await openMappings(host.root)
    const session = host.root.sessions.create('resumed-session', {
      meta: { cwd: host.directory, agentPreset: 'acp-qoder' },
    })
    const turn = (text) => ({
      sessionId: 'resumed-session',
      cwd: host.directory,
      mode: 'dontAsk',
      model: 'smodel',
      effort: 'xhigh',
      prompt: [{ type: 'text', text }],
      agent: { session },
      signal: new AbortController().signal,
    })
    const first = makeRuntime(host, { args, cache, mappings })
    try {
      await first.prompt(turn('first'), () => {})
    } finally {
      await first.dispose()
    }
    expect(host.storageRows('acp_provider')).toHaveLength(1)
    await cache.put('qoder', process.execPath, args, { models: [{ id: 'stale', name: 'stale' }] })
    const second = makeRuntime(host, { args, cache, mappings })
    try {
      await second.prompt(turn('second'), () => {})
    } finally {
      await second.dispose()
    }
    const rows = await journalRows(journal)
    expect(started(rows)).toHaveLength(2)
    const methods = rows.map(({ method }) => method).filter((method) => method !== undefined)
    const resumed = methods.indexOf('session/resume')
    expect(resumed).toBeGreaterThan(-1)
    expect(methods.slice(resumed)).toContain('session/new')
    const cached = host.storageRows('acp_provider_catalog')
    expect(cached).toHaveLength(1)
    expect(cached[0][1].catalog.models.map(({ id }) => id)).toEqual(['smodel'])
    expect(cached[0][1].catalog.defaultEffort).toBe('xhigh')
  })

  it('keeps serving after a probe session cannot be closed', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-probe-close.ndjson')
    const args = [FAKE, journal, 'reject-probe-close']
    const runtime = new AcpRuntime(
      { id: 'plain', displayName: 'Plain', command: process.execPath, args },
      { get: async () => undefined, put: async () => {} },
      host.root,
      new WeakMap(),
      () => undefined,
      makeCatalogCache(),
    )
    try {
      const first = await runtime.catalog()
      expect(first.defaultModel).toBeDefined()
      expect(await runtime.catalog()).toEqual(first)
    } finally {
      await runtime.dispose()
    }
    expect(started(await journalRows(journal))).toHaveLength(1)
  })

  it('still mounts and probes live when the catalog domain cannot be opened', async () => {
    host = await makeHost(plugin, { qoder: true, catalogDomainUnavailable: true })
    expect(host.adapters.has('acp-qoder')).toBe(true)
    expect(host.presets.get('acp-qoder').policy.models.exclusive).toBe(true)
    const models = await host.adapterFor('acp-qoder').listModels('acp-qoder')
    expect(models.map(({ id }) => id)).toContain('smodel')
    expect(host.storageRows('acp_provider_catalog')).toEqual([])
  })
})
