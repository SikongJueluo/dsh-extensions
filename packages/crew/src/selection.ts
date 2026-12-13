/** @module dsh-crew/selection */
import { ReasoningEffortId, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { CrewPolicy, RouteTarget } from './protocol.js'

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

/** The winning candidate, its index in `route.candidates`, its resolved config, and the skipped candidates. */
export interface RouteSelection {
  target: RouteTarget

  config: LlmCallConfig
  skipped: readonly SkippedCandidate[]

  index: number
}

/** `from` starts the scan (default 0); `accept` rejects candidates before the availability judgments. */
export interface RouteSelectOptions {
  from?: number
  accept?: (target: RouteTarget) => boolean
}

/** Picks the first acceptable, available candidate and reports every candidate it skipped. */
export async function selectRoute(
  ctx: RouteSelectionContext,
  policy: CrewPolicy,
  routeId: string,
  signal: AbortSignal,
  options: RouteSelectOptions = {},
): Promise<RouteSelection> {
  const route = Object.hasOwn(policy.routes, routeId) ? policy.routes[routeId] : undefined
  if (route === undefined) {
    const available = Object.keys(policy.routes).join(', ')
    throw new Error(
      `crew: unknown delegation route "${routeId}"${available === '' ? '' : `; available routes: ${available}`}`,
    )
  }
  const from = options.from ?? 0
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
  for (const [index, target] of route.candidates.entries()) {
    if (index < from) continue
    if (options.accept !== undefined && !options.accept(target)) {
      skipped.push({ target, reason: 'does not match the original candidate' })
      continue
    }
    if (target.provider.startsWith('acp-') && target.preset === undefined) {
      skipped.push({ target, reason: 'acp preset missing' })
      continue
    }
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
    return { target, config, skipped, index }
  }
  const detail = skipped.map((skip) => `${routeName(skip.target)} (${skip.reason})`).join(', ')
  throw new Error(
    `crew: no approved candidate for route "${routeId}" can serve this delegation: ${detail}`,
  )
}
