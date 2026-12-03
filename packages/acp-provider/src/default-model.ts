import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import { LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { PresetModelSelection } from 'dsh-preset-kit'
import type { AcpRuntime } from './runtime.js'
import type { AcpBackendSpec } from './types.js'

function sameSelection(a?: PresetModelSelection, b?: PresetModelSelection): boolean {
  return (
    a?.provider === b?.provider &&
    a?.model === b?.model &&
    a?.reasoningEffort === b?.reasoningEffort
  )
}

export function bindDefaultModel(
  ctx: Context,
  spec: AcpBackendSpec,
  runtime: AcpRuntime,
): () => void {
  const provider = `acp-${spec.id}`
  const ownPreset = spec.presetId ?? provider
  const previous = new WeakMap<Agent, ModelSelection>()
  const pending = new WeakMap<Agent, symbol>()
  let live = true

  function blank(agent: Agent): boolean {
    const boundary = ctx.agents.turnBoundaryOf(agent.session)
    return (
      boundary.openTurnStartSeq === null &&
      boundary.lastTurn === 0 &&
      agent.session.deriveMessages().length === 0
    )
  }

  async function reconcile(agent: Agent) {
    const token = Symbol('preset model binding')
    pending.set(agent, token)
    const preset = ctx.presetKit.presetForAgent(agent)
    const current = agent.model.current()
    if (!blank(agent)) return
    const entering = preset === ownPreset
    if (!entering && current?.provider !== provider) return
    const allowed = (selection: PresetModelSelection) =>
      ctx.presetKit.checkModel(preset, selection).allowed
    const recorded = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values
      .modelSelection?.next
    if (recorded && allowed(recorded)) return
    const configured =
      preset === undefined ? undefined : ctx.presetKit.policyFor(preset).models?.default
    let target: PresetModelSelection | undefined
    if (entering) {
      if (current && current.provider !== provider) previous.set(agent, current)
      if (configured) target = configured
      else {
        const catalog = await runtime.catalog()
        const model = catalog.defaultModel ?? catalog.models[0]?.id
        if (!model)
          throw new LlmError(`Backend ${spec.id} has no selectable model`, 'INVALID_CATALOG')
        target = { provider, model }
      }
    } else {
      const prior = previous.get(agent)
      const { provider: fallback, model, reasoningEffort } = agent.options
      const fallbackSelection =
        fallback && model ? { provider: fallback, model, reasoningEffort } : undefined
      target = [prior, configured, fallbackSelection].find(
        (candidate) => candidate !== undefined && allowed(candidate),
      )
    }
    if (!target) return
    if (!allowed(target))
      throw new LlmError(
        `Preset ${ownPreset} does not permit its default route ${target.provider}/${target.model}`,
        'INVALID_REQUEST',
      )
    const stillCurrent = () =>
      live &&
      pending.get(agent) === token &&
      ctx.agents.get(agent.id) === agent &&
      ctx.presetKit.presetForAgent(agent) === preset &&
      blank(agent) &&
      sameSelection(agent.model.current(), current)
    if (!stillCurrent()) return
    const resolved = await ctx.llm.resolveCallConfig({
      provider: target.provider,
      model: target.model,
      ...(target.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: ReasoningEffortId(target.reasoningEffort) }),
    })
    if (stillCurrent() && allowed(resolved)) agent.model.select(resolved)
  }

  const created = ctx.on('agent/created', async ({ agent, source }) => {
    if (source === 'startup') await reconcile(agent)
  })
  const changed = ctx.on('agent-preset/selected', (id) => {
    const agent = ctx.agents.get(id)
    if (agent)
      void reconcile(agent).catch((cause: unknown) => {
        ctx
          .logger('dsh-acp-provider')
          .warn(`Could not bind preset model for ${id}: ${String(cause)}`)
      })
  })
  return () => {
    live = false
    changed()
    created()
  }
}
