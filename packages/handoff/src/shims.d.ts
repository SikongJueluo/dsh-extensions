/**
 * Local type shims for host services this plugin consumes optionally through `ctx.get()` but whose packages are not published to npm as standalone type entry points (or whose augmentation we do not want to hard-depend on).
 * @module dsh-handoff/shims
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** One declared preset as the registry reports it (activation failures included). */
export interface AgentPresetSummary {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly broken?: string
}

/** Minimal `ctx.agentPresets` surface used by the selection and spawn paths. */
export interface AgentPresetsShim {
  /** Resolve the preset id composed into an agent context, if any. */
  composedPreset(agentCtx: Context): string | undefined
  /** Every declared preset, including ones whose activation failed. */
  list(): Promise<AgentPresetSummary[]>
  /** Resolve a preset id (undefined = the deployment default) to its current revision. */
  resolve(id?: string): Promise<AgentPresetSummary>
  /** Mount a preset's composition into an (unpublished) agent context. */
  mount(agentCtx: Context, id?: string): Promise<unknown>
}

/** Minimal `ctx.agentDefaultModel` surface used for the "global default" choice. */
export interface AgentDefaultModelShim {
  /** The deployment default: provider, model, and its reasoning effort when set. */
  currentSelection(): { provider: string; model: string; reasoningEffort?: string }
}

export interface PresetModelPolicyShim {
  readonly allowProviders?: readonly string[]
  readonly exclusive?: boolean
  readonly default?: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }
}

export interface PresetPolicyShim {
  readonly models?: PresetModelPolicyShim
  readonly features?: Record<string, boolean | string | number | undefined>
}

export interface PresetKitShim {
  policyFor(id: string): PresetPolicyShim | undefined
  snapshot?(): {
    readonly exclusiveProviders: Readonly<Record<string, readonly string[]>>
  }
  checkModel(
    id: string | undefined,
    route: { readonly provider: string; readonly model: string },
  ): { readonly allowed: boolean; readonly reason?: string }
}

/** Minimal `ctx.triggerBindings` surface (dsh-triggers). Present when that plugin is mounted; without it the auto-review option degrades to a plain handoff with a visible notice. */
export interface TriggerBindingsShim {
  bindReviewLoop(request: {
    task: string
    executorSession: string
    parentSession: string
    maxRounds?: number
    deliverStart?: boolean
    autoDeliver?: boolean
  }): Promise<{ bindingId: string; runId: string }>
}

/** Minimal `ctx.agentTeams` surface (dsh-agent-team): the fresh session is its own root, so the card may switch Team mode on for it. */
export interface AgentTeamsShim {
  /** Save the root session's Team selection; rejects for a descendant. */
  setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
}

/** Minimal `ctx.goals` surface (dsh-goal): one armed goal on the fresh session, owned by the same session log. */
export interface GoalsShim {
  /** Create and arm a goal for one live agent. */
  create(
    agent: Agent,
    request: { readonly objective: string; readonly maxGoalRounds?: number },
  ): unknown
}

/** Minimal `ctx.worktrees` surface (stock Git runtime or dsh-jj-workspace). `createDetached` is the jj-only entry that creates without switching a session. */
export interface WorktreesShim {
  create?(
    agent: Agent,
    request: { readonly name?: string; readonly from?: string },
    signal?: AbortSignal,
  ): Promise<{ readonly path: string; readonly vcs?: 'git' | 'jj' }>
  createDetached?(
    request: {
      readonly sessionId: string
      readonly cwd?: string
      readonly name?: string
      readonly from?: string
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly path: string
    readonly vcs?: 'git' | 'jj'
    readonly workspace?: string
    readonly bookmark?: string
    readonly baseChange?: string
  }>
  status?(
    sessionId: string,
    path?: string,
  ): Promise<{
    readonly kind: 'jj' | 'git' | 'none'
    readonly bookmarks?: readonly string[]
  }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    worktrees?: WorktreesShim
    agentPresets?: AgentPresetsShim
    agentDefaultModel?: AgentDefaultModelShim
    presetKit?: PresetKitShim
    triggerBindings?: TriggerBindingsShim
    agentTeams?: AgentTeamsShim
    goals?: GoalsShim
  }
}
