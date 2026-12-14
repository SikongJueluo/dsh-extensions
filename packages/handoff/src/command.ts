/**
 * `/handoff` command registration: model-choice dialog plus the briefing instruction handed to the current agent.
 * @module dsh-handoff/command
 */
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-user-questions'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deliverHandoff, spawnHandoff } from './spawn.js'
import { resolveDeliveryTarget, snapshotDeliverySessions, type DeliveryRoster } from './delivery.js'
import {
  baselineFor,
  canCreateAnywhere,
  snapshotTargetCreate,
  type TargetCreate,
} from './workspace-create.js'
import { debugQuietly, errorTag } from './diagnostics.js'
import { COMMAND_NAME, COMPLETE_MARKER, DEFAULT_BRIEF_DIR, PACKAGE_NAME } from './identity.js'
import { briefInstruction, continueInstruction, startHandoffWatch, timestampSlug } from './brief.js'
import type { ModelChoice, PresetChoice } from './choice.js'
import type { HandoffRuntime, PendingHandoff } from './pending.js'
import { findLatestUnspawned, metaPathFor, writeMeta, type RecoveredHandoff } from './meta.js'
import type {
  CatalogFailureWire,
  CatalogGroupWire,
  ChoiceLoaders,
  ModelWire,
  ReviewPick,
  TargetCreateWire,
  WorkspacePick,
  WorkspaceWire,
} from './channel.js'
import {
  consumeTitleSpec,
  hasOtherWorkspaces,
  resolveFlagTarget,
  resolveTargetById,
  snapshotOrigin,
  snapshotOthers,
  summaryById,
  targetForOrigin,
  type HandoffTarget,
  type WorkspaceRoster,
  type WorkspaceSummary,
} from './workspace.js'
import {
  defaultRoute,
  loadModelCatalog,
  modelChoiceIssue,
  sessionRoute,
  type CatalogSnapshot,
  type RouteSummary,
} from './selection.js'
import { presetName, presetProblem, snapshotPresets, type PresetRoster } from './presets.js'

const LABEL_INHERIT = '继承当前会话'
const LABEL_DEFAULT = '全局默认'
const LABEL_ORIGIN = '原工作区'
const LABEL_LAST = '上次使用的模型'

const CONFIRM_TIMEOUT_MS = 60_000
const MODEL_MENU_LIMIT = 50
const WORKSPACE_MENU_LIMIT = 50
const MODEL_FLAG = '--model'
const WORKSPACE_FLAG = '--workspace'
const RETRY_FLAG = '--retry'
const REVIEW_FLAG = '--review'
const DELIVERY_FLAG = '--to'
const NEW_NAME_FLAG = '--new-name'
const BASE_FLAG = '--base'
const REVIEW_ROUNDS_FLAG = '--review-rounds'
const DEFAULT_REVIEW_ROUNDS = 5

function ok(text: string): CommandResult {
  return { kind: 'success', text }
}

function fail(text: string): CommandResult {
  return { kind: 'error', text }
}

/** Resolve a {@link PendingHandoff} key for an agent (its session id as a plain string). */
function keyOf(agent: Agent): string {
  return String(agent.id)
}

/** One enumerable provider/model route offered by the dialog. */
interface ModelRoute {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly name: string
}

/** One dialog row: the label the operator clicks plus the route it selects. */
interface MenuEntry {
  readonly label: string
  readonly route: ModelRoute
}

function menuDescription(route: ModelRoute): string | undefined {
  const parts = [route.providerName]
  if (route.name !== route.model) parts.push(route.model)
  return parts.join(' · ')
}

/** Build clickable rows whose labels are the models' display names - the operator should never have to know a `provider/model` spelling. A display name claimed by several providers gets its route id appended. */
function buildMenu(routes: readonly ModelRoute[]): MenuEntry[] {
  const counts = new Map<string, number>()
  for (const route of routes) counts.set(route.name, (counts.get(route.name) ?? 0) + 1)
  return routes.map((route) => ({
    label: (counts.get(route.name) ?? 0) > 1 ? `${route.name} (${route.provider})` : route.name,
    route,
  }))
}

/** Validate an explicit `provider/model` spelling (membership is advisory; routing validates later). */
function parseModelFlagValue(spec: string): { provider: string; model: string } | undefined {
  const slash = spec.indexOf('/')
  if (slash <= 0 || slash === spec.length - 1) return undefined
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) }
}

/** Resolve a typed spelling against known routes: `provider/model`, a unique model id, or a unique model display name. */
function parseModelSpec(text: string, routes: readonly ModelRoute[]): ModelRoute | undefined {
  const spec = text.trim()
  if (spec.length === 0) return undefined
  const explicit = parseModelFlagValue(spec)
  if (explicit !== undefined) {
    return routes.find(
      (route) => route.provider === explicit.provider && route.model === explicit.model,
    )
  }
  const byId = routes.filter((route) => route.model === spec)
  if (byId.length === 1) return byId[0]
  const byName = routes.filter((route) => route.name === spec)
  return byName.length === 1 ? byName[0] : undefined
}

/** Menu rows from a bounded catalog snapshot: the same route metadata the Web /model popup shows, so the fallback card and the browser card agree. */
function modelRoutes(catalog: CatalogSnapshot | undefined): ModelRoute[] {
  if (catalog === undefined) return []
  return catalog.models.map((model) => ({
    provider: model.provider,
    providerName: model.providerName,
    model: model.model,
    name: model.name,
  }))
}

/** The route a choice names, or `undefined` when the target preset is meant to pick it. */
function modelRouteForChoice(ctx: Context, agent: Agent, choice: ModelChoice) {
  if (choice.kind === 'model') return choice
  if (choice.kind === 'default') return defaultRoute(ctx)
  if (choice.kind === 'inherit') return sessionRoute(agent)
  return undefined
}

/** Whether a preset owns its model routes: it declares allowed providers, so it also binds the model itself. */
function presetRestricted(ctx: Context, presetId: string | undefined): boolean {
  if (presetId === undefined) return false
  return ctx.get('presetKit')?.policyFor(presetId)?.models?.allowProviders !== undefined
}

function modelPolicyIssue(
  ctx: Context,
  agent: Agent,
  choice: ModelChoice,
  preset: PresetChoice,
): string | undefined {
  const presetKit = ctx.get('presetKit')
  if (presetKit === undefined) return undefined
  const presetId =
    preset.kind === 'preset' ? preset.id : ctx.get('agentPresets')?.composedPreset(agent.ctx)
  if (choice.kind === 'preset') {
    return presetRestricted(ctx, presetId)
      ? undefined
      : `预设 ${presetId ?? '（默认）'} 没有声明自己的模型，无法让它决定路由`
  }
  const route = modelRouteForChoice(ctx, agent, choice)
  if (route === undefined) return undefined
  const verdict = presetKit.checkModel(presetId, route)
  return verdict.allowed ? undefined : (verdict.reason ?? '所选模型不适用于目标预设')
}

function firstAllowedRoute(
  catalog: CatalogSnapshot | undefined,
  presetKit: {
    checkModel(
      id: string | undefined,
      route: { provider: string; model: string },
    ): { allowed: boolean }
  },
  presetId: string | undefined,
): ModelChoice | undefined {
  for (const entry of catalog?.models ?? []) {
    const route = { provider: entry.provider, model: entry.model }
    if (presetKit.checkModel(presetId, route).allowed) return { kind: 'model', ...route }
  }
  return undefined
}

function choiceForPreset(
  ctx: Context,
  agent: Agent,
  choice: ModelChoice,
  preset: PresetChoice,
  catalog?: CatalogSnapshot,
): ModelChoice {
  const presetKit = ctx.get('presetKit')
  if (presetKit === undefined) return choice
  const presetId =
    preset.kind === 'preset' ? preset.id : ctx.get('agentPresets')?.composedPreset(agent.ctx)
  const restricted = presetRestricted(ctx, presetId)
  const allowed = (candidate: ModelChoice): boolean => {
    if (candidate.kind === 'preset') return restricted
    const route = modelRouteForChoice(ctx, agent, candidate)
    return route !== undefined && presetKit.checkModel(presetId, route).allowed
  }
  if (allowed(choice)) return choice
  if (allowed({ kind: 'default' })) return { kind: 'default' }
  const declared =
    presetId === undefined ? undefined : presetKit.policyFor(presetId)?.models?.default
  if (declared !== undefined && presetKit.checkModel(presetId, declared).allowed) {
    return { kind: 'model', ...declared }
  }
  if (restricted) return { kind: 'preset' }
  return firstAllowedRoute(catalog, presetKit, presetId) ?? choice
}

/** The catalog snapshot in the provider-grouped shape the card's model and effort options render. */
function wireCatalog(snapshot: CatalogSnapshot): {
  groups: readonly CatalogGroupWire[]
  failures: readonly CatalogFailureWire[]
} {
  const groups = new Map<string, { id: string; name: string; models: ModelWire[] }>()
  for (const model of snapshot.models) {
    let group = groups.get(model.provider)
    if (group === undefined) {
      group = { id: model.provider, name: model.providerName, models: [] }
      groups.set(model.provider, group)
    }
    group.models.push({
      id: model.model,
      name: model.name,
      ...(model.description === undefined ? {} : { description: model.description }),
      ...(model.efforts === undefined
        ? {}
        : {
            reasoning: {
              efforts: model.efforts.map((effort) => ({ id: effort.id, name: effort.name })),
              ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
            },
          }),
    })
  }
  return {
    groups: [...groups.values()],
    failures: snapshot.failures.map((failure) => ({
      id: failure.id,
      name: failure.name,
      message: failure.message,
    })),
  }
}

/** One target's creation support as the card receives it. */
function wireCreate(target: TargetCreate): { wire: TargetCreateWire } {
  return {
    wire: {
      baselines: target.baselines.map((baseline) => ({
        label: baseline.label,
        ...(baseline.from === undefined ? {} : { from: baseline.from }),
      })),
      git: target.git,
      ...(target.blocked === undefined ? {} : { blocked: target.blocked }),
    },
  }
}

/** Which execution-shape toggles this composition can honour: an absent service hides its row instead of failing after the brief. */
function agencyOffer(ctx: Context): { team?: boolean; goal?: boolean } | undefined {
  const team = ctx.get('agentTeams') !== undefined
  const goal = ctx.get('goals') !== undefined
  if (!team && !goal) return undefined
  return { ...(team ? { team: true } : {}), ...(goal ? { goal: true } : {}) }
}

/** Dialog outcome: a resolved choice plus its workspace/preset verdicts, or a cancellation. `confirmedModel` is true only when a human explicitly answered the model question; a timeout or a missing answerer settles the default but must never be remembered as a preference. */
type AskOutcome =
  | {
      kind: 'choice'
      choice?: ModelChoice
      delivery?: { readonly sessionId: string }
      workspace: WorkspacePick
      preset?: PresetChoice
      review?: ReviewPick
      team?: boolean
      goal?: boolean
      createWorkspace?: { readonly name?: string; readonly from?: string }
      createWorkspaceAsked?: boolean
      confirmedModel: boolean
    }
  | { kind: 'cancel'; reason?: string }

/** Retry defaults recovered from a previous attempt's sidecar meta. */
interface PreviousDefaults {
  readonly workspaceId?: WorkspacePick
  readonly workspace?: WorkspaceSummary
}

/** Host-resolved defaults for one handoff, independent of how the pick is collected: the retry's record beats the remembered preference, which beats first-time inheritance. Issues mark a default that must not run as-is. */
interface ChoiceDefaults {
  readonly choice: ModelChoice
  readonly choiceIssue?: string
  readonly preset: PresetChoice
  readonly presetIssue?: string
}

/** The model card's own outcome (the workspace/preset verdicts are asked separately). */
type ModelAskOutcome =
  | { kind: 'choice'; choice: ModelChoice; confirmed: boolean }
  | { kind: 'cancel'; reason?: string }

/** The preset card's outcome, used only when the inherited/default preset is unusable. */
type PresetAskOutcome =
  | { kind: 'choice'; preset: PresetChoice }
  | { kind: 'cancel'; reason?: string }

/** Resolve a workspace verdict (browser pick or card pick) into a spawn target. */
async function resolvePick(
  ctx: Context,
  origin: WorkspaceSummary,
  pick: WorkspacePick,
): Promise<HandoffTarget | { error: string }> {
  if (pick === 'origin') return targetForOrigin(origin)
  const target = await resolveTargetById(ctx, pick)
  return target ?? { error: `所选工作区已不在注册表中（${pick}），请重试 /handoff` }
}

/** Distinguishing suffix for duplicated workspace titles: the final path segments. */
function pathTail(path: string): string {
  const segments = path.split('/').filter((segment) => segment.length > 0)
  return segments.slice(-2).join('/')
}

/** Clickable workspace rows; duplicate titles get the path tail appended. */
function buildWorkspaceMenu(
  rows: readonly { id: string; title: string; path: string }[],
): { label: string; id: string }[] {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.title, (counts.get(row.title) ?? 0) + 1)
  return rows.map((row) => ({
    label: (counts.get(row.title) ?? 0) > 1 ? `${row.title} (${pathTail(row.path)})` : row.title,
    id: row.id,
  }))
}

/** The workspace half of the shipped question-card path, asked after the model card whenever a browser picker is unavailable. Falls back to the origin on timeout, exactly like the model card falls back to inheritance. */
async function askWorkspaceCard(
  ctx: Context,
  agent: Agent,
  roster: WorkspaceRoster,
): Promise<{ kind: 'pick'; pick: WorkspacePick } | { kind: 'cancel'; reason?: string }> {
  const userQuestions = ctx.get('userQuestions')
  if (userQuestions === undefined) return { kind: 'pick', pick: 'origin' }
  try {
    const selectable = roster.others.filter((row) => !row.missing)
    const menu = buildWorkspaceMenu(selectable.slice(0, WORKSPACE_MENU_LIMIT))
    const ask = userQuestions.ask({
      questions: [
        {
          id: 'workspace',
          header: 'Handoff',
          question: '新会话开在哪个工作区？',
          options: [
            { label: LABEL_ORIGIN, description: roster.origin.path },
            ...menu.map((entry) => ({
              label: entry.label,
              description: selectable.find((row) => row.id === entry.id)?.path,
            })),
          ],
        },
      ],
      agent,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), CONFIRM_TIMEOUT_MS)
    })
    let answer: Awaited<typeof ask> | 'timeout'
    try {
      answer = await Promise.race([ask, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (answer === 'timeout') return { kind: 'pick', pick: 'origin' }
    const item = answer.answers[0]
    const selected = item?.selected[0]
    if (selected === LABEL_ORIGIN) return { kind: 'pick', pick: 'origin' }
    if (selected !== undefined) {
      const picked = menu.find((entry) => entry.label === selected)
      if (picked !== undefined) return { kind: 'pick', pick: picked.id }
    }
    const custom = item?.custom?.trim()
    if (selected === undefined && custom !== undefined && custom.length > 0) {
      const resolved = await resolveFlagTarget(ctx, custom)
      if ('error' in resolved)
        return { kind: 'cancel', reason: `无法解析工作区：${resolved.error}` }
      return {
        kind: 'pick',
        pick:
          resolved.target.workspaceId === roster.origin.id
            ? 'origin'
            : (resolved.target.workspaceId ?? 'origin'),
      }
    }
    return { kind: 'pick', pick: 'origin' }
  } catch {
    return { kind: 'cancel' }
  }
}

/** The shipped question-card path: a flat clickable list of model display names plus two base options, and a typed spelling as the escape hatch. Used by deployments with no browser half (TUI/headless). */
async function askChoiceCard(
  ctx: Context,
  agent: Agent,
  routes: readonly ModelRoute[],
  inherited: RouteSummary | undefined,
  fallback: RouteSummary | undefined,
  defaultChoice: ModelChoice,
  defaultIssue: string | undefined,
): Promise<ModelAskOutcome> {
  const settle = (): ModelAskOutcome =>
    defaultIssue === undefined
      ? { kind: 'choice', choice: defaultChoice, confirmed: false }
      : { kind: 'cancel', reason: defaultIssue }
  const userQuestions = ctx.get('userQuestions')
  if (userQuestions === undefined) return settle()
  try {
    const preferred =
      defaultChoice.kind === 'model' && defaultIssue === undefined ? defaultChoice : undefined
    const menu = buildMenu(
      routes
        .filter(
          (route) =>
            preferred === undefined ||
            route.provider !== preferred.provider ||
            route.model !== preferred.model,
        )
        .slice(0, MODEL_MENU_LIMIT),
    )
    const options = [
      ...(preferred === undefined
        ? []
        : [
            {
              label: LABEL_LAST,
              description: `${preferred.provider}/${preferred.model}${preferred.reasoningEffort === undefined ? '' : ` · 强度 ${preferred.reasoningEffort}`} · 上次交接使用`,
            },
          ]),
      { label: LABEL_INHERIT, description: routeText(LABEL_INHERIT, inherited) },
      { label: LABEL_DEFAULT, description: routeText(LABEL_DEFAULT, fallback) },
      ...menu.map((entry) => ({ label: entry.label, description: menuDescription(entry.route) })),
    ]
    const ask = userQuestions.ask({
      questions: [
        {
          id: 'model',
          header: 'Handoff',
          question: '新会话使用哪个模型？',
          ...(defaultIssue === undefined ? {} : { detail: `${defaultIssue}；请重新选择。` }),
          options,
        },
      ],
      agent,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), CONFIRM_TIMEOUT_MS)
    })
    let answer: Awaited<typeof ask> | 'timeout'
    try {
      answer = await Promise.race([ask, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (answer === 'timeout') return settle()
    const item = answer.answers[0]
    const selected = item?.selected[0]
    if (selected === LABEL_LAST) return { kind: 'choice', choice: defaultChoice, confirmed: true }
    if (selected === LABEL_DEFAULT)
      return { kind: 'choice', choice: { kind: 'default' }, confirmed: true }
    if (selected !== undefined && selected !== LABEL_INHERIT) {
      const picked = menu.find((entry) => entry.label === selected)
      if (picked !== undefined) {
        return {
          kind: 'choice',
          choice: { kind: 'model', provider: picked.route.provider, model: picked.route.model },
          confirmed: true,
        }
      }
    }
    const custom = item?.custom?.trim()
    if (selected === undefined && custom !== undefined && custom.length > 0) {
      const route = parseModelSpec(custom, routes)
      if (route === undefined) {
        return {
          kind: 'cancel',
          reason: `无法解析模型 "${custom}"（写模型名或 provider/model，也可从列表里点选）`,
        }
      }
      return {
        kind: 'choice',
        choice: { kind: 'model', provider: route.provider, model: route.model },
        confirmed: true,
      }
    }
    if (selected === LABEL_INHERIT)
      return { kind: 'choice', choice: { kind: 'inherit' }, confirmed: true }
    return settle()
  } catch {
    return { kind: 'cancel' }
  }
}

/** Ask for a preset only when the resolved default cannot be mounted (the origin's preset was deleted or is broken). A healthy default never adds a step; without usable rows the handoff fails with the reason instead of composing a preset-less session. */
async function askPresetCard(
  ctx: Context,
  agent: Agent,
  roster: PresetRoster,
  issue: string,
): Promise<PresetAskOutcome> {
  const usable = roster.options.filter((option) => option.broken === undefined)
  if (usable.length === 0) return { kind: 'cancel', reason: `${issue}；当前没有其他可用的预设` }
  const userQuestions = ctx.get('userQuestions')
  if (userQuestions === undefined)
    return { kind: 'cancel', reason: `${issue}；请在配置卡中重新选择预设` }
  try {
    const menu = usable.slice(0, WORKSPACE_MENU_LIMIT)
    const counts = new Map<string, number>()
    for (const option of menu) {
      const label = option.name ?? option.id
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    const labelFor = (option: PresetRoster['options'][number]): string => {
      const base = option.name ?? option.id
      return (counts.get(base) ?? 0) > 1 ? `${base} (${option.id})` : base
    }
    const ask = userQuestions.ask({
      questions: [
        {
          id: 'preset',
          header: 'Handoff',
          question: '新会话使用哪个预设？',
          detail: issue,
          options: menu.map((option) => ({
            label: labelFor(option),
            description: option.description ?? option.id,
          })),
        },
      ],
      agent,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), CONFIRM_TIMEOUT_MS)
    })
    let answer: Awaited<typeof ask> | 'timeout'
    try {
      answer = await Promise.race([ask, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (answer === 'timeout') return { kind: 'cancel', reason: issue }
    const selected = answer.answers[0]?.selected[0]
    const picked = menu.find((option) => labelFor(option) === selected)
    if (picked === undefined) return { kind: 'cancel', reason: issue }
    return { kind: 'choice', preset: { kind: 'preset', id: picked.id } }
  } catch {
    return { kind: 'cancel', reason: issue }
  }
}

/** One line naming the route a base option resolves to, effort included. */
function routeText(label: string, summary: RouteSummary | undefined): string {
  if (summary === undefined) {
    return label === LABEL_DEFAULT ? '部署默认模型' : '沿用本会话的模型与强度'
  }
  const effort = summary.reasoningEffort === undefined ? '' : ` · 强度 ${summary.reasoningEffort}`
  return `${summary.provider}/${summary.model}${effort}${label === LABEL_DEFAULT ? '（全局默认）' : '（本会话）'}`
}

/** The shipped review question of the card path: off unless the user opts in. */
async function askReviewCard(
  ctx: Context,
  agent: Agent,
  defaultRounds: number,
): Promise<{ enabled: boolean; rounds: number }> {
  const userQuestions = ctx.get('userQuestions')
  if (userQuestions === undefined) return { enabled: false, rounds: defaultRounds }
  try {
    const ask = userQuestions.ask({
      questions: [
        {
          id: 'review',
          header: 'Handoff',
          question: `执行完成后自动交回当前会话审核？（最多 ${defaultRounds} 轮）`,
          options: [
            {
              label: '开启自动审核',
              description: `交付后自动送审，返工意见自动发回执行会话，最多 ${defaultRounds} 轮`,
            },
            { label: '关闭', description: '普通交接，行为与从前一致' },
          ],
        },
      ],
      agent,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), CONFIRM_TIMEOUT_MS)
    })
    let answer: Awaited<typeof ask> | 'timeout'
    try {
      answer = await Promise.race([ask, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (answer === 'timeout') return { enabled: false, rounds: defaultRounds }
    const selected = answer.answers[0]?.selected[0]
    return { enabled: selected === '开启自动审核', rounds: defaultRounds }
  } catch {
    return { enabled: false, rounds: defaultRounds }
  }
}

/** The review block on the wire: `fixed` marks a flag-decided verdict shown read-only (the summary must never contradict the flags), otherwise it is the offered toggle the card or a fallback card asks about. */
type ReviewWire = { defaultRounds: number; enabled?: boolean; fixed?: boolean }

/**
 * Everything one pick needs; the collector differs per path, the defaults do not.
 * `roster` exists only for the question-card path, `card` only for the browser card.
 */
interface ResolveChoiceInput {
  readonly rt: HandoffRuntime
  readonly agent: Agent
  readonly task: string
  readonly origin: WorkspaceSummary
  readonly roster?: WorkspaceRoster
  readonly needWorkspace: boolean
  readonly modelFixed: boolean
  readonly defaults: ChoiceDefaults
  readonly presets?: PresetRoster
  readonly catalog?: CatalogSnapshot
  readonly previous?: PreviousDefaults
  readonly reviewWire?: ReviewWire
  readonly agencyOn?: { readonly team?: boolean; readonly goal?: boolean }
  readonly card?: ChoiceCardInput
  readonly fixedRoute?: RouteSummary
  readonly fixedWorkspace?: WorkspaceWire
}

/** What the browser card offers, and how it loads each option when the operator opens it. */
interface ChoiceCardInput {
  readonly loaders: ChoiceLoaders
  readonly switchWorkspace?: boolean
  readonly createWorkspace?: boolean
  readonly deliveryAvailable?: boolean
}

async function resolveChoice(input: ResolveChoiceInput): Promise<AskOutcome> {
  const {
    rt,
    agent,
    task,
    origin,
    roster,
    needWorkspace,
    modelFixed,
    defaults,
    presets,
    catalog,
    previous,
    reviewWire,
    agencyOn,
    card,
    fixedRoute,
    fixedWorkspace,
  } = input
  const reviewAsk = reviewWire !== undefined && reviewWire.fixed !== true
  const { ctx, config } = rt
  const inherited = sessionRoute(agent)
  const fallback = defaultRoute(ctx)
  const channel = rt.channel
  const agency = agencyOffer(ctx)

  /** Finish a card-path pick: ask for a preset only when the resolved default cannot mount, then return the one verdict the caller persists. */
  const finish = async (
    choice: ModelChoice,
    workspace: WorkspacePick,
    review: ReviewPick | undefined,
    confirmedModel: boolean,
  ): Promise<AskOutcome> => {
    let preset = defaults.preset
    if (defaults.presetIssue !== undefined) {
      if (presets === undefined) return { kind: 'cancel', reason: defaults.presetIssue }
      const verdict = await askPresetCard(ctx, agent, presets, defaults.presetIssue)
      if (verdict.kind === 'cancel') return verdict
      preset = verdict.preset
    }
    return {
      kind: 'choice',
      choice,
      workspace,
      preset,
      ...(review !== undefined && review.enabled ? { review } : {}),
      confirmedModel,
    }
  }

  if (channel !== undefined && card !== undefined) {
    const outcome = await channel.request(
      {
        sessionId: String(agent.id),
        task,
        ...(inherited === undefined ? {} : { inherited }),
        ...(fallback === undefined ? {} : { fallback }),
        defaultChoice: defaults.choice,
        ...(defaults.choiceIssue === undefined ? {} : { defaultChoiceIssue: defaults.choiceIssue }),
        ...(presets === undefined
          ? {}
          : {
              preset: {
                ...(presets.inherited === undefined ? {} : { inherited: presets.inherited }),
                options: presets.options,
                exclusiveProviders: presets.exclusiveProviders,
                default: defaults.preset,
                ...(defaults.presetIssue === undefined
                  ? {}
                  : { defaultIssue: defaults.presetIssue }),
              },
            }),
        origin,
        ...(card.switchWorkspace === true ? { switchWorkspace: true } : {}),
        ...(card.createWorkspace === true ? { createWorkspace: true } : {}),
        ...(card.deliveryAvailable === true ? { deliveryAvailable: true } : {}),
        ...(modelFixed
          ? {
              modelFixed: true,
              ...(fixedRoute !== undefined
                ? {
                    fixedModel: {
                      provider: fixedRoute.provider,
                      model: fixedRoute.model,
                      ...(fixedRoute.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: fixedRoute.reasoningEffort }),
                    },
                  }
                : {}),
            }
          : {}),
        ...(fixedWorkspace !== undefined ? { fixedWorkspace } : {}),
        ...(previous?.workspaceId === undefined
          ? {}
          : {
              previous: {
                workspaceId: previous.workspaceId,
                ...(previous.workspace === undefined ? {} : { workspace: previous.workspace }),
              },
            }),
        ...(reviewWire === undefined ? {} : { review: reviewWire }),
        ...(agency === undefined ? {} : { agency }),
        ...(agencyOn === undefined ? {} : { agencyOn }),
      },
      rt.pickTimeoutMs,
      card.loaders,
    )
    if (outcome !== undefined) {
      if (outcome.kind === 'cancel') return { kind: 'cancel' }
      if (outcome.delivery !== undefined) {
        return {
          kind: 'choice',
          delivery: outcome.delivery,
          workspace: 'origin',
          confirmedModel: false,
        }
      }
      return {
        kind: 'choice',
        ...(outcome.choice === undefined ? {} : { choice: outcome.choice }),
        workspace: outcome.workspace,
        ...(outcome.preset === undefined ? {} : { preset: outcome.preset }),
        ...(outcome.review === undefined ? {} : { review: outcome.review }),
        team: outcome.team,
        goal: outcome.goal,
        ...(outcome.createWorkspace === undefined
          ? {}
          : { createWorkspace: outcome.createWorkspace }),
        ...(card.createWorkspace === true ? { createWorkspaceAsked: true } : {}),
        confirmedModel: true,
      }
    }
    if (defaults.presetIssue !== undefined) return { kind: 'cancel', reason: defaults.presetIssue }
    if (defaults.choiceIssue !== undefined) return { kind: 'cancel', reason: defaults.choiceIssue }
    ctx.logger(PACKAGE_NAME).warn('model picker unanswered; using the resolved default')
    return {
      kind: 'choice',
      choice: defaults.choice,
      workspace: 'origin',
      preset: defaults.preset,
      confirmedModel: false,
    }
  }

  if (!modelFixed) {
    const routes = config.modelMenu !== false ? modelRoutes(catalog) : []
    const model = await askChoiceCard(
      ctx,
      agent,
      routes,
      inherited,
      fallback,
      defaults.choice,
      defaults.choiceIssue,
    )
    if (model.kind === 'cancel') return model
    if (roster === undefined || !needWorkspace) {
      const review = reviewAsk
        ? await askReviewCard(ctx, agent, reviewWire.defaultRounds)
        : undefined
      return finish(
        model.choice,
        'origin',
        review?.enabled === true ? review : undefined,
        model.confirmed,
      )
    }
    const workspace = await askWorkspaceCard(ctx, agent, roster)
    if (workspace.kind === 'cancel') return workspace
    const review = reviewAsk ? await askReviewCard(ctx, agent, reviewWire.defaultRounds) : undefined
    return finish(
      model.choice,
      workspace.pick,
      review?.enabled === true ? review : undefined,
      model.confirmed,
    )
  }

  const baseChoice: ModelChoice = { kind: 'inherit' }
  if (roster === undefined || !needWorkspace) {
    const review = reviewAsk ? await askReviewCard(ctx, agent, reviewWire.defaultRounds) : undefined
    return finish(baseChoice, 'origin', review?.enabled === true ? review : undefined, false)
  }
  const workspace = await askWorkspaceCard(ctx, agent, roster)
  if (workspace.kind === 'cancel') return workspace
  const review = reviewAsk ? await askReviewCard(ctx, agent, reviewWire.defaultRounds) : undefined
  return finish(baseChoice, workspace.pick, review?.enabled === true ? review : undefined, false)
}

/** One picker row's display name, falling back to the bare route. */
function named(label: string, route: RouteSummary | undefined): string {
  if (route === undefined) return label
  const effort = route.reasoningEffort === undefined ? '' : ` · 强度 ${route.reasoningEffort}`
  return `${label}（${route.provider}/${route.model}${effort}）`
}

/** Human-readable name of a resolved choice for the command result. */
function describeChoice(
  choice: ModelChoice,
  inherited: RouteSummary | undefined,
  fallback: RouteSummary | undefined,
): string {
  if (choice.kind === 'model') {
    const route = `${choice.provider}/${choice.model}`
    return choice.reasoningEffort === undefined
      ? route
      : `${route}（强度 ${choice.reasoningEffort}）`
  }
  return choice.kind === 'default'
    ? named(LABEL_DEFAULT, fallback)
    : named(LABEL_INHERIT, inherited)
}

/** Human-readable preset verdict for the command result. */
function describePreset(presets: PresetRoster, preset: PresetChoice): string {
  if (preset.kind === 'preset') return presetName(presets, preset.id)
  return presets.inherited === undefined
    ? '继承当前（无预设）'
    : `继承当前（${presetName(presets, presets.inherited)}）`
}

/** One delivery-mode handoff: same brief, but the successor is an existing session rather than a new one. */
interface DeliveryStart {
  readonly rt: HandoffRuntime
  readonly agent: Agent
  readonly cwd: string
  readonly originTitle: string
  readonly taskText: string
  readonly briefPath: string
  readonly metaPath: string
  readonly originSession: string
  readonly createdAt: number
  readonly notOrigin: boolean
  readonly existingBrief: string | undefined
  readonly target: {
    readonly sessionId: string
    readonly title?: string
    readonly cwd?: string
    readonly requestId?: string
  }
}

/** Queue the brief into the chosen session and stop there: the receipt is the whole contract. */
async function startDelivery(input: DeliveryStart): Promise<CommandResult> {
  const { rt, agent, cwd, originTitle, taskText, briefPath, metaPath, originSession, createdAt } =
    input
  const { ctx } = rt
  const target = input.target
  const crossWorkspace = target.cwd !== undefined && target.cwd !== cwd
  const delivery = {
    sessionId: target.sessionId,
    requestId: target.requestId ?? `handoff:${basename(briefPath)}`,
    ...(target.title === undefined ? {} : { title: target.title }),
  }
  const pending: PendingHandoff = {
    agent,
    cwd,
    target: { path: cwd, title: originTitle },
    crossWorkspace,
    briefPath,
    task: taskText,
    ...(input.notOrigin ? { originLabel: originSession } : {}),
    choice: { kind: 'inherit' },
    preset: { kind: 'inherit' },
    rememberModel: false,
    team: false,
    goal: false,
    delivery,
    startedAt: Date.now(),
    stop: () => {},
  }
  try {
    await writeMeta(metaPath, {
      version: 1,
      task: taskText,
      originSession,
      target: { path: cwd, title: originTitle },
      choice: pending.choice,
      preset: pending.preset,
      createdAt,
      delivery,
    })
  } catch (error) {
    ctx
      .logger(PACKAGE_NAME)
      .warn('delivery meta write failed; this handoff will not be retryable', {
        error: String(error),
        metaPath,
      })
  }
  const targetLabel = `${target.title ?? '(无标题会话)'}（${target.sessionId}）`
  if (input.existingBrief !== undefined && input.existingBrief.includes(COMPLETE_MARKER)) {
    try {
      await deliverHandoff(rt, pending, input.existingBrief)
    } catch (error) {
      return fail(`投递失败：${String(error)}。记录未标记，可再次执行 /handoff 重试。`)
    }
    return ok(
      ['Handoff delivered.', `- Target session: ${targetLabel}`, `- Brief: \`${briefPath}\``].join(
        '\n',
      ),
    )
  }
  const cross = crossWorkspace ? { title: target.title ?? target.sessionId } : undefined
  const instruction =
    input.existingBrief === undefined
      ? briefInstruction(briefPath, taskText, rt.maxBriefChars, cross)
      : continueInstruction(briefPath, taskText, rt.maxBriefChars, cross)
  agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: instruction }],
      source: { kind: 'user' },
    }),
  )
  rt.pending.set(keyOf(agent), pending)
  startHandoffWatch(rt, pending)
  ctx.logger(PACKAGE_NAME).info('handoff delivery requested', {
    session: keyOf(agent),
    briefPath,
    target: target.sessionId,
  })
  return ok(
    [
      'Handoff delivery started.',
      `- Target session: ${targetLabel}`,
      `- Brief target: \`${briefPath}\``,
      'The brief is queued as the next user message there; if that session is running, it follows its current turn.',
    ].join('\n'),
  )
}

/**
 * Build the `/handoff` command definition.
 * A plain handoff resolves the origin workspace and publishes its card; the other rows, the per-directory creation probes, the session roster and the model catalog are loaded only when the operator opens that option, or for the flag paths and question cards that need them up front.
 */
export function handoffCommandDefinition(rt: HandoffRuntime): CommandDefinition {
  const { ctx, config } = rt
  return {
    name: COMMAND_NAME,
    description:
      'summarize this session into a self-contained brief, then start a fresh session on the task; a bare /handoff retries the last unfinished handoff',
    input: {
      hint: '[--model provider/model] [--workspace <title|path>] [--retry] [--review] [--review-rounds <n>] <task description>',
    },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      const agent = invocation.agent
      let task = invocation.rawInput.trim()
      const usage = `Usage: /handoff [${DELIVERY_FLAG} <session id|title>] [${MODEL_FLAG} provider/model] [${WORKSPACE_FLAG} <title|path|new>] [${NEW_NAME_FLAG} <name>] [${BASE_FLAG} <@-|@|bookmark>] [${RETRY_FLAG}] [${REVIEW_FLAG}] [${REVIEW_ROUNDS_FLAG} <n>] <task description>`

      let flagChoice: ModelChoice | undefined
      let flagWorkspaceSpec: string | undefined
      let deliverySpec: string | undefined
      let workspaceSpec: string | undefined
      let newNameSpec: string | undefined
      let baseSpec: string | undefined
      let retryFlag = false
      let reviewFlag = false
      let reviewRoundsFlag: number | undefined
      for (;;) {
        if (task === RETRY_FLAG) {
          retryFlag = true
          task = ''
          break
        }
        if (task.startsWith(`${RETRY_FLAG} `)) {
          retryFlag = true
          task = task.slice(RETRY_FLAG.length + 1).trim()
          continue
        }
        if (task === REVIEW_FLAG) {
          reviewFlag = true
          task = ''
          break
        }
        if (task.startsWith(`${REVIEW_FLAG} `)) {
          reviewFlag = true
          task = task.slice(REVIEW_FLAG.length + 1).trim()
          continue
        }
        if (task.startsWith(`${REVIEW_ROUNDS_FLAG} `)) {
          const rest = task.slice(REVIEW_ROUNDS_FLAG.length + 1).trim()
          const space = rest.indexOf(' ')
          const token = space === -1 ? rest : rest.slice(0, space)
          const rounds = Number(token)
          if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50) return fail(usage)
          reviewFlag = true
          reviewRoundsFlag = rounds
          task = space === -1 ? '' : rest.slice(space + 1).trim()
          continue
        }
        if (task.startsWith(`${DELIVERY_FLAG} `)) {
          const rest = task.slice(DELIVERY_FLAG.length + 1).trim()
          const space = rest.indexOf(' ')
          const spec = space === -1 ? rest : rest.slice(0, space)
          if (spec.length === 0) return fail(usage)
          deliverySpec = spec
          task = space === -1 ? '' : rest.slice(space + 1).trim()
          continue
        }
        if (task.startsWith(`${NEW_NAME_FLAG} `)) {
          const rest = task.slice(NEW_NAME_FLAG.length + 1).trim()
          const space = rest.indexOf(' ')
          const spec = space === -1 ? rest : rest.slice(0, space)
          if (spec.length === 0) return fail(usage)
          newNameSpec = spec
          task = space === -1 ? '' : rest.slice(space + 1).trim()
          continue
        }
        if (task.startsWith(`${BASE_FLAG} `)) {
          const rest = task.slice(BASE_FLAG.length + 1).trim()
          const space = rest.indexOf(' ')
          const spec = space === -1 ? rest : rest.slice(0, space)
          if (spec.length === 0) return fail(usage)
          baseSpec = spec
          task = space === -1 ? '' : rest.slice(space + 1).trim()
          continue
        }
        const flag = task.startsWith(`${MODEL_FLAG} `)
          ? MODEL_FLAG
          : task.startsWith(`${WORKSPACE_FLAG} `)
            ? WORKSPACE_FLAG
            : undefined
        if (flag === undefined) break
        const rest = task.slice(flag.length + 1).trim()
        if (flag === WORKSPACE_FLAG) {
          const titled = consumeTitleSpec(ctx, rest)
          if (titled !== undefined) {
            flagWorkspaceSpec = titled.spec
            task = titled.remaining
            continue
          }
        }
        const space = rest.indexOf(' ')
        if (space === -1) return fail(usage)
        const spec = rest.slice(0, space)
        if (flag === MODEL_FLAG) {
          const route = parseModelFlagValue(spec)
          if (route === undefined) return fail(usage)
          flagChoice = { kind: 'model', provider: route.provider, model: route.model }
        } else if (spec.length === 0) {
          return fail(usage)
        } else if (spec === 'new') {
          workspaceSpec = 'new'
        } else {
          flagWorkspaceSpec = spec
        }
        task = rest.slice(space + 1).trim()
      }
      if (retryFlag && task.length > 0) {
        return fail(
          `${RETRY_FLAG} 与任务描述互斥：重试上一次交接时不写任务（沿用原任务），发起新交接时才写任务描述。\n${usage}`,
        )
      }
      const retry = retryFlag || task.length === 0

      const key = keyOf(agent)
      if (rt.pending.has(key)) {
        return fail('A handoff is already in flight for this session; wait for it to finish first.')
      }

      const cwd = agent.session.header.cwd
      if (cwd === undefined) {
        return fail(
          'This session records no working directory, so a handoff target workspace is unknown.',
        )
      }

      let flagTarget: HandoffTarget | undefined
      if (flagWorkspaceSpec !== undefined) {
        const resolved = await resolveFlagTarget(ctx, flagWorkspaceSpec)
        if ('error' in resolved) return fail(resolved.error)
        flagTarget = resolved.target
      }
      if ((newNameSpec !== undefined || baseSpec !== undefined) && workspaceSpec !== 'new') {
        return fail(`${NEW_NAME_FLAG} / ${BASE_FLAG} 只用于 ${WORKSPACE_FLAG} new。`)
      }

      if (
        deliverySpec !== undefined &&
        (flagChoice !== undefined || flagWorkspaceSpec !== undefined || reviewFlag)
      ) {
        return fail(
          `投递模式不接受 ${MODEL_FLAG} / ${WORKSPACE_FLAG} / ${REVIEW_FLAG}：目标是已有会话，执行形态由它自己决定。`,
        )
      }

      const browserCard = rt.channel?.clientAttached() === true
      const origin = await snapshotOrigin(ctx, cwd)
      const createByPath = new Map<string, Promise<TargetCreate | undefined>>()
      /** One directory's creation support, probed at most once: the card's option and the submit check share the answer. */
      const loadCreate = (path: string): Promise<TargetCreate | undefined> => {
        const started = createByPath.get(path) ?? snapshotTargetCreate(ctx, key, path)
        createByPath.set(path, started)
        return started
      }
      let othersLoad: Promise<readonly WorkspaceSummary[]> | undefined
      /** Every other registered workspace, fetched at most once: the card's picker and the workspace question share it. */
      const loadWorkspaces = async (): Promise<WorkspaceRoster> => ({
        origin,
        others: await (othersLoad ??= snapshotOthers(ctx, origin.id)),
      })
      let sessionsLoad: Promise<DeliveryRoster | undefined> | undefined
      /** The delivery roster, fetched at most once: the card's roster and the submit-time check share it. */
      const loadSessions = (): Promise<DeliveryRoster | undefined> =>
        (sessionsLoad ??= snapshotDeliverySessions(ctx, key))
      let modelsLoad: Promise<CatalogSnapshot | undefined> | undefined
      let modelsKnown: CatalogSnapshot | undefined
      /** The model catalog, fetched at most once per successful answer: a failed lookup is retried when the option reopens. */
      const loadModels = async (): Promise<CatalogSnapshot | undefined> => {
        if (modelsKnown !== undefined) return modelsKnown
        modelsLoad ??= loadModelCatalog(ctx)
        const snapshot = await modelsLoad
        if (snapshot === undefined) modelsLoad = undefined
        else modelsKnown = snapshot
        return snapshot
      }

      const roster = browserCard && flagChoice === undefined ? undefined : await loadWorkspaces()
      const originCreate =
        !browserCard || workspaceSpec === 'new' ? await loadCreate(origin.path) : undefined
      if (workspaceSpec === 'new' && originCreate === undefined)
        return fail('当前组合没有可用的工作区创建能力（worktrees 服务缺失或该目录不是仓库）。')
      if (baseSpec !== undefined && baselineFor(originCreate, baseSpec) === undefined)
        return fail(
          `${BASE_FLAG} "${baseSpec}" 不在可选基线里：${
            originCreate?.baselines.map((baseline) => baseline.from ?? '(HEAD)').join('、') ??
            '(无)'
          }`,
        )
      let creationOffered = canCreateAnywhere(ctx)
      if (roster !== undefined && creationOffered) {
        const probes = await Promise.all(
          roster.others.filter((row) => !row.missing).map((row) => loadCreate(row.path)),
        )
        creationOffered = originCreate !== undefined || probes.some((one) => one !== undefined)
      }
      /** Whether the roster offers another usable workspace: the card needs the answer, not the rows. */
      function offersOtherWorkspace(): boolean {
        return roster === undefined
          ? hasOtherWorkspaces(ctx, origin.id)
          : roster.others.some((row) => !row.missing)
      }
      const otherWorkspace = offersOtherWorkspace()
      const needWorkspace =
        flagTarget === undefined && (otherWorkspace || (creationOffered && workspaceSpec !== 'new'))
      let deliveryTarget:
        | { sessionId: string; title?: string; cwd?: string; requestId?: string }
        | undefined
      if (deliverySpec !== undefined) {
        const deliveryRoster = await loadSessions()
        if (deliveryRoster === undefined)
          return fail('宿主没有可用的会话列表，无法投递到已有会话。')
        const resolved = resolveDeliveryTarget(deliveryRoster, deliverySpec)
        if ('error' in resolved) return fail(resolved.error)
        deliveryTarget = resolved
      }

      const workspace = cwd.replace(/\/+$/u, '')
      const dir =
        config.dir?.startsWith('/') === true
          ? config.dir.replace(/\/+$/u, '')
          : `${workspace}/${config.dir ?? DEFAULT_BRIEF_DIR}`

      let recovered: RecoveredHandoff | undefined
      if (retry) {
        recovered = await findLatestUnspawned(dir, ctx.logger(PACKAGE_NAME))
        if (recovered === undefined) {
          return fail(
            `没有可重试的交接：${dir} 里没有未完成的记录。发起新交接请写 /handoff <任务描述>。`,
          )
        }
      }
      let existingBrief: string | undefined
      if (recovered !== undefined) {
        try {
          existingBrief = await readFile(recovered.briefPath, 'utf8')
        } catch (error) {
          debugQuietly(
            ctx.logger(PACKAGE_NAME),
            'handoff brief %s is not readable on retry; re-issuing the instruction (%s)',
            recovered.briefPath,
            errorTag(error),
          )
        }
      }

      if (deliveryTarget === undefined && recovered?.meta.delivery !== undefined) {
        const stored = recovered.meta.delivery
        const deliveryRoster = await loadSessions()
        if (deliveryRoster === undefined)
          return fail('宿主没有可用的会话列表，无法投递到已有会话。')
        const row = deliveryRoster.sessions.find((session) => session.id === stored.sessionId)
        if (row === undefined) {
          return fail(
            `上次投递的会话 ${stored.title ?? stored.sessionId}（${stored.sessionId}）已不在可投递列表里：它可能已被删除，或是 subagent 会话。请用 /handoff --to <会话> 重新指定目标。`,
          )
        }
        deliveryTarget = {
          sessionId: row.id,
          ...(row.title === undefined ? {} : { title: row.title }),
          ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
          requestId: stored.requestId,
        }
      }

      const briefPath = recovered?.briefPath ?? `${dir}/${timestampSlug(new Date())}-handoff.md`
      const metaPath = metaPathFor(briefPath)
      const taskText = recovered?.meta.task ?? task
      const originSession = recovered?.meta.originSession ?? key
      const createdAt = recovered?.meta.createdAt ?? Date.now()
      const previousWorkspaceId = recovered?.meta.target.workspaceId ?? 'origin'
      const previous: PreviousDefaults | undefined =
        recovered === undefined
          ? undefined
          : {
              workspaceId: previousWorkspaceId,
              ...(previousWorkspaceId === 'origin'
                ? {}
                : await summaryById(ctx, previousWorkspaceId).then((row) =>
                    row === undefined ? {} : { workspace: row },
                  )),
            }
      const remembered = await rt.preferences?.read()
      const preferredChoice: ModelChoice =
        flagChoice !== undefined
          ? { kind: 'inherit' }
          : (recovered?.meta.choice ?? remembered ?? { kind: 'inherit' })
      const originPreset = ctx.get('agentPresets')?.composedPreset(agent.ctx)
      const suggestedPreset =
        originPreset === undefined
          ? undefined
          : ctx.get('presetKit')?.policyFor(originPreset)?.features?.handoffDefaultPreset
      const defaultPreset: PresetChoice =
        recovered?.meta.preset ??
        (typeof suggestedPreset === 'string' && suggestedPreset.length > 0
          ? { kind: 'preset', id: suggestedPreset }
          : { kind: 'inherit' })
      let defaultChoice =
        flagChoice === undefined
          ? choiceForPreset(ctx, agent, preferredChoice, defaultPreset)
          : preferredChoice
      const presets = await snapshotPresets(ctx, agent)
      const needsCatalog =
        flagChoice === undefined &&
        modelPolicyIssue(ctx, agent, defaultChoice, defaultPreset) !== undefined
      const wantsRoutes =
        needsCatalog || (!browserCard && flagChoice === undefined && config.modelMenu !== false)
      const wantsValidation = flagChoice === undefined && defaultChoice.kind === 'model'
      const catalog =
        !browserCard && (wantsRoutes || wantsValidation) ? await loadModels() : undefined
      if (needsCatalog && catalog !== undefined) {
        defaultChoice = choiceForPreset(ctx, agent, preferredChoice, defaultPreset, catalog)
      }
      const catalogChoiceIssue =
        flagChoice === undefined && catalog !== undefined
          ? modelChoiceIssue(catalog, defaultChoice)?.message
          : undefined
      const choiceIssue =
        catalogChoiceIssue ?? modelPolicyIssue(ctx, agent, defaultChoice, defaultPreset)
      const presetIssue = presets === undefined ? undefined : presetProblem(presets, defaultPreset)
      const defaults: ChoiceDefaults = {
        choice: defaultChoice,
        ...(choiceIssue === undefined ? {} : { choiceIssue }),
        preset: defaultPreset,
        ...(presetIssue === undefined ? {} : { presetIssue }),
      }
      const notOrigin = String(agent.id) !== originSession
      const loaders: ChoiceLoaders | undefined = browserCard
        ? {
            workspaces: async () => (await loadWorkspaces()).others,
            createWorkspace: async (path) => {
              const one = await loadCreate(path)
              return one === undefined ? undefined : wireCreate(one).wire
            },
            sessions: async () => (await loadSessions())?.sessions,
            models: async () => {
              const snapshot = await loadModels()
              if (snapshot === undefined) return undefined
              const verdict = modelChoiceIssue(snapshot, defaults.choice)
              return { ...wireCatalog(snapshot), ...(verdict === undefined ? {} : { verdict }) }
            },
          }
        : undefined
      const card: ChoiceCardInput | undefined =
        loaders === undefined
          ? undefined
          : {
              loaders,
              switchWorkspace: flagTarget === undefined && otherWorkspace,
              createWorkspace: creationOffered,
              deliveryAvailable: ctx.get('sessionController') !== undefined,
            }

      if (deliveryTarget !== undefined) {
        return startDelivery({
          rt,
          agent,
          cwd,
          originTitle: origin.title,
          taskText,
          briefPath,
          metaPath,
          originSession,
          createdAt,
          notOrigin,
          existingBrief,
          target: deliveryTarget,
        })
      }

      if (defaultPreset.kind === 'preset' && presets === undefined) {
        return fail(
          `无法挂载预设 ${defaultPreset.id}：当前组合没有可用的预设注册表（agentPresets 缺失或无法读取）。` +
            '请修复组合后重试；本次交接记录未被标记为已创建。',
        )
      }

      const triggersMounted = ctx.get('triggerBindings') !== undefined
      const reviewWire: ReviewWire | undefined = reviewFlag
        ? { defaultRounds: reviewRoundsFlag ?? DEFAULT_REVIEW_ROUNDS, enabled: true, fixed: true }
        : triggersMounted
          ? {
              defaultRounds: recovered?.meta.review?.maxRounds ?? DEFAULT_REVIEW_ROUNDS,
              ...(recovered?.meta.review !== undefined ? { enabled: true } : {}),
            }
          : undefined
      const fixedRoute: RouteSummary | undefined =
        flagChoice !== undefined && flagChoice.kind === 'model'
          ? {
              provider: flagChoice.provider,
              model: flagChoice.model,
              ...(flagChoice.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: flagChoice.reasoningEffort }),
            }
          : undefined
      const fixedWorkspace: WorkspaceWire | undefined =
        flagTarget === undefined
          ? undefined
          : {
              id: flagTarget.workspaceId ?? 'origin',
              title: flagTarget.title,
              path: flagTarget.path,
              missing: false,
            }

      if (config.confirm === false) {
        const stale = flagChoice === undefined ? defaults.choiceIssue : undefined
        if (stale !== undefined) {
          return fail(`${stale}。请用 ${MODEL_FLAG} 指定本次模型，或在配置卡中重新选择。`)
        }
        if (defaults.presetIssue !== undefined) {
          return fail(`${defaults.presetIssue}。请修复或更换预设后再试。`)
        }
      }

      let choice: ModelChoice
      let preset: PresetChoice
      let target: HandoffTarget
      let dialogReview: ReviewPick | undefined
      let createPick: { name?: string; from?: string } | undefined =
        workspaceSpec === 'new'
          ? {
              ...(newNameSpec === undefined ? {} : { name: newNameSpec }),
              ...(baseSpec === undefined ? {} : { from: baseSpec }),
            }
          : undefined
      if (createPick === undefined && recovered?.meta.createWorkspace !== undefined) {
        createPick = recovered.meta.createWorkspace
      }
      let teamOn = recovered?.meta.team === true
      let goalOn = recovered?.meta.goal === true
      let confirmedModel = false
      const taskLabel = retry ? `重试：${taskText}` : taskText
      const reviewOpen = reviewWire !== undefined && reviewWire.fixed !== true
      if (
        flagChoice !== undefined &&
        (flagTarget !== undefined || createPick !== undefined || !needWorkspace) &&
        !reviewOpen &&
        defaults.presetIssue === undefined
      ) {
        choice = flagChoice
        target = flagTarget ?? targetForOrigin(origin)
        preset = defaultPreset
      } else if (
        flagChoice !== undefined &&
        (flagTarget !== undefined || createPick !== undefined)
      ) {
        choice = flagChoice
        target = flagTarget ?? targetForOrigin(origin)
        preset = defaultPreset
        const presetAsk = defaults.presetIssue !== undefined
        if (
          ((reviewWire !== undefined && reviewWire.fixed !== true) || presetAsk) &&
          config.confirm !== false
        ) {
          const outcome = await resolveChoice({
            rt,
            agent,
            task: taskLabel,
            origin,
            ...(roster === undefined ? {} : { roster }),
            needWorkspace: false,
            modelFixed: true,
            defaults,
            ...(presets === undefined ? {} : { presets }),
            ...(catalog === undefined ? {} : { catalog }),
            ...(previous === undefined ? {} : { previous }),
            ...(reviewWire === undefined ? {} : { reviewWire }),
            ...(teamOn || goalOn ? { agencyOn: { team: teamOn, goal: goalOn } } : {}),
            ...(loaders === undefined ? {} : { card: { loaders } }),
            fixedRoute,
            fixedWorkspace,
          })
          if (outcome.kind === 'cancel') {
            return outcome.reason === undefined ? ok('Handoff cancelled.') : fail(outcome.reason)
          }
          if (outcome.review?.enabled === true) dialogReview = outcome.review
          if (outcome.team !== undefined) teamOn = outcome.team
          if (outcome.goal !== undefined) goalOn = outcome.goal
          preset = outcome.preset ?? defaultPreset
        }
      } else if (config.confirm !== false) {
        const outcome = await resolveChoice({
          rt,
          agent,
          task: taskLabel,
          origin,
          ...(roster === undefined ? {} : { roster }),
          needWorkspace,
          modelFixed: flagChoice !== undefined,
          defaults,
          ...(presets === undefined ? {} : { presets }),
          ...(catalog === undefined ? {} : { catalog }),
          ...(previous === undefined ? {} : { previous }),
          ...(reviewWire === undefined ? {} : { reviewWire }),
          ...(teamOn || goalOn ? { agencyOn: { team: teamOn, goal: goalOn } } : {}),
          ...(card === undefined ? {} : { card }),
          fixedRoute,
          fixedWorkspace,
        })
        if (outcome.kind === 'cancel') {
          return outcome.reason === undefined ? ok('Handoff cancelled.') : fail(outcome.reason)
        }
        if (outcome.delivery !== undefined) {
          if (flagChoice !== undefined || flagTarget !== undefined) {
            return fail(
              `投递模式不接受 ${MODEL_FLAG} / ${WORKSPACE_FLAG}：目标是已有会话，执行形态由它自己决定。`,
            )
          }
          const picked = (await loadSessions())?.sessions.find(
            (session) => session.id === outcome.delivery?.sessionId,
          )
          return startDelivery({
            rt,
            agent,
            cwd,
            originTitle: origin.title,
            taskText,
            briefPath,
            metaPath,
            originSession,
            createdAt,
            notOrigin: String(agent.id) !== originSession,
            existingBrief,
            target: {
              sessionId: outcome.delivery.sessionId,
              ...(picked?.title === undefined ? {} : { title: picked.title }),
              ...(picked?.cwd === undefined ? {} : { cwd: picked.cwd }),
            },
          })
        }
        if (outcome.choice === undefined)
          return fail('配置卡没有返回模型选择，请重新执行 /handoff。')
        choice = flagChoice ?? outcome.choice
        preset = outcome.preset ?? defaultPreset
        dialogReview = outcome.review
        if (outcome.team !== undefined) teamOn = outcome.team
        if (outcome.goal !== undefined) goalOn = outcome.goal
        if (outcome.createWorkspaceAsked === true) createPick = outcome.createWorkspace
        confirmedModel = outcome.confirmedModel
        const resolved = flagTarget ?? (await resolvePick(ctx, origin, outcome.workspace))
        if ('error' in resolved) return fail(resolved.error)
        if (outcome.createWorkspace !== undefined) {
          const offered = await loadCreate(resolved.path)
          const pickedCreate = offered === undefined ? undefined : wireCreate(offered).wire
          const usable =
            pickedCreate !== undefined &&
            pickedCreate.blocked === undefined &&
            (outcome.createWorkspace.from === undefined
              ? pickedCreate.baselines.length > 0
              : pickedCreate.baselines.some(
                  (baseline) => baseline.from === outcome.createWorkspace?.from,
                ))
          if (!usable) {
            return fail(
              `基线 "${outcome.createWorkspace.from ?? '(默认)'}" 不在这个工作区的可选基线里：${
                pickedCreate?.baselines.map((baseline) => baseline.from ?? '(HEAD)').join('、') ??
                pickedCreate?.blocked ??
                '(无)'
              }`,
            )
          }
        }
        target = resolved
      } else if (previous !== undefined) {
        choice = flagChoice ?? defaults.choice
        preset = defaultPreset
        if (flagTarget !== undefined) {
          target = flagTarget
        } else if (previous.workspaceId !== undefined && previous.workspaceId !== 'origin') {
          target = (await resolveTargetById(ctx, previous.workspaceId)) ?? targetForOrigin(origin)
        } else {
          target = targetForOrigin(origin)
        }
      } else {
        choice = flagChoice ?? defaults.choice
        preset = defaultPreset
        target = flagTarget ?? targetForOrigin(origin)
      }

      const knownCatalog = catalog ?? modelsKnown
      if (flagChoice === undefined && knownCatalog !== undefined) {
        const stale = modelChoiceIssue(knownCatalog, choice)
        if (stale !== undefined) {
          return fail(
            `${stale.message}。请重新执行 /handoff 并在配置卡中选择模型（或用 ${MODEL_FLAG} 指定本次模型）。`,
          )
        }
      }
      if (presets !== undefined) {
        const stale = presetProblem(presets, preset)
        if (stale !== undefined)
          return fail(`${stale}。请重新执行 /handoff 并在配置卡中重新选择预设。`)
      }
      const policyIssue = modelPolicyIssue(ctx, agent, choice, preset)
      if (policyIssue !== undefined) {
        return fail(`${policyIssue}。请重新执行 /handoff 并选择符合目标预设的模型。`)
      }

      const crossWorkspace = target.path !== origin.path
      const choiceText = describeChoice(choice, sessionRoute(agent), defaultRoute(ctx))
      const presetText = presets === undefined ? undefined : describePreset(presets, preset)
      const rememberModel = flagChoice === undefined && confirmedModel

      const previousReview = recovered?.meta.review
      const reviewEnabled =
        reviewFlag ||
        dialogReview?.enabled === true ||
        (config.confirm === false && recovered !== undefined && previousReview !== undefined)
      const review = reviewEnabled
        ? {
            maxRounds: reviewFlag
              ? (reviewRoundsFlag ?? DEFAULT_REVIEW_ROUNDS)
              : (dialogReview?.rounds ?? previousReview?.maxRounds ?? DEFAULT_REVIEW_ROUNDS),
          }
        : undefined

      try {
        await writeMeta(metaPath, {
          version: 1,
          task: taskText,
          originSession,
          target,
          choice,
          preset,
          createdAt,
          ...(recovered?.meta.workspaceCreated === undefined
            ? {}
            : { workspaceCreated: recovered.meta.workspaceCreated }),
          ...(createPick === undefined ? {} : { createWorkspace: createPick }),
          ...(teamOn ? { team: true } : {}),
          ...(goalOn ? { goal: true } : {}),
          ...(review === undefined ? {} : { review }),
        })
      } catch (error) {
        ctx.logger(PACKAGE_NAME).warn('meta write failed; this handoff will not be retryable', {
          error: String(error),
          metaPath,
        })
      }

      if (existingBrief !== undefined && existingBrief.includes(COMPLETE_MARKER)) {
        const pending: PendingHandoff = {
          agent,
          cwd,
          target,
          crossWorkspace,
          briefPath,
          task: taskText,
          originLabel: originSession,
          choice,
          preset,
          rememberModel,
          team: teamOn,
          goal: goalOn,
          ...(createPick === undefined ? {} : { createWorkspace: createPick }),
          ...(recovered?.meta.workspaceCreated === undefined
            ? {}
            : { workspaceCreated: recovered.meta.workspaceCreated }),
          ...(review === undefined ? {} : { review }),
          startedAt: Date.now(),
          stop: () => {},
        }
        try {
          await spawnHandoff(rt, pending, existingBrief)
        } catch (error) {
          ctx.logger(PACKAGE_NAME).warn('retry spawn failed', { error: String(error), briefPath })
          return fail(
            `重试失败：新会话创建未成功（${String(error)}）。记录未标记，可再次执行 /handoff 重试。`,
          )
        }
        ctx.logger(PACKAGE_NAME).info('handoff resumed; brief already complete', {
          session: key,
          briefPath,
          choice: choiceText,
          target: target.path,
        })
        return ok(
          [
            'Handoff resumed — the brief was already complete, so the fresh session has been spawned.',
            `- Brief: \`${briefPath}\`（发起于 ${new Date(createdAt).toLocaleString('zh-CN')}）`,
            `- Model: ${choiceText}`,
            ...(presetText === undefined ? [] : [`- Preset: ${presetText}`]),
            ...(crossWorkspace ? [`- Target workspace: ${target.title} (\`${target.path}\`)`] : []),
            ...(review === undefined
              ? []
              : [
                  `- Auto review: 已请求（最多 ${review.maxRounds} 轮）——绑定随新会话创建进行，成功后本会话标题栏出现「触发」状态；失败会在此通知并降级普通交接`,
                ]),
            ...(teamOn ? ['- Agent team: 新会话首条 prompt 之前开启'] : []),
            ...(goalOn ? ['- Goal: 新会话首条 prompt 之前创建并激活'] : []),
          ].join('\n'),
        )
      }

      const crossHint =
        createPick !== undefined
          ? { title: createPick.name ?? '新建工作区' }
          : crossWorkspace
            ? { title: target.title }
            : undefined
      const instruction =
        existingBrief === undefined
          ? briefInstruction(briefPath, taskText, rt.maxBriefChars, crossHint)
          : continueInstruction(briefPath, taskText, rt.maxBriefChars, crossHint)
      const notOriginNote = notOrigin
        ? `[handoff] 本次为重试，原会话是 ${originSession}；你并非原会话，无法从你的历史确认的内容不要臆造，写进 Open questions。\n`
        : ''
      agent.followup(
        createUserMessage({
          content: [
            {
              type: 'text',
              text: notOriginNote + instruction,
            },
          ],
          source: { kind: 'user' },
        }),
      )

      const pending: PendingHandoff = {
        agent,
        cwd,
        target,
        crossWorkspace,
        briefPath,
        task: taskText,
        ...(recovered === undefined ? {} : { originLabel: originSession }),
        choice,
        preset,
        rememberModel,
        team: teamOn,
        goal: goalOn,
        ...(createPick === undefined ? {} : { createWorkspace: createPick }),
        ...(recovered?.meta.workspaceCreated === undefined
          ? {}
          : { workspaceCreated: recovered.meta.workspaceCreated }),
        ...(review === undefined ? {} : { review }),
        startedAt: Date.now(),
        stop: () => {},
      }
      rt.pending.set(key, pending)
      startHandoffWatch(rt, pending)

      ctx
        .logger(PACKAGE_NAME)
        .info(recovered === undefined ? 'handoff requested' : 'handoff retry started', {
          session: key,
          briefPath,
          choice: choiceText,
          target: target.path,
        })
      const resumeNote =
        recovered === undefined
          ? undefined
          : existingBrief === undefined
            ? 'Handoff resumed — the brief was never written, so the briefing instruction was re-issued.'
            : 'Handoff resumed — the existing partial brief will be completed in place.'
      return ok(
        [
          resumeNote ?? 'Handoff started.',
          `- Brief target: \`${briefPath}\`${recovered === undefined ? '' : ' (retry)'}`,
          `- Model: ${choiceText}`,
          ...(presetText === undefined ? [] : [`- Preset: ${presetText}`]),
          ...(crossWorkspace ? [`- Target workspace: ${target.title} (\`${target.path}\`)`] : []),
          ...(review === undefined
            ? []
            : [
                `- Auto review: 已请求（最多 ${review.maxRounds} 轮）——绑定随新会话创建进行，成功后本会话标题栏出现「触发」状态；失败会在此通知并降级普通交接`,
              ]),
          ...(teamOn ? ['- Agent team: 新会话首条 prompt 之前开启'] : []),
          ...(goalOn ? ['- Goal: 新会话首条 prompt 之前创建并激活'] : []),
          crossWorkspace
            ? `The new session appears in workspace "${target.title}" once the brief is complete (timeout ${Math.round(rt.timeoutMs / 1000)}s).`
            : `The new session appears in this workspace's sidebar (title "Handoff: …") once the brief is complete (timeout ${Math.round(rt.timeoutMs / 1000)}s).`,
        ].join('\n'),
      )
    },
  }
}
