import Schema from '@deepseek-ai/schemastery'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type {
  SubagentActivation,
  SubagentProvider,
  SubagentResult,
} from '@deepseek-ai/dsh-subagent'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { registerRosterListeners } from './roster-context.js'
import {
  ConfigError,
  registerConfig,
  registerConfigStatusRoute,
  type ConfigState,
  type ConfigStore,
} from '@dsh-extensions/config'

export const name = 'dsh-crew'
export const inject = [
  'tools',
  'subagents',
  'llm',
  'systemPrompt',
  'workingDirectory',
  'tokenMeter',
  'sessionQuery',
]

const PACKAGE_NAME = 'dsh-crew'
const CONFIG_FILE_NAME = 'crew.yaml'
const STATUS_PREFIX = '/dsh-crew'

export interface Config {
  provider: string

  configFile?: string
}

export const Config = Schema.object({
  provider: Schema.string().default('spawn'),
  configFile: Schema.string().description(
    'Delegation policy path; empty uses $DSH_HOME/crew.yaml.',
  ),
})

export interface RouteTarget {
  provider: string

  model: string

  reasoningEffort?: string
}

export interface DelegationRoute {
  desc: string

  candidates: readonly RouteTarget[]
}

export interface CrewPolicy {
  routes: Record<string, DelegationRoute>
}

const ROOT_KEYS = new Set(['routes'])
const ROUTE_KEYS = new Set(['desc', 'candidates'])
const CANDIDATE_KEYS = new Set(['provider', 'model', 'reasoningEffort'])
const ROUTE_ID = /^[a-z][a-z0-9_-]*$/u
const MAX_ROUTE_ID_LENGTH = 40
const FORBIDDEN_ROUTE_IDS = new Set(['__proto__', 'constructor', 'prototype'])

function fail(path: string, message: string): never {
  throw new ConfigError(`${path}: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) return fail(path, 'expected an object')
  return value
}

function rejectUnknown(raw: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail(path, `unknown key "${key}"`)
  }
}

function requiredString(raw: Record<string, unknown>, key: string, path: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(`${path}.${key}`, 'expected a non-empty string')
  }
  return value.trim()
}

function optionalString(
  raw: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = raw[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(`${path}.${key}`, 'expected a non-empty string')
  }
  return value.trim()
}

export function parseCrewPolicy(document: unknown): CrewPolicy {
  const root = asRecord(document, 'config')
  rejectUnknown(root, ROOT_KEYS, 'config')
  const rawRoutes = asRecord(root.routes, 'config.routes')
  const entries = Object.entries(rawRoutes)
  if (entries.length === 0) fail('config.routes', 'needs at least one route')
  const routes: Record<string, DelegationRoute> = {}
  for (const [id, routeValue] of entries) {
    const path = `config.routes.${id}`
    if (!ROUTE_ID.test(id) || id.length > MAX_ROUTE_ID_LENGTH) {
      fail(
        'config.routes',
        `route id "${id}" must start with a lowercase letter and contain only lowercase letters, digits, "_" or "-" (at most ${MAX_ROUTE_ID_LENGTH} characters)`,
      )
    }
    if (FORBIDDEN_ROUTE_IDS.has(id)) fail(path, `"${id}" is not a usable route id`)
    const raw = asRecord(routeValue, path)
    rejectUnknown(raw, ROUTE_KEYS, path)
    const desc = requiredString(raw, 'desc', path)
    const rawCandidates = raw.candidates
    if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
      fail(`${path}.candidates`, 'needs at least one candidate')
    }
    const candidates = rawCandidates.map((candidate, index) => {
      const candidatePath = `${path}.candidates[${index}]`
      const record = asRecord(candidate, candidatePath)
      rejectUnknown(record, CANDIDATE_KEYS, candidatePath)
      const provider = requiredString(record, 'provider', candidatePath)
      const model = requiredString(record, 'model', candidatePath)
      const reasoningEffort = optionalString(record, 'reasoningEffort', candidatePath)
      const target: RouteTarget = { provider, model }
      if (reasoningEffort !== undefined) target.reasoningEffort = reasoningEffort
      return target
    })
    routes[id] = { desc, candidates }
  }
  return { routes }
}

function failureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const single = message.replaceAll(/\s+/gu, ' ').trim()
  return single.length > 200 ? `${single.slice(0, 197)}…` : single
}

export function routeName(target: RouteTarget): string {
  return `${target.provider}/${target.model}`
}

export function callConfigOf(target: RouteTarget): LlmCallConfig {
  return {
    provider: target.provider,
    model: target.model,
    ...(target.reasoningEffort === undefined || target.reasoningEffort === ''
      ? {}
      : { reasoningEffort: ReasoningEffortId(target.reasoningEffort) }),
  }
}

interface PlanUsageWindowShim {
  percent?: number
  resetAt?: number
}

interface PlanUsageSnapshotShim {
  fiveHour?: PlanUsageWindowShim
  weekly?: PlanUsageWindowShim
  monthly?: PlanUsageWindowShim
  monthlyMcp?: PlanUsageWindowShim
}

interface PlanUsageServiceShim {
  get(
    provider: string,
    options?: { maxAgeMs?: number; force?: boolean },
  ): Promise<PlanUsageSnapshotShim | undefined>
}

export interface RouteSelectionContext {
  llm: { resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig> }
  logger: { warn(message: string, ...args: unknown[]): void }
  get(name: string): unknown
}

export function anyWindowExhausted(
  snapshot: PlanUsageSnapshotShim | undefined,
  now: number,
): boolean {
  if (snapshot === undefined) return false
  return [snapshot.fiveHour, snapshot.weekly, snapshot.monthly, snapshot.monthlyMcp].some(
    (window) => {
      if (window === undefined || typeof window.percent !== 'number' || window.percent < 100)
        return false
      return window.resetAt === undefined || window.resetAt > now
    },
  )
}

const PLAN_SNAPSHOT_MAX_AGE_MS = 60_000

const PLAN_READ_BUDGET_MS = 2_000

function isPlanUsageService(value: unknown): value is PlanUsageServiceShim {
  return (
    typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
  )
}

async function providerExhausted(
  ctx: RouteSelectionContext,
  provider: string,
  deadline: number,
): Promise<boolean> {
  const planUsage = ctx.get('planUsage')
  if (!isPlanUsageService(planUsage)) return false
  const remaining = deadline - Date.now()
  if (remaining <= 0) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const budget = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), remaining)
    })
    const snapshot = await Promise.race([
      planUsage.get(provider, { maxAgeMs: PLAN_SNAPSHOT_MAX_AGE_MS }),
      budget,
    ])
    return anyWindowExhausted(snapshot, Date.now())
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface SkippedCandidate {
  target: RouteTarget
  reason: string
}

export interface RouteSelection {
  target: RouteTarget

  config: LlmCallConfig
  skipped: readonly SkippedCandidate[]
}

export async function selectRoute(
  ctx: RouteSelectionContext,
  policy: CrewPolicy,
  routeId: string,
  signal: AbortSignal,
): Promise<RouteSelection> {
  const route = Object.hasOwn(policy.routes, routeId) ? policy.routes[routeId] : undefined
  if (route === undefined) {
    const available = Object.keys(policy.routes).join(', ')
    throw new Error(
      `crew: unknown delegation route "${routeId}"${available === '' ? '' : `; available routes: ${available}`}`,
    )
  }
  const deadline = Date.now() + PLAN_READ_BUDGET_MS
  const quota = new Map<string, Promise<boolean>>()
  const exhausted = (provider: string): Promise<boolean> => {
    const cached = quota.get(provider)
    if (cached !== undefined) return cached
    const read = providerExhausted(ctx, provider, deadline)
    quota.set(provider, read)
    return read
  }
  const skipped: SkippedCandidate[] = []
  for (const target of route.candidates) {
    let config: LlmCallConfig
    try {
      config = await ctx.llm.resolveCallConfig(callConfigOf(target), signal)
    } catch (error) {
      if (signal.aborted) throw error
      skipped.push({ target, reason: `route unavailable (${failureDetail(error)})` })
      continue
    }
    if (await exhausted(target.provider)) {
      skipped.push({ target, reason: 'coding-plan window exhausted' })
      continue
    }
    return { target, config, skipped }
  }
  const detail = skipped.map((skip) => `${routeName(skip.target)} (${skip.reason})`).join(', ')
  throw new Error(
    `crew: no approved candidate for route "${routeId}" can serve this delegation: ${detail}`,
  )
}

function selectionNotice(routeId: string, selection: RouteSelection): string | undefined {
  if (selection.skipped.length === 0) return undefined
  const skipped = selection.skipped
    .map((skip) => `${routeName(skip.target)} (${skip.reason})`)
    .join(', ')
  return `route "${routeId}" ran on ${routeName(selection.target)} after skipping ${skipped}`
}

function outputValueText(values: readonly unknown[]): string {
  return values
    .filter(
      (value): value is { text: string } =>
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        (value as { type?: unknown }).type === 'text' &&
        typeof (value as { text?: unknown }).text === 'string',
    )
    .map((value) => value.text)
    .join('')
}

function stopReasonError(result: SubagentResult): string | undefined {
  switch (result.stopReason) {
    case 'completed':
      return undefined
    case 'aborted':
      return 'subagent run was cancelled'
    case 'error':
      return 'subagent run failed'
    case 'max-tokens':
      return 'subagent run hit its token limit before finishing'
    case 'refusal':
      return 'subagent declined the task'
    default:
      return `subagent run ended abnormally (${String(result.stopReason)})`
  }
}

function withDiagnosticAndPartialText(error: string, result: SubagentResult): string {
  const diagnostic = result.diagnostic === undefined ? '' : `\nDiagnostic: ${result.diagnostic}`
  const text = result.output
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  return `${error}${diagnostic}${text.length === 0 ? '' : `\nPartial output before the run ended:\n${text}`}`
}

interface ForegroundResult {
  kind: 'foreground'
  runId: string
  output: JsonValue[]
}

type DisposalOutcome = { ok: true } | { ok: false; error: unknown }

async function settleForegroundRun(
  activation: SubagentActivation,
  signal: AbortSignal,
): Promise<ForegroundResult> {
  let release: Promise<DisposalOutcome> | undefined

  const dispose = (): Promise<DisposalOutcome> =>
    (release ??= Promise.resolve()
      .then(() => activation.dispose())
      .then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      ))
  const cancel = (): void => {
    void dispose()
  }

  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel, { once: true })
  try {
    const [execution] = await Promise.allSettled([
      activation.result.then((result) => {
        const error = stopReasonError(result)
        if (error !== undefined) throw new Error(withDiagnosticAndPartialText(error, result))
        return {
          kind: 'foreground' as const,
          runId: activation.childId,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A28: ContentBlocks travel the session log as lossless JSON, but the tool's output schema types this value as the broader JsonValue[] and the SDK block interfaces carry no index signature; no public converter bridges the two.
          output: [...result.output] as unknown as JsonValue[],
        }
      }),
    ])

    const disposal = await dispose()
    if (execution.status === 'rejected') {
      if (!disposal.ok)
        throw new AggregateError(
          [execution.reason, disposal.error],
          `subagent run failed: ${String(execution.reason)}; dispose failed: ${String(disposal.error)}`,
        )
      throw execution.reason
    }
    if (!disposal.ok) throw disposal.error
    return execution.value
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

type ChildOutcome =
  | { background: true; childId: string; selection: RouteSelection }
  | { background: false; value: ForegroundResult; selection: RouteSelection }

function unusablePolicyError(state: ConfigState<CrewPolicy>): Error {
  const reason = state.error ?? 'it has not been read yet'
  return new Error(
    `crew: the delegation configuration ${state.file} is not usable (${reason}); fix that file and retry — no new delegation is allowed until it validates`,
  )
}

async function startChild(
  ctx: Context,
  config: Config,
  subagentProvider: SubagentProvider,
  store: ConfigStore<CrewPolicy>,
  log: { warn(message: string, ...args: unknown[]): void },
  spec: {
    route: string
    label: string
    promptText: string
    runInForeground: boolean
    cwd?: string
  },
  exec: ToolRunContext,
): Promise<ChildOutcome> {
  const parent = exec.agent
  if (!parent) throw new Error('crew tool requires a calling agent (exec.agent was undefined)')
  const before = store.state()
  if (before.value === undefined) throw unusablePolicyError(before)
  exec.signal.throwIfAborted()
  const selection = await selectRoute(ctx, before.value, spec.route, exec.signal)

  const agentOptions = selection.config
  if (ctx.subagents.getProvider(config.provider) !== subagentProvider)
    throw new Error(
      `subagent provider "${config.provider}" changed while resolving the child LLM route; retry the delegation`,
    )
  if (store.state().revision !== before.revision)
    throw new Error(
      'crew: the delegation route policy changed while preparing this delegation; retry it',
    )
  const maxDepth = ctx.subagents.resolveMaxDepth()
  const startRequest = {
    prompt: [{ type: 'text' as const, text: spec.promptText }],
    parent,
    agentOptions,
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
  }
  const notice = selectionNotice(spec.route, selection)
  if (notice !== undefined) log.warn('crew: %s', notice)

  const clearInheritedEffort = selection.config.reasoningEffort === undefined
  const childId = clearInheritedEffort ? SessionId(randomUUID()) : undefined
  const stopCreated = clearInheritedEffort
    ? ctx.on('agent/created', ({ agent }) => {
        if (agent.id !== childId) return
        agent.model.select({
          provider: selection.config.provider,
          model: selection.config.model,
        })
      })
    : undefined
  let activation: SubagentActivation
  try {
    activation = await ctx.subagents.startActivation({
      provider: config.provider,
      ...(childId === undefined ? {} : { childId }),
      label: spec.label,
      ...startRequest,
      signal: exec.signal,
      delivery: spec.runInForeground ? 'caller' : 'parent',
    })
  } finally {
    stopCreated?.()
  }
  if (!spec.runInForeground) {
    return { background: true, childId: activation.childId, selection }
  }
  return {
    background: false,
    value: await settleForegroundRun(activation, exec.signal),
    selection,
  }
}

function assertProviderConfiguration(subagentProvider: SubagentProvider) {
  if (!subagentProvider.capabilities.agentOptions)
    throw new Error(`crew: provider "${subagentProvider.name}" does not support child agentOptions`)
  if (subagentProvider.prepareContinuable === undefined)
    throw new Error(
      `crew: provider "${subagentProvider.name}" does not support continuable children`,
    )
}

const routeResultFields = {
  route: { type: 'string', required: true, description: 'The route the caller asked for.' },
  provider: { type: 'string', required: true, description: 'LLM provider that serves the child.' },
  model: { type: 'string', required: true, description: 'Exact model that serves the child.' },
  reasoningEffort: { type: 'string', description: 'Reasoning effort when the candidate pins one.' },
  notice: {
    type: 'string',
    description: 'Present when an earlier approved candidate was skipped.',
  },
} as const

const delegationOutputSchema = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, const: 'continuable' },
        subagentId: { type: 'string', required: true },
        ...routeResultFields,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, const: 'foreground' },
        runId: { type: 'string', required: true },
        output: { type: 'array', required: true, items: { type: 'json' } },
        ...routeResultFields,
      },
    },
  ],
} as const

const createAgentOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'created' },
    agentId: { type: 'string', required: true },
    ...routeResultFields,
  },
} as const

const CREATE_AGENT_DESCRIPTION =
  'Create a persistent named agent with a standing role and get its id. The agent confirms its role, then idles until you send it tasks with `send_message`; reuse it for repeated work of the same kind instead of re-stating context on every delegation. `route` is required and names one route from the delegation route table in your system prompt; the configuration decides the model. `list_agents` shows your live agents; `interrupt_agent` stops one.'

const SUBAGENT_DESCRIPTION =
  'Delegate a self-contained task to a subagent (a separate agent that works in its own context) and get its result. `route` is required and names one route from the delegation route table in your system prompt; pick the route whose description matches the task. The configuration decides the model and may run an explicitly approved fallback candidate. The subagent returns its result, not its intermediate steps. It runs in the background by default and returns a subagent id you can continue with `send_message`; you are notified when the run settles.'

const ROUTE_PARAMETER_DESCRIPTION =
  'Required. One route name from the delegation route table in your system prompt.'

const PROMPT_PARAMETER_DESCRIPTION =
  "The complete, self-contained task for the subagent. It does not share this conversation's context, so include everything it needs."

const CWD_PARAMETER_DESCRIPTION =
  'Working directory for the worker; it must already exist and is usually a `jj workspace add` checkout so the worker edits an isolated copy. Relative paths resolve against your current directory. Omitted inherits your own directory.'

function routeLine(id: string, desc: string): string {
  return `- ${id}: ${desc.replaceAll(/\s+/gu, ' ').trim()}`
}

export function renderRouteTable(state: ConfigState<CrewPolicy>): string {
  if (!state.loaded) return ''
  if (state.value === undefined) {
    return `Delegation is disabled: the crew configuration ${state.file} is not usable (${state.error ?? 'unknown error'}). The delegation tools will refuse every call; tell the user to fix that file.`
  }
  return [
    "Delegation routes from the user's crew configuration. `subagent` and `create_agent` require `route`: pick the route whose description matches the task. The model, and any approved fallback, is fixed by the configuration; you cannot choose or override it.",
    ...Object.entries(state.value.routes).map(([id, route]) => routeLine(id, route.desc)),
    'Start independent delegations together in one assistant message and continue useful work while they run.',
  ].join('\n')
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const log = ctx.logger(PACKAGE_NAME)
  const store = registerConfig(ctx, {
    filename: CONFIG_FILE_NAME,
    configFile: config.configFile,
    validate: parseCrewPolicy,
    watch: true,
    logger: log,
  })
  registerConfigStatusRoute(ctx, {
    prefix: STATUS_PREFIX,
    title: 'crew 委派路由',
    recovery: 'auto',
    store,
  })

  let lastValid: boolean | undefined
  store.subscribe((state) => {
    if (state.value === undefined) {
      log.error(
        'crew: %s is not usable: %s — new delegations are refused until it is fixed',
        state.file,
        state.error ?? 'unknown error',
      )
    } else if (lastValid === false) {
      log.info('crew: %s is valid again; delegations resumed', state.file)
    } else {
      log.info(
        `crew: loaded ${Object.keys(state.value.routes).length} delegation route(s) from ${state.file}`,
      )
    }
    lastValid = state.value !== undefined
  })
  await store.ready

  registerRosterListeners(ctx, log)

  let mounted: (() => void)[] | undefined
  const mount = (subagentProvider: SubagentProvider) => {
    assertProviderConfiguration(subagentProvider)
    const subagentTool = defineTool({
      name: 'subagent',
      description: SUBAGENT_DESCRIPTION,
      parameters: {
        route: {
          type: 'string',
          required: true,
          description: ROUTE_PARAMETER_DESCRIPTION,
        },
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        prompt: {
          type: 'string',
          required: true,
          description: PROMPT_PARAMETER_DESCRIPTION,
        },
        cwd: {
          type: 'string',
          description: CWD_PARAMETER_DESCRIPTION,
        },
        run_in_background: {
          type: 'boolean',
          description:
            'Defaults to true. Set false only when your next action depends on the result.',
        },
      },
      output: {
        schema: delegationOutputSchema,
        render: (_args, value) => [
          {
            type: 'text',
            text: [
              value.kind === 'continuable'
                ? `started subagent ${value.subagentId}`
                : outputValueText(value.output),
              ` on route "${value.route}" (${value.provider}/${value.model})`,
              value.notice === undefined ? '' : `\n[crew] ${value.notice}`,
            ].join(''),
          },
        ],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const outcome = await startChild(
          ctx,
          config,
          subagentProvider,
          store,
          log,
          {
            route: args.route,
            label: args.description,
            promptText: args.prompt,
            runInForeground: args.run_in_background === false,
            ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          },
          exec,
        )
        const selection = outcome.selection
        const notice = selectionNotice(args.route, selection)
        const meta = {
          route: args.route,
          provider: selection.config.provider,
          model: selection.config.model,
          ...(selection.config.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: selection.config.reasoningEffort }),
          ...(notice === undefined ? {} : { notice }),
        }
        if (outcome.background) {
          return { kind: 'continuable' as const, subagentId: outcome.childId, ...meta }
        }
        return { ...outcome.value, ...meta }
      },
    })

    const createAgentTool = defineTool({
      name: 'create_agent',
      description: CREATE_AGENT_DESCRIPTION,
      parameters: {
        route: {
          type: 'string',
          required: true,
          description: ROUTE_PARAMETER_DESCRIPTION,
        },
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) label for the agent, for display.',
        },
        role: {
          type: 'string',
          required: true,
          description:
            "The agent's standing responsibility — its charter for every later task. Keep it specific: scope, favored tools, expected output format.",
        },
        cwd: {
          type: 'string',
          description: CWD_PARAMETER_DESCRIPTION,
        },
      },
      output: {
        schema: createAgentOutputSchema,
        render: (_args, value) => [
          {
            type: 'text',
            text: [
              `created agent ${value.agentId} on route "${value.route}" (${value.provider}/${value.model})`,
              value.notice === undefined ? '' : `\n[crew] ${value.notice}`,
            ].join(''),
          },
        ],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const outcome = await startChild(
          ctx,
          config,
          subagentProvider,
          store,
          log,
          {
            route: args.route,
            label: args.description,
            promptText: `Take on this standing role:\n\n${args.role}\n\nReply with a one-line confirmation that you are ready, then wait for tasks delivered as messages.`,
            runInForeground: false,
            ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          },
          exec,
        )
        const agentId = outcome.background ? outcome.childId : outcome.value.runId
        const selection = outcome.selection
        const notice = selectionNotice(args.route, selection)
        return {
          kind: 'created' as const,
          agentId,
          route: args.route,
          provider: selection.config.provider,
          model: selection.config.model,
          ...(selection.config.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: selection.config.reasoningEffort }),
          ...(notice === undefined ? {} : { notice }),
        }
      },
    })

    mounted = [ctx.tools.register(subagentTool), ctx.tools.register(createAgentTool)]
  }
  const unmount = () => {
    if (mounted === undefined) return
    for (const dispose of mounted) dispose()
    mounted = undefined
  }

  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider && mounted === undefined) mount(subagentProvider)
  })
  ctx.on('subagent/provider-removed', (removed) => {
    if (removed !== config.provider || mounted === undefined) return
    unmount()
  })
  const present = ctx.subagents.getProvider(config.provider)
  if (present !== undefined) mount(present)
  else
    log.info(
      `subagent provider "${config.provider}" not registered yet; the crew tools will register when it appears`,
    )

  ctx.systemPrompt.section({
    name: 'tool:crew',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),

    interpolate: false,
    text: () => (mounted === undefined ? '' : renderRouteTable(store.state())),
  })
}
