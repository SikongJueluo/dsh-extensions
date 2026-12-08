import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, it } from 'vitest'
import { createAssistantMessage, createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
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

it('registers the built-in preset eagerly but starts processes lazily and tears down external registrations with their owner', async () => {
  await open()
  assert.equal(host.presets.get('acp').policy.models.exclusive, true)
  assert.deepEqual(host.presets.get('acp').policy.models.allowProviders, ['acp-antigravity'])
  assert.equal(host.presets.get('acp').policy.features.writeAccessUi, undefined)
  assert.equal(host.presets.get('acp').policy.features.handoffDefaultPreset, 'personal')
  assert.equal((await host.trace()).length, 0)
  const owner = await host.root.plugin(async (ctx) => {
    await ctx.inject(['acpProvider'], async (scope) => {
      await scope.acpProvider.registerBackend({
        id: 'other',
        displayName: 'Other',
        ...host.backend,
      })
    })
  })
  assert.ok(host.presets.has('acp-other'))
  assert.deepEqual(host.presets.get('acp-other').policy.models.allowProviders, ['acp-other'])
  await host.adapters.get('acp-other').listModels('acp-other')
  assert.equal((await host.trace()).filter((row) => row.event === 'start').length, 1)
  await owner.dispose()
  assert.equal(host.presets.has('acp-other'), false)
  assert.equal(host.adapters.has('acp-other'), false)
  await host.waitWire((row) => row.event === 'SIGTERM')
  assert.ok(host.adapters.has('acp-antigravity'))
})

it('initializes a blank ACP session from its discovered default without choosing a model for ordinary sessions', async () => {
  await open()
  const ordinary = host.addSession('ordinary', 'workspace-write', 'personal')
  await host.root.serial('agent/created', { agent: ordinary.agent, source: 'startup' })
  assert.deepEqual(ordinary.selections, [])
  assert.deepEqual(await host.trace(), [])
  const acp = host.addSession('new-acp')
  await host.root.serial('agent/created', { agent: acp.agent, source: 'startup' })
  assert.deepEqual(acp.selections, [
    { provider: 'acp-antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
  ])
})

function deltas(chunks, kind) {
  return chunks
    .filter(({ type }) => type === kind)
    .map(({ text }) => text)
    .join('')
}
function prompts(rows) {
  return rows.filter(({ method }) => method === 'session/prompt')
}
function lastPrompt(rows) {
  return prompts(rows).at(-1).params.sessionId
}

async function registerFixtureBackend(behavior) {
  return host.root.acpProvider.registerBackend({
    ...host.backend,
    id: 'fixture',
    displayName: 'Protocol fixture',
    args: [...host.backend.args, behavior],
  })
}

it('runs a generic backend using advertised categories with opaque IDs and effort values', async () => {
  await open()
  const dispose = await registerFixtureBackend('opaque-controls')
  try {
    const provider = 'acp-fixture'
    const adapter = host.adapters.get(provider)
    assert.deepEqual(
      (await adapter.listModels(provider)).map(({ id }) => id),
      ['fixture-a', 'fixture-b'],
    )
    const info = await adapter.resolveModel(provider, 'fixture-a')
    assert.deepEqual(
      info.reasoning.efforts.map(({ id }) => id),
      ['brief', 'deep'],
    )
    host.addSession('opaque', 'read-only', provider)
    const chunks = await host.turn('opaque', 'opaque controls', {
      provider,
      model: 'fixture-a',
      reasoningEffort: 'deep',
    })
    assert.equal(deltas(chunks, 'text-delta'), 'reply:opaque controls')
    await host.turn('opaque', 'switch model', {
      provider,
      model: 'fixture-b',
      reasoningEffort: undefined,
    })
    const trace = await host.trace()
    const prompt = trace.findLastIndex((row) => row.method === 'session/prompt')
    assert.ok(prompt >= 0)
    const sent = trace
      .slice(0, prompt)
      .filter((row) => row.method === 'session/set_config_option')
      .map(({ params }) => [params.configId, params.value])
      .toSorted(([a], [b]) => a.localeCompare(b))
    assert.deepEqual(sent, [
      ['o-17', 'fixture-b'],
      ['o-25', 'deep'],
      ['o-38', 'plan'],
    ])
  } finally {
    await dispose()
  }
})

it('can list a model-only backend but refuses a prompt without an enforceable permission mode', async () => {
  await open()
  const dispose = await registerFixtureBackend('model-only')
  try {
    const provider = 'acp-fixture'
    assert.deepEqual(
      (await host.adapters.get(provider).listModels(provider)).map(({ id }) => id),
      ['fixture-a', 'fixture-b'],
    )
    host.addSession('unsupported', 'read-only', provider)
    await assert.rejects(
      host.turn('unsupported', 'must not send', {
        provider,
        model: 'fixture-a',
        reasoningEffort: undefined,
      }),
      (err) => err instanceof LlmError && /permission mode/iu.test(err.message),
    )
    const rows = await host.trace()
    assert.equal(prompts(rows).length, 0)
    assert.equal(
      rows.some(
        (row) =>
          row.method === 'session/set_mode' ||
          (row.method === 'session/set_config_option' && row.params.configId !== 'o-17'),
      ),
      false,
    )
  } finally {
    await dispose()
  }
})

it('sets advertised legacy model and mode using their distinct ACP methods', async () => {
  await open()
  const dispose = await registerFixtureBackend('legacy-controls')
  try {
    const provider = 'acp-fixture'
    host.addSession('legacy', 'read-only', provider)
    const chunks = await host.turn('legacy', 'legacy methods', {
      provider,
      model: 'fixture-b',
      reasoningEffort: undefined,
    })
    assert.equal(deltas(chunks, 'text-delta'), 'reply:legacy methods')
    const rows = await host.trace()
    const sessionId = lastPrompt(rows)
    const controls = rows.slice(
      0,
      rows.findIndex((row) => row.method === 'session/prompt'),
    )
    assert.ok(
      controls.some(
        (row) =>
          row.method === 'session/set_model' &&
          row.params.modelId === 'fixture-b' &&
          row.params.sessionId === sessionId,
      ),
    )
    assert.ok(
      controls.some(
        (row) =>
          row.method === 'session/set_mode' &&
          row.params.modeId === 'plan' &&
          row.params.sessionId === sessionId,
      ),
    )
    assert.equal(
      rows.some((row) => row.method === 'session/set_config_option'),
      false,
    )
  } finally {
    await dispose()
  }
})

it('does not replay a superseded permission upgrade after an outstanding model selection completes', async () => {
  await open({ fixtureBehavior: 'delay-model' })
  host.addSession('rapid', 'read-only')
  await host.turn('rapid', 'initial')
  const mark = (await host.trace()).length
  const abort = new AbortController()
  const pending = host.turn('rapid', 'hold', { model: 'claude-opus-5-5', signal: abort.signal })
  try {
    await host.waitWire((row) => row.event === 'model-held')
    const upgraded = host.changePermission('rapid', 'danger-full-access')
    await nextTurn()
    const downgraded = host.changePermission('rapid', 'read-only')
    await nextTurn()
    const [, journal] = host.backend.args
    await writeFile(`${journal}.release`, '')
    await Promise.all([upgraded, downgraded])
    await host.waitWire((row, index) => index >= mark && row.method === 'session/prompt')
    assert.equal(
      (await host.trace())
        .slice(mark)
        .some(
          (row) =>
            row.method === 'session/set_config_option' &&
            row.params.configId === 'mode' &&
            row.params.value === 'auto',
        ),
      false,
    )
  } finally {
    abort.abort()
    await pending
  }
})

it('discovers model-specific efforts and the reported window without inventing an effort for a bare model', async () => {
  await open()
  host.addSession('catalog')
  const provider = 'acp-antigravity'
  const models = await host.adapter.listModels(provider)
  assert.deepEqual(models.map(({ id }) => id).toSorted(), [
    'claude-opus-5-5',
    'gemini-4-neon',
    'gemini-pro-orchestrator-neon',
  ])
  await host.turn('catalog', 'learn window')
  const neon = await host.adapter.resolveModel(provider, 'gemini-4-neon')
  assert.deepEqual(neon.inputModalities, ['text'])
  assert.deepEqual(
    neon.reasoning.efforts.map(({ id }) => id),
    ['low', 'high', 'xhigh'],
  )
  assert.equal(neon.context.contextWindow, 1048576)
  const opus = await host.adapter.resolveModel(provider, 'claude-opus-5-5')
  assert.equal(opus.context, undefined, 'another model must not inherit the Neon window')
  assert.deepEqual(
    opus.reasoning.efforts.map(({ id }) => id),
    ['high'],
  )
  const bare = await host.adapter.resolveModel(provider, 'gemini-pro-orchestrator-neon')
  assert.deepEqual(bare.reasoning?.efforts ?? [], [])
})

it('sends just the new user input, separates internal progress, maps usage, and denies both permission variants', async () => {
  await open()
  const { agent } = host.addSession('stream')
  agent.session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'old question' }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  )
  agent.session.append(
    'assistant/message',
    {
      turn: 0,
      step: 0,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'old answer' }],
        source: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
      }),
    },
    { surfaceOp: 'append' },
  )
  const chunks = await host.turn('stream', 'permission', { system: 'private host instructions' })
  assert.equal(deltas(chunks, 'text-delta'), 'reply:permission')
  const reasoning = deltas(chunks, 'reasoning-delta')
  assert.match(reasoning, /thinking/u)
  assert.equal(reasoning.includes('[Read fixture'), false)
  assert.equal(reasoning.includes('completed'), false)
  assert.deepEqual(chunks.find(({ type }) => type === 'usage')?.usage, {
    inputTokens: 11,
    outputTokens: 7,
    totalTokens: 18,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  await host.turn('stream', 'allow-only')
  const trace = await host.trace()
  const prompt = prompts(trace)[0]
  assert.deepEqual(prompt.params.prompt, [{ type: 'text', text: 'permission' }])
  assert.equal(prompts(trace)[1].params.sessionId, prompt.params.sessionId)
  assert.ok(
    trace
      .filter(({ method }) => method === 'session/new')
      .some(
        ({ params: { cwd, _meta: meta } }) =>
          cwd === host.directory && meta?.antigravity?.systemPrompt?.append === 'Fixture appendix',
      ),
  )
  assert.ok(trace.some((row) => row.id === '1' && row.result?.outcome.optionId === 'do-not-run'))
  assert.ok(trace.some((row) => row.id === '2' && row.result?.outcome.outcome === 'cancelled'))
})

it('notifies session/cancel on abort and emits an aborted finish', async () => {
  await open()
  host.addSession('cancel')
  const controller = new AbortController()
  const turning = host.turn('cancel', 'hold', { signal: controller.signal })
  const request = await host.waitWire((row) => row.method === 'session/prompt')
  controller.abort()
  assert.equal((await turning).at(-1)?.reason.kind, 'aborted')
  const cancel = await host.waitWire((row) => row.method === 'session/cancel')
  assert.equal(cancel.id, undefined)
  assert.equal(cancel.params.sessionId, request.params.sessionId)
  await host.remount()
  assert.equal(deltas(await host.turn('cancel', 'continue'), 'text-delta'), 'reply:continue')
})

it('synchronizes projected and changed permissions, model and effort before dispatch', async () => {
  await open()
  host.addSession('switch', 'read-only')
  await host.turn('switch', 'first', { reasoningEffort: 'xhigh' })
  const first = await host.trace()
  const sessionId = lastPrompt(first)
  const configOptions = (rows, key) =>
    rows
      .filter(
        ({ method, params }) =>
          method === 'session/set_config_option' &&
          params.sessionId === sessionId &&
          params.configId === key,
      )
      .map(({ params }) => params.value)
  assert.equal(configOptions(first, 'mode').at(-1), 'plan')
  assert.equal(configOptions(first, 'thought_level').at(-1), 'xhigh')
  for (const [preset, mode] of [
    ['workspace-write', 'default'],
    ['danger-full-access', 'auto'],
    ['read-only', 'plan'],
  ]) {
    const count = (await host.trace()).length
    await host.changePermission('switch', preset)
    await host.waitWire(
      (row, index) =>
        index >= count &&
        row.method === 'session/set_config_option' &&
        row.params.sessionId === sessionId &&
        row.params.value === mode,
    )
  }
  await host.turn('switch', 'second', { model: 'claude-opus-5-5', reasoningEffort: 'high' })
  const rows = await host.trace()
  assert.equal(configOptions(rows, 'model').at(-1), 'claude-opus-5-5')
  assert.equal(configOptions(rows, 'thought_level').at(-1), 'high')
  assert.equal(rows.at(-1).method, 'session/prompt')
})

it.each(['hold-deny-mode', 'hold-unchanged-mode'])(
  'ends the live turn if a downgrade fails (%s), resuming only in the narrower mode',
  async (behavior) => {
    await open()
    host.addSession('downgrade', 'danger-full-access')
    const abort = new AbortController()
    const running = Promise.allSettled([host.turn('downgrade', behavior, { signal: abort.signal })])
    try {
      const request = await host.waitWire((row) => row.method === 'session/prompt')
      await Promise.allSettled([host.changePermission('downgrade', 'read-only')])
      await host.waitWire((row) => row.event === 'SIGTERM' && row.pid === request.pid)
      const [interrupted] = await running
      assert.equal(interrupted.status, 'rejected')
      await host.turn('downgrade', 'safe followup')
      const recovery = (await host.trace()).filter((row) => row.pid !== request.pid)
      assert.ok(
        recovery.some(
          (row) =>
            row.method === 'session/resume' && row.params.sessionId === request.params.sessionId,
        ),
      )
      const boundary = recovery.findIndex((row) => row.method === 'session/prompt')
      assert.ok(boundary > 0)
      const modes = recovery
        .slice(0, boundary)
        .filter(
          (row) => row.method === 'session/set_config_option' && row.params.configId === 'mode',
        )
      assert.equal(modes.at(-1)?.params.value, 'plan')
    } finally {
      abort.abort()
      await running
    }
  },
)

it('does not restore a stale wider permission mode when a queued prompt finally starts', async () => {
  await open()
  host.addSession('queued', 'danger-full-access')
  const abort = new AbortController()
  const active = host.turn('queued', 'hold', { signal: abort.signal })
  await host.waitWire((row) => row.method === 'session/prompt')
  const followup = host.turn('queued', 'second')
  try {
    await nextTurn()
    await host.changePermission('queued', 'read-only')
  } finally {
    abort.abort()
  }
  await Promise.all([active, followup])
  const rows = await host.trace()
  const modes = rows
    .slice(
      0,
      rows.findLastIndex((row) => row.method === 'session/prompt'),
    )
    .filter((row) => row.method === 'session/set_config_option' && row.params.configId === 'mode')
  assert.equal(modes.at(-1)?.params.value, 'plan')
})

it('still completes abort when the backend ignores the cancel notification', async () => {
  await open()
  host.addSession('ignore-cancel')
  const abort = new AbortController()
  const pending = host.turn('ignore-cancel', 'hold-ignore-cancel', { signal: abort.signal })
  const request = await host.waitWire((row) => row.method === 'session/prompt')
  abort.abort()
  assert.equal((await pending).at(-1)?.reason.kind, 'aborted')
  const cancel = await host.waitWire((row) => row.method === 'session/cancel')
  assert.equal(cancel.params.sessionId, request.params.sessionId)
  await host.waitWire((row) => row.event === 'SIGTERM' && row.pid === request.pid)
})

it('recovers the same external session after provider restart; forked session never resumes its parent', async () => {
  await open()
  host.addSession('parent')
  await host.turn('parent', 'first')
  const trace = await host.trace()
  const parent = lastPrompt(trace)
  await host.remount()
  await host.turn('parent', 'again')
  const resumed = await host.trace()
  const coldTurn = resumed.slice(trace.length)
  assert.ok(
    coldTurn.some(
      (row) =>
        row.method === 'session/resume' &&
        row.params.sessionId === parent &&
        row.params.cwd === host.directory,
    ),
  )
  assert.equal(lastPrompt(resumed), parent)
  assert.notEqual(prompts(resumed).at(-1).pid, prompts(trace).at(-1).pid)
  host.addSession('fork')
  await host.turn('fork', 'independent')
  const fork = (await host.trace()).slice(resumed.length)
  assert.ok(fork.some((row) => row.method === 'session/new'))
  assert.equal(
    fork.some((row) => row.method === 'session/resume'),
    false,
  )
  assert.notEqual(lastPrompt(fork), parent)
})

it('restarts a crashed process only on the next request and resumes the original external session', async () => {
  await open()
  host.addSession('crash')
  await assert.rejects(host.turn('crash', 'drop connection'), LlmError)
  const before = await host.trace()
  const failed = prompts(before).at(-1)
  const chunks = await host.turn('crash', ['continue', 'one more detail'])
  assert.equal(deltas(chunks, 'text-delta'), 'reply:continue\none more detail')
  const recovery = (await host.trace()).slice(before.length)
  const resumed = recovery.find((row) => row.method === 'session/resume')
  assert.ok(resumed)
  assert.notEqual(resumed.pid, failed.pid)
  assert.equal(resumed.params.sessionId, failed.params.sessionId)
  assert.equal(lastPrompt(recovery), failed.params.sessionId)
})

it('surfaces a failed resume as LlmError without opening or prompting a replacement', async () => {
  await open({ fixtureBehavior: 'reject-resume' })
  host.addSession('lost')
  await host.turn('lost', 'first')
  await host.remount()
  const count = (await host.trace()).length
  await assert.rejects(host.turn('lost', 'again'), (error) => {
    assert.ok(error instanceof LlmError)
    assert.match(error.message, /resume|restor|恢复/iu)
    return true
  })
  const failed = (await host.trace()).slice(count)
  const resume = failed.findIndex((row) => row.method === 'session/resume')
  assert.ok(resume >= 0)
  assert.equal(
    failed
      .slice(resume)
      .some(({ method }) => method === 'session/new' || method === 'session/prompt'),
    false,
  )
})

it('keeps a running session alive while multiplexing and evicting other idle conversations', async () => {
  await open({ backend: { maxActiveSessions: 2 } })
  for (const id of ['working', 'one', 'two']) host.addSession(id)
  const abort = new AbortController()
  const running = host.turn('working', 'hold', { signal: abort.signal })
  try {
    const started = await host.waitWire((row) => row.method === 'session/prompt')
    assert.equal(deltas(await host.turn('one', 'one'), 'text-delta'), 'reply:one')
    assert.equal(deltas(await host.turn('two', 'two'), 'text-delta'), 'reply:two')
    const rows = await host.trace()
    const active = prompts(rows)
    assert.deepEqual(
      active.map(({ pid }) => pid),
      [started.pid, started.pid, started.pid],
    )
    assert.equal(
      rows.some(
        (row) =>
          row.method === 'session/close' && row.params.sessionId === started.params.sessionId,
      ),
      false,
    )
    assert.ok(
      rows.some(
        (row) =>
          row.method === 'session/close' && row.params.sessionId === active[1].params.sessionId,
      ),
    )
  } finally {
    abort.abort()
    const chunks = await running
    assert.equal(deltas(chunks, 'text-delta'), '')
    assert.equal(chunks.at(-1)?.reason.kind, 'aborted')
  }
})

it('evicts the least recently used idle session and resumes it again after idle process shutdown', async () => {
  await open({ backend: { maxActiveSessions: 2, idleShutdownMs: 200 } })
  for (const id of ['one', 'two', 'three']) {
    host.addSession(id)
    await host.turn(id, id)
  }
  const before = await host.trace()
  const first = prompts(before)[0]
  assert.equal(prompts(before)[2].pid, first.pid)
  assert.ok(
    before.some(
      (row) => row.method === 'session/close' && row.params.sessionId === first.params.sessionId,
    ),
  )
  await host.turn('one', 'warm')
  const warm = (await host.trace()).slice(before.length)
  assert.ok(
    warm.some(
      (row) =>
        row.method === 'session/resume' &&
        row.params.sessionId === first.params.sessionId &&
        row.pid === first.pid,
    ),
  )
  await host.waitWire((row) => row.event === 'SIGTERM' && row.pid === first.pid)
  await host.turn('one', 'cold')
  const cold = await host.trace()
  assert.equal(lastPrompt(cold), first.params.sessionId)
  assert.ok(
    cold.some(
      (row) =>
        row.method === 'session/resume' &&
        row.params.sessionId === first.params.sessionId &&
        row.pid !== first.pid,
    ),
  )
})
