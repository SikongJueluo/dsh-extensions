/**
 * Kimi Coding Plan quota source: `GET https://api.kimi.com/coding/v1/usages`.
 * @module dsh-plan-usage/sources/kimi
 */
import type { QuotaSnapshot } from '../types.js'
import { isRecord } from './contracts.js'
import type { FetchLike, QuotaSource, SourceLogger } from './contracts.js'

const KIMI_USAGE_URL = 'https://api.kimi.com/coding/v1/usages'
const ENV_KEY = 'KIMI_API_KEY'
const ROUTE = 'kimi-coding'
const FIVE_HOUR_MINUTES = 300
const WEEK_MINUTES = 10_080
const MIN_RESET_MS = 1_577_836_800_000
const MAX_RESET_MS = 4_102_444_800_000

export interface KimiCodingSourceOptions {
  fetchImpl?: FetchLike
  logger?: SourceLogger
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  getKey?: (provider: string) => string | undefined
}

/** Parsed Kimi windows; this plan reports a 5h window plus a 7d window. */
export interface KimiWindows {
  fiveHour?: { percent: number; resetAt?: number; windowMinutes?: number }
  weekly?: { percent: number; resetAt?: number; windowMinutes?: number }
  monthly?: { percent: number; resetAt?: number }
}

/** In-band failure: stable short message, never upstream free text. */
export interface KimiError {
  error: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

/** Epoch-ms reset from an ISO-8601 string; unparseable or absurd instants are dropped. */
function resetAtMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || ms <= MIN_RESET_MS || ms > MAX_RESET_MS) return undefined
  return ms
}

/** A number or numeric string; anything else is `undefined`. */
function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Consumed percentage clamped to [0, 100]. */
function percentOf(limit: number, used: number): number {
  return Math.round(Math.min(100, Math.max(0, (used / limit) * 100)))
}

/** One `usages.<key>` row: a 0-1 consumed ratio plus an ISO reset. */
function ratioWindow(
  raw: unknown,
  windowMinutes?: number,
): { percent: number; resetAt?: number; windowMinutes?: number } | undefined {
  const row = asRecord(raw)
  if (row === null) return undefined
  const ratio = row.used_ratio
  if (ratio === undefined || ratio === null) return undefined
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new RangeError('used_ratio is not a ratio in [0,1]')
  }
  const window: { percent: number; resetAt?: number; windowMinutes?: number } = {
    percent: Math.round(ratio * 100),
  }
  const resetAt = resetAtMs(row.reset_time)
  if (resetAt !== undefined) window.resetAt = resetAt
  if (windowMinutes !== undefined) window.windowMinutes = windowMinutes
  return window
}

/** The `usages.limit_5h` / `limit_7d` / `limit_month*` ratio map, when present. */
function ratioWindows(usages: Record<string, unknown> | null): KimiWindows {
  const windows: KimiWindows = {}
  if (usages === null) return windows
  const fiveHour = ratioWindow(usages.limit_5h, FIVE_HOUR_MINUTES)
  if (fiveHour !== undefined) windows.fiveHour = fiveHour
  const weekly = ratioWindow(usages.limit_7d ?? usages.limit_week, WEEK_MINUTES)
  if (weekly !== undefined) windows.weekly = weekly
  const monthly = ratioWindow(usages.limit_month_total ?? usages.limit_month)
  if (monthly !== undefined) windows.monthly = monthly
  return windows
}

/** Window length in minutes from a `limits[].window` descriptor. */
function windowMinutesOf(raw: unknown): number | undefined {
  const window = asRecord(raw)
  if (window === null) return undefined
  const duration = numeric(window.duration)
  if (duration === undefined || duration <= 0) return undefined
  const unit = window.timeUnit
  if (unit === 'TIME_UNIT_MINUTE') return duration
  if (unit === 'TIME_UNIT_HOUR') return duration * 60
  if (unit === 'TIME_UNIT_DAY') return duration * 1440
  return undefined
}

/** The older `usage` + `limits[]` counter shape, used only when the ratio map is absent. */
function counterWindows(usage: unknown, limits: unknown): KimiWindows {
  const windows: KimiWindows = {}
  for (const entry of Array.isArray(limits) ? limits : []) {
    const row = asRecord(entry)
    if (row === null) continue
    const detail = asRecord(row.detail)
    const minutes = windowMinutesOf(row.window)
    if (detail === null || minutes === undefined) continue
    const limit = numeric(detail.limit)
    const remaining = numeric(detail.remaining)
    if (limit === undefined || remaining === undefined || limit <= 0) continue
    const resetAt = resetAtMs(detail.resetTime)
    const window = {
      percent: percentOf(limit, limit - remaining),
      ...(resetAt === undefined ? {} : { resetAt }),
      windowMinutes: minutes,
    }
    if (minutes === FIVE_HOUR_MINUTES) windows.fiveHour ??= window
    else if (minutes === WEEK_MINUTES) windows.weekly ??= window
  }
  if (windows.weekly === undefined) {
    const top = asRecord(usage)
    const limit = numeric(top?.limit)
    const used = numeric(top?.used)
    if (limit !== undefined && used !== undefined && limit > 0) {
      const resetAt = resetAtMs(top?.resetTime)
      windows.weekly = {
        percent: percentOf(limit, used),
        ...(resetAt === undefined ? {} : { resetAt }),
        windowMinutes: WEEK_MINUTES,
      }
    }
  }
  return windows
}

/** Whether a parsed payload carried any window at all. */
function hasWindows(windows: KimiWindows): boolean {
  return (
    windows.fiveHour !== undefined || windows.weekly !== undefined || windows.monthly !== undefined
  )
}

/** Parse a `GET coding/v1/usages` body into window facts. Pure; the ratio map wins, and the counter shape is a fallback for older payloads. */
export function parseKimiUsage(body: unknown): KimiWindows | KimiError {
  const root = asRecord(body)
  if (root === null) return { error: 'kimi: response was not an object' }
  try {
    const fromRatios = ratioWindows(asRecord(root.usages))
    if (hasWindows(fromRatios)) return fromRatios
    return counterWindows(root.usage, root.limits)
  } catch (error) {
    return { error: `kimi: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** The Kimi Code usage source for the `kimi-coding` route, keyed by `providerKeys` or `KIMI_API_KEY`: one authenticated GET per fetch, `undefined` on any failure (never throws). */
export class KimiCodingSource implements QuotaSource {
  readonly id = 'kimi-coding'
  readonly routes = [ROUTE] as const

  private readonly fetchImpl: FetchLike
  private readonly logger: SourceLogger | undefined
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly getKey: ((provider: string) => string | undefined) | undefined

  constructor(options: KimiCodingSourceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.logger = options.logger
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.env = options.env ?? process.env
    this.getKey = options.getKey
  }

  /** The route's API key, when the route is known and the key is non-empty. */
  private apiKeyOf(route: string): string | undefined {
    if (route !== ROUTE) return undefined
    const external = this.getKey?.(route)?.trim()
    if (external !== undefined && external !== '') return external
    const apiKey = this.env[ENV_KEY]?.trim()
    return apiKey === undefined || apiKey === '' ? undefined : apiKey
  }

  /** Whether the route is known and its API key is set. */
  ready(route: string): boolean {
    return this.apiKeyOf(route) !== undefined
  }

  async get(route: string): Promise<QuotaSnapshot | undefined> {
    const apiKey = this.apiKeyOf(route)
    if (apiKey === undefined) {
      this.logger?.warn('plan-usage: no Kimi Code API key for "%s" (tried env: %s)', route, ENV_KEY)
      return undefined
    }
    let response: Response
    try {
      response = await this.fetchImpl(KIMI_USAGE_URL, {
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      this.logger?.warn('plan-usage: kimi usage fetch failed: %o', error)
      return undefined
    }
    if (response.status === 401 || response.status === 403) {
      this.logger?.warn(
        'plan-usage: kimi usage fetch returned HTTP %s — the key may not be a Kimi Code subscription key',
        response.status,
      )
      return undefined
    }
    if (!response.ok) {
      this.logger?.warn('plan-usage: kimi usage fetch returned HTTP %s', response.status)
      return undefined
    }
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      this.logger?.warn('plan-usage: kimi usage fetch returned invalid JSON: %o', error)
      return undefined
    }
    const parsed = parseKimiUsage(body)
    if ('error' in parsed) {
      this.logger?.warn(
        'plan-usage: kimi usage payload for "%s" unusable — %s',
        route,
        parsed.error,
      )
      return undefined
    }
    if (!hasWindows(parsed)) {
      this.logger?.warn('plan-usage: kimi usage payload for "%s" carried no usable windows', route)
      return undefined
    }
    return { provider: route, fetchedAt: Date.now(), source: 'kimi-coding:usages', ...parsed }
  }
}
