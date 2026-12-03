import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import { it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindDefaultModel } from '../src/default-model.js'

const ordinary = { provider: 'local', model: 'plain' }
const exclusive = { provider: 'acp-antigravity', model: 'neon' }
const spec = { id: 'antigravity', presetId: 'acp' }
const discovered = { defaultModel: 'neon', models: [{ id: 'neon', name: 'Neon' }] }

function setup({
  catalog = async () => discovered,
  resolve = async (sel) => sel,
  configured,
} = {}) {
  const ctx = new Context()
  const session = { id: 'web-seat', deriveMessages: () => [] }
  let composed = 'personal'
  let current = ordinary
  let recorded = null
  let turn = 0
  const selected = []
  const agent = {
    id: session.id,
    session,
    options: ordinary,
    model: {
      current: () => ({ ...current }),
      select(selection) {
        recorded = selection
        current = selection
        selected.push(selection)
      },
    },
  }
  ctx.provide('agents', {
    get: () => agent,
    turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: turn }),
  })
  ctx.provide('sessionProjections', {
    snapshot: () => ({ values: { modelSelection: { next: recorded, lastUsed: null } } }),
  })
  ctx.provide('presetKit', {
    presetForAgent: () => composed,
    policyFor: (id) => (id === 'acp' ? { models: { default: configured } } : {}),
    checkModel: (id, selection) => ({
      allowed: (id === 'acp') === (selection.provider === exclusive.provider),
    }),
  })
  ctx.provide('llm', { resolveCallConfig: resolve })
  const dispose = bindDefaultModel(ctx, spec, { catalog })
  return {
    agent,
    selected,
    dispose,
    advanceTurn() {
      turn++
    },
    startup: () => ctx.serial('agent/created', { agent, source: 'startup' }),
    async rebind(preset) {
      composed = preset
      ctx.emit('agent-preset/selected', session.id, preset)
      await settle()
    },
  }
}

it('rebinds a native blank personal seat to the discovered ACP route then restores its previous explicit personal selection', async () => {
  const host = setup()
  const explicit = { provider: 'local', model: 'chosen' }
  host.agent.model.select(explicit)
  await host.startup()
  await host.rebind('acp')
  await host.rebind('personal')
  assert.deepEqual(host.selected, [explicit, exclusive, explicit])
  host.dispose()
})

it('uses a configured ACP default on rebind instead of querying discovery; keeps an accepted explicit selection', async () => {
  const configured = { ...exclusive, model: 'configured', reasoningEffort: 'high' }
  const host = setup({
    configured,
    catalog: () => {
      throw new Error('unexpected discovery')
    },
  })
  await host.rebind('acp')
  const explicit = { ...exclusive, model: 'other' }
  host.agent.model.select(explicit)
  await host.rebind('acp')
  assert.deepEqual(host.selected, [configured, explicit])
  host.dispose()
})

it('invalidates the older lookup even after switching away and back to the same preset', async () => {
  const first = Promise.withResolvers()
  let requests = 0
  const host = setup({
    catalog: () => (++requests === 1 ? first.promise : Promise.resolve(discovered)),
  })
  await host.rebind('acp')
  await host.rebind('personal')
  await host.rebind('acp')
  first.resolve({ defaultModel: 'stale', models: [{ id: 'stale', name: 'Stale' }] })
  await settle()
  assert.deepEqual(host.selected, [exclusive])
  host.dispose()
})

it.each(['reselect', 'manual', 'turn', 'dispose'])(
  'never commits a stale ACP lookup after %s',
  async (action) => {
    const began = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const host = setup({
      resolve: async (value) => {
        began.resolve()
        await gate.promise
        return value
      },
    })
    const old = host.rebind('acp')
    await began.promise
    const manual = { ...exclusive, model: 'picked' }
    if (action === 'reselect') await host.rebind('personal')
    if (action === 'manual') host.agent.model.select(manual)
    if (action === 'turn') host.advanceTurn()
    if (action === 'dispose') host.dispose()
    gate.resolve()
    await old
    await settle()
    assert.deepEqual(host.selected, action === 'manual' ? [manual] : [])
    host.dispose()
  },
)
