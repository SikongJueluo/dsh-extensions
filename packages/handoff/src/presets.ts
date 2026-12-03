/**
 * Agent-preset selection for the fresh session.
 * @module dsh-handoff/presets
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { PresetModelPolicyShim } from './shims.js'
import type { PresetChoice } from './choice.js'
import { PACKAGE_NAME } from './identity.js'

/** One registered preset as a picker shows it. */
export interface PresetOption {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly broken?: string
  readonly models?: PresetModelPolicyShim
}

/** The preset roster relevant to one origin session. */
export interface PresetRoster {
  readonly inherited?: string
  readonly options: readonly PresetOption[]
  readonly exclusiveProviders: Readonly<Record<string, readonly string[]>>
}

/** What the spawn path mounts into the fresh session. */
export interface MountedPreset {
  readonly id?: string
  readonly setup?: CreateAgentOptions['setup']
}

/** Human name of one roster row, falling back to its id. */
export function presetName(roster: PresetRoster | undefined, id: string): string {
  const row = roster?.options.find((option) => option.id === id)
  return row?.name ?? id
}

/** Snapshot the registry for the picker. A missing or failing registry is not an error: the handoff then has no preset choice, exactly like a composition without presets. */
export async function snapshotPresets(
  ctx: Context,
  agent: Agent,
): Promise<PresetRoster | undefined> {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) return undefined
  try {
    const inherited = presets.composedPreset(agent.ctx)
    const presetKit = ctx.get('presetKit')
    const exclusiveProviders = presetKit?.snapshot?.().exclusiveProviders ?? {}
    const rows = (await presets.list()).toSorted(
      (left, right) =>
        (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER) ||
        left.id.localeCompare(right.id),
    )
    const options: PresetOption[] = []
    for (const row of rows) {
      const models = presetKit?.policyFor(row.id)?.models
      options.push({
        id: row.id,
        ...(row.name === undefined ? {} : { name: row.name }),
        ...(row.description === undefined ? {} : { description: row.description }),
        ...(row.broken === undefined ? {} : { broken: row.broken }),
        ...(models === undefined ? {} : { models }),
      })
    }
    return {
      ...(inherited === undefined ? {} : { inherited }),
      options,
      exclusiveProviders,
    }
  } catch (error) {
    ctx
      .logger(PACKAGE_NAME)
      .warn('preset roster unavailable; handoff falls back to no preset choice', {
        error: String(error),
      })
    return undefined
  }
}

/** Why a preset intent cannot be mounted as-is, or `undefined` when it can. Used before any briefing turn so a deleted or broken preset never waits for a completed brief before failing, and by the picker to demand a reselect. */
export function presetProblem(roster: PresetRoster, choice: PresetChoice): string | undefined {
  if (choice.kind === 'inherit') {
    if (roster.inherited === undefined) return undefined
    const row = roster.options.find((option) => option.id === roster.inherited)
    if (row === undefined) return `当前会话的预设已不在注册表中：${roster.inherited}`
    if (row.broken !== undefined)
      return `当前会话的预设当前不可用：${row.name ?? row.id}（${row.broken}）`
    return undefined
  }
  const row = roster.options.find((option) => option.id === choice.id)
  if (row === undefined) return `所选预设已不在注册表中：${choice.id}`
  if (row.broken !== undefined) return `所选预设当前不可用：${row.name ?? row.id}（${row.broken}）`
  return undefined
}

export async function mountedPreset(
  ctx: Context,
  agent: Agent,
  choice: PresetChoice,
): Promise<MountedPreset> {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    if (choice.kind === 'preset')
      throw new Error(`当前组合没有预设注册表，无法挂载预设 ${choice.id}`)
    ctx.logger(PACKAGE_NAME).warn('no preset registry; spawning a preset-less session')
    return {}
  }
  const target = choice.kind === 'preset' ? choice.id : presets.composedPreset(agent.ctx)
  if (target === undefined) return {}
  let resolved: { id: string; name?: string; broken?: string }
  try {
    resolved = await presets.resolve(target)
  } catch (cause) {
    throw new Error(
      `无法解析预设 ${target}：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
  if (resolved.broken !== undefined) {
    throw new Error(`预设 ${resolved.name ?? resolved.id} 当前不可用：${resolved.broken}`)
  }
  const id = resolved.id
  return {
    id,
    setup: async (
      agentCtx: Parameters<NonNullable<CreateAgentOptions['setup']>>[0],
      setupAgent: Agent,
    ) => {
      const selection = setupAgent.model.current()
      if (selection !== undefined) setupAgent.model.select(selection)
      await presets.mount(agentCtx, id)
    },
  }
}
