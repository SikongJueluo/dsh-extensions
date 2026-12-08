import assert from 'node:assert/strict'
import { it } from 'vitest'
import { AcpLlmAdapter } from '../src/adapter.ts'

const user = (text) => ({ id: text, role: 'user', content: [{ type: 'text', text }] })
const session = () => ({
  cwd: '/work',
  mode: 'plan',
  agent: { session: {} },
  inputs: new Map([['ask', user('ask')]]),
})

function adapterFor(updates, options = {}) {
  const result = options.result ?? { stopReason: 'end_turn' }
  const catalog = options.catalog ?? { models: [] }
  return new AcpLlmAdapter(
    { id: 'fake', displayName: 'Fake' },
    {
      catalog: async () => catalog,
      async prompt(_turn, emit) {
        for (const update of updates) emit(update)
        return result
      },
    },
    session,
  )
}

const options = {
  model: 'neon',
  provider: 'acp-fake',
  sessionId: 's',
  messages: [user('ask')],
}

const textChunks = (...chunks) =>
  chunks.map((chunk) => ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: chunk },
  }))

const usageUpdate = (used, size) => ({
  sessionUpdate: 'usage_update',
  ...(used === undefined ? {} : { used }),
  ...(size === undefined ? {} : { size }),
})

const usageResult = (usage) => ({ stopReason: 'end_turn', usage })

/** Mirrors the turn-usage invariant that gates every usage chunk in `@deepseek-ai/dsh-token-meter`. */
function assertNormalizable(usage) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = usage
  assert.ok(Number.isSafeInteger(inputTokens) && inputTokens >= 0, 'inputTokens')
  assert.ok(Number.isSafeInteger(outputTokens) && outputTokens >= 0, 'outputTokens')
  const knownPrompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  assert.ok(usage.totalTokens - outputTokens >= knownPrompt, 'totalTokens covers the prompt')
  if (cacheReadTokens !== undefined && cacheWriteTokens !== undefined)
    assert.equal(usage.totalTokens - outputTokens, knownPrompt)
  assert.ok((reasoningTokens ?? 0) <= outputTokens, 'reasoningTokens fit the output')
}

function textOf(chunks) {
  return chunks
    .filter(({ type }) => type === 'text-delta')
    .map(({ text }) => text)
    .join('')
}

it('rewrites file targets split across message chunks and keeps code spans intact', async () => {
  const adapter = adapterFor([
    ...textChunks(
      '[adapter.ts](file:/',
      '//home/u/adapter.ts#L10-L20) 和 [a b.md](<file:///home/',
      'u/a b.md>)',
    ),
    ...textChunks('\n```md\n[a](file:///home/u/a.md)\n```\n`[b](file:///home/u/b.md)`'),
  ])
  const chunks = await Array.fromAsync(adapter.stream(options))
  const expected =
    '[adapter.ts](/home/u/adapter.ts#L10-L20) 和 [a b.md](</home/u/a b.md>)' +
    '\n```md\n[a](file:///home/u/a.md)\n```\n`[b](file:///home/u/b.md)`'
  assert.equal(textOf(chunks), expected)
  assert.equal(chunks.find(({ type }) => type === 'block-end').block.text, expected)
})

it('flushes a held target at block end before the next block starts', async () => {
  const adapter = adapterFor([
    ...textChunks('[a](file:/'),
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
  ])
  const chunks = await Array.fromAsync(adapter.stream(options))
  assert.equal(textOf(chunks), '[a](file:/')
  assert.deepEqual(
    chunks
      .filter(({ type }) => type === 'block-start')
      .map(({ index, blockType }) => [index, blockType]),
    [
      [0, 'text'],
      [1, 'reasoning'],
    ],
  )
})

it('flushes a held target before surfacing a backend failure', async () => {
  const adapter = new AcpLlmAdapter(
    { id: 'fake', displayName: 'Fake' },
    {
      catalog: async () => ({ models: [] }),
      async prompt(_turn, emit) {
        emit(...textChunks('[a](file:/'))
        throw new Error('connection dropped')
      },
    },
    session,
  )
  const chunks = []
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  }, /connection dropped/u)
  assert.equal(textOf(chunks), '[a](file:/')
})

it('collapses a multi-step accumulated prompt onto the usage_update.used window', async () => {
  const adapter = adapterFor([usageUpdate(42000, 1048576), ...textChunks('done')], {
    result: usageResult({
      inputTokens: 38000,
      outputTokens: 1200,
      cachedReadTokens: 8000,
      cachedWriteTokens: 0,
      thoughtTokens: 800,
      totalTokens: 47200,
    }),
  })
  const chunks = await Array.fromAsync(adapter.stream(options))
  const usage = chunks.find(({ type }) => type === 'usage').usage
  assert.deepEqual(usage, {
    inputTokens: 42000,
    outputTokens: 1200,
    totalTokens: 43200,
    reasoningTokens: 800,
  })
  assertNormalizable(usage)
})

it('keeps the mapped usage when the step stays inside the reported window', async () => {
  const adapter = adapterFor([usageUpdate(42000, 1048576), ...textChunks('done')], {
    result: usageResult({
      inputTokens: 30000,
      outputTokens: 1200,
      cachedReadTokens: 4000,
      cachedWriteTokens: 100,
      thoughtTokens: 800,
      totalTokens: 35300,
    }),
  })
  const usage = (await Array.fromAsync(adapter.stream(options))).find(
    ({ type }) => type === 'usage',
  ).usage
  assert.deepEqual(usage, {
    inputTokens: 30000,
    outputTokens: 1200,
    totalTokens: 35300,
    cacheReadTokens: 4000,
    cacheWriteTokens: 100,
    reasoningTokens: 800,
  })
  assertNormalizable(usage)
})

it('keeps the mapped usage when the backend reports no used window', async () => {
  const adapter = adapterFor([usageUpdate(undefined, 1048576), ...textChunks('done')], {
    result: usageResult({
      inputTokens: 11,
      outputTokens: 7,
      cachedReadTokens: 2,
      cachedWriteTokens: 1,
      thoughtTokens: 3,
      totalTokens: 18,
    }),
  })
  const usage = (await Array.fromAsync(adapter.stream(options))).find(
    ({ type }) => type === 'usage',
  ).usage
  assert.deepEqual(usage, {
    inputTokens: 11,
    outputTokens: 7,
    totalTokens: 18,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
  })
})

it('supplements a missing prompt usage from the reported window', async () => {
  const adapter = adapterFor([usageUpdate(42000, 1048576), ...textChunks('done')], {
    stopReason: 'end_turn',
  })
  const usage = (await Array.fromAsync(adapter.stream(options))).find(
    ({ type }) => type === 'usage',
  ).usage
  assert.deepEqual(usage, { inputTokens: 42000, outputTokens: 0, totalTokens: 42000 })
  assertNormalizable(usage)
})

it('drops reasoning tokens that exceed the output when collapsing', async () => {
  const adapter = adapterFor([usageUpdate(1000), ...textChunks('done')], {
    result: usageResult({
      inputTokens: 900,
      outputTokens: 200,
      cachedReadTokens: 500,
      thoughtTokens: 300,
      totalTokens: 1600,
    }),
  })
  const usage = (await Array.fromAsync(adapter.stream(options))).find(
    ({ type }) => type === 'usage',
  ).usage
  assert.deepEqual(usage, { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 })
  assertNormalizable(usage)
})

it('reports the newest used window and the last reported size as the context window', async () => {
  const adapter = adapterFor(
    [usageUpdate(10, 2048), usageUpdate(20), usageUpdate(undefined, 4096), ...textChunks('done')],
    { catalog: { models: [{ id: 'neon', name: 'Neon' }] } },
  )
  const chunks = await Array.fromAsync(adapter.stream(options))
  assert.deepEqual(chunks.find(({ type }) => type === 'usage')?.usage, {
    inputTokens: 20,
    outputTokens: 0,
    totalTokens: 20,
  })
  assert.deepEqual((await adapter.resolveModel('acp-fake', 'neon')).context, {
    contextWindow: 4096,
  })
})
