import { setImmediate } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { antigravityDialect, parseCatalog } from '../src/dialect.ts'
import { AcpLlmAdapter } from '../src/adapter.ts'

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
      usage: {
        inputTokens: 101,
        outputTokens: 22,
        reasoningTokens: 12,
        cacheReadTokens: 17,
        cacheWriteTokens: 1,
        totalTokens: 141,
      },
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
