import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import { Config as ConfigSchema } from './config.js'
import type { Config } from './config.js'
import { registerPresetKitRoutes } from './channel.js'
import {
  assertFeatureValues,
  checkModelPolicy,
  exclusiveProviderIndex,
  mergePolicies,
  type PresetPolicy,
  type ResolvedPresetPolicy,
} from './policy.js'

interface RegisteredPolicy {
  readonly token: symbol
  readonly policy: PresetPolicy
}

export interface DefinePresetOptions extends PresetDefinition {
  readonly policy?: PresetPolicy
}

export interface PresetKitSnapshot {
  readonly revision: number
  readonly presets: Readonly<Record<string, ResolvedPresetPolicy>>
  readonly exclusiveProviders: Readonly<Record<string, readonly string[]>>
}

export class PresetKitService extends Service {
  static Config = ConfigSchema
  static inject = ['agentPresets', 'agents', 'connection', 'llm', 'sessionQuery', 'webServer']

  private readonly definitions = new Set<string>()
  private readonly policies = new Map<string, RegisteredPolicy[]>()
  private revision = 0

  constructor(
    ctx: Context,
    private readonly config: Config,
  ) {
    super(ctx, 'presetKit')
    registerPresetKitRoutes(ctx, this)
    ctx.on('agent/created', async ({ agent, source }) => {
      if (source !== 'startup' || agent.session.deriveMessages().length > 0) return
      const observation = await ctx.sessionQuery.observeSession(agent.id)
      try {
        const selection = observation.projections?.values.modelSelection
        if (selection?.next !== null || selection?.lastUsed !== null) return
      } finally {
        observation[Symbol.dispose]()
      }
      const presetId = this.presetForAgent(agent)
      if (presetId === undefined) return
      const defaultSelection = this.policyFor(presetId).models?.default
      if (defaultSelection === undefined) return
      const selected = await ctx.llm.resolveCallConfig({
        provider: defaultSelection.provider,
        model: defaultSelection.model,
        ...(defaultSelection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(defaultSelection.reasoningEffort) }),
      })
      agent.model.select(selected)
    })
    ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
      const presetId = this.presetForAgent(agent)
      const verdict = this.checkModel(presetId, modelSelection)
      if (verdict.allowed) return next()
      ctx.logger('dsh-preset-kit').warn('model selection rejected by preset policy', {
        sessionId: agent.id,
        presetId,
        provider: modelSelection.provider,
        model: modelSelection.model,
        reason: verdict.reason,
      })
      return { kind: 'reject' }
    })
  }

  async definePreset(input: DefinePresetOptions): Promise<() => Promise<void>> {
    if (this.definitions.has(input.id)) {
      throw new Error(`Preset "${input.id}" is already defined by dsh-preset-kit`)
    }
    assertFeatureValues(input.policy?.features)
    this.definitions.add(input.id)
    const { policy, ...definition } = input
    let presetDisposer: () => Promise<void>
    try {
      presetDisposer = await this.ctx.agentPresets.register(definition)
    } catch (error) {
      this.definitions.delete(input.id)
      throw error
    }
    const policyDisposer = this.registerPolicy(input.id, policy ?? {})
    let disposed = false
    const dispose = async (): Promise<void> => {
      if (disposed) return
      disposed = true
      policyDisposer()
      this.definitions.delete(input.id)
      await presetDisposer()
    }
    this.ctx.effect(() => dispose, `dsh-preset-kit: preset ${input.id}`)
    return dispose
  }

  registerPolicy(id: string, policy: PresetPolicy): () => void {
    assertFeatureValues(policy.features)
    const token = Symbol(id)
    const entries = this.policies.get(id) ?? []
    entries.push({ token, policy })
    this.policies.set(id, entries)
    this.revision += 1
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      const current = this.policies.get(id)
      if (current === undefined) return
      const next = current.filter((entry) => entry.token !== token)
      if (next.length === 0) this.policies.delete(id)
      else this.policies.set(id, next)
      this.revision += 1
    }
    this.ctx.effect(() => dispose, `dsh-preset-kit: policy ${id}`)
    return dispose
  }

  policyFor(id: string): ResolvedPresetPolicy {
    const registered = this.policies.get(id)?.map((entry) => entry.policy) ?? []
    return mergePolicies(registered, this.config.policies[id])
  }

  checkModel(id: string | undefined, selection: Pick<ModelSelection, 'provider' | 'model'>) {
    const policies = this.resolvedPolicies()
    return checkModelPolicy(id, selection, policies, exclusiveProviderIndex(policies))
  }

  snapshot(): PresetKitSnapshot {
    const presets = this.resolvedPolicies()
    const exclusiveProviders = exclusiveProviderIndex(presets)
    return {
      revision: this.revision,
      presets,
      exclusiveProviders,
    }
  }

  presetForAgent(agent: Agent): string | undefined {
    return this.ctx.agentPresets.composedPreset(agent.ctx)
  }

  private resolvedPolicies(): Record<string, ResolvedPresetPolicy> {
    const ids = new Set([...this.policies.keys(), ...Object.keys(this.config.policies)])
    return Object.fromEntries([...ids].map((id) => [id, this.policyFor(id)]))
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    presetKit: PresetKitService
  }
}
