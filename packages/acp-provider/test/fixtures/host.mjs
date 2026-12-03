import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import { checkModelPolicy, exclusiveProviderIndex } from 'dsh-preset-kit'

const fake = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url))
const route = 'acp-antigravity'

export async function makeHost(plugin, options = {}) {
  const base = await realpath(tmpdir())
  const directory = await mkdtemp(join(base, 'dsh-acp-test-'))
  const journal = join(directory, 'wire.ndjson')
  const args = [fake, journal, ...(options.fixtureBehavior ? [options.fixtureBehavior] : [])]
  const backend = {
    command: process.execPath,
    args,
    idleShutdownMs: 0,
    systemPromptAppend: 'Fixture appendix',
    ...options.backend,
  }
  const adapters = new Map()
  const presets = new Map()
  const agents = new Map()
  const rows = new Map()
  const root = new Context()
  root.provide('llm', {
    resolveCallConfig: async (request) => {
      const info = await adapters
        .get(request.provider)
        .resolveModel(request.provider, request.model)
      return {
        ...request,
        ...(info.reasoning?.defaultEffort && { reasoningEffort: info.reasoning.defaultEffort }),
      }
    },
    registerAdapter(providers, adapter) {
      for (const provider of providers) adapters.set(provider, adapter)
      return () => {
        for (const provider of providers) adapters.delete(provider)
      }
    },
  })
  root.provide('presetKit', {
    async definePreset(definition) {
      presets.set(definition.id, definition)
      return async () => presets.delete(definition.id)
    },
    presetForAgent: (agent) => agent.session.header.agentPreset,
    policyFor: (id) => presets.get(id)?.policy ?? {},
    checkModel(id, selection) {
      const policies = Object.fromEntries(
        [...presets].map(([key, definition]) => [key, definition.policy]),
      )
      return checkModelPolicy(id, selection, policies, exclusiveProviderIndex(policies))
    },
  })
  root.provide('agents', {
    get: (id) => agents.get(id),
    turnBoundaryOf: (session) => ({ openTurnStartSeq: null, lastTurn: session.turn }),
  })
  root.provide('sessionProjections', {
    snapshot: (session) => ({
      values: {
        permissions: { currentValue: session.permission },
        modelSelection: { next: session.selections.at(-1) ?? null, lastUsed: null },
      },
    }),
  })
  root.provide('storageDomain', {
    open: async (spec) => {
      assert.equal(spec.name, 'acp_provider')
      return {
        table: (name) => {
          assert.ok(Object.hasOwn(spec.tables, name))
          return {
            get: (key) => rows.get(key),
            put: async (key, value) => {
              rows.set(key, structuredClone(value))
            },
          }
        },
        close: async () => {},
      }
    },
  })
  let fiber
  const mount = async () => {
    fiber = await root.plugin(plugin, { backends: { antigravity: backend } })
    assert.ok(adapters.has(route), 'built-in ACP adapter must be registered')
  }
  const cleanup = async () => {
    try {
      await fiber?.dispose()
    } finally {
      const target = await realpath(directory)
      assert.equal(dirname(target), base)
      assert.ok(basename(target).startsWith('dsh-acp-test-'))
      await rm(target, { recursive: true })
    }
  }
  try {
    await mount()
  } catch (error) {
    await cleanup()
    throw error
  }
  const trace = async () => {
    let contents
    try {
      contents = await readFile(journal, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    return contents
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }
  return {
    root,
    adapters,
    presets,
    directory,
    backend,
    trace,
    cleanup,
    async remount() {
      await fiber.dispose()
      await mount()
    },
    async waitWire(predicate) {
      const deadline = Date.now() + 3000
      do {
        const entry = (await trace()).find((row, index) => predicate(row, index))
        if (entry !== undefined) return entry
        await delay(10)
      } while (Date.now() < deadline)
      throw new Error(`Missing wire event; observed ${JSON.stringify(await trace())}`)
    },
    addSession(id, permission = 'workspace-write', preset = 'acp', agentOptions = {}) {
      const history = []
      const selections = []
      const session = {
        id,
        header: { cwd: directory, agentPreset: preset },
        permission,
        history,
        selections,
        turn: 0,
        deriveMessages: () => [...history],
      }
      const agent = {
        id,
        session,
        options: agentOptions,
        ctx: root,
        model: {
          select: (selection) => selections.push(selection),
          current: () =>
            selections.at(-1) ??
            (agentOptions.model && agentOptions.provider ? agentOptions : undefined),
        },
      }
      agents.set(id, agent)
      return { agent, selections }
    },
    async changePermission(id, permission) {
      const session = agents.get(id).session
      session.permission = permission
      await root.parallel('session/event', session, {
        type: 'permission/preset',
        data: { preset: permission },
      })
    },
    get adapter() {
      return adapters.get(route)
    },
    async turn(sessionId, text, overrides = {}) {
      const session = agents.get(sessionId).session
      const position = { turn: ++session.turn, step: 1 }
      const append = (type, data, intent = {}) =>
        root.parallel('session/event', session, { type, data, ...intent })
      await append('step/start', position)
      try {
        for (const part of Array.isArray(text) ? text : [text]) {
          const message = createUserMessage({
            content: [{ type: 'text', text: part }],
            source: { kind: 'user' },
          })
          session.history.push(message)
          await append('user/message', message, { surfaceOp: 'append' })
        }
        const chunks = []
        for await (const chunk of adapters.get(overrides.provider ?? route).stream({
          provider: route,
          model: 'gemini-4-neon',
          reasoningEffort: 'high',
          sessionId,
          messages: session.deriveMessages(),
          ...overrides,
        }))
          chunks.push(chunk)
        if (chunks.at(-1)?.reason.kind === 'stop')
          session.history.push({
            role: 'assistant',
            content: chunks.filter(({ type }) => type === 'block-end').map(({ block }) => block),
          })
        return chunks
      } finally {
        await append('step/end', position)
      }
    },
  }
}
