/**
 * Bailian Token Plan quota source: the Model Studio console gateway, authorized by the `bl` CLI's console login.
 * @module dsh-plan-usage/sources/bailian
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { QuotaSnapshot } from '../types.js'
import { isRecord } from './contracts.js'
import type { FetchLike, QuotaSource, SourceLogger } from './contracts.js'

const USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
const USAGE_API_ENCODED = 'zeldaHttp.apikeyMgr.%2Ftokenplan%2Fpersonal%2Fapi%2Fv2%2Fusage'
const PRODUCT = 'sfm_bailian'
const CONFIG_DIR_ENV = 'BAILIAN_CONFIG_DIR'
const DEFAULT_REGION = 'cn-beijing'
const DEFAULT_SITE = 'domestic'
const DEFAULT_ROUTES = [
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-token-plan-individual',
] as const
const ATTEMPTS = 3
const RETRY_DELAY_MS = 400
const TOKEN_SKEW_MS = 30_000
const MIN_RESET_MS = 1_577_836_800_000
const MAX_RESET_MS = 4_102_444_800_000

/** Console cell the login belongs to; unknown wire values fall back to the mainland domestic row. */
export interface BailianGateway {
  host: string
  action: string
  region: string
}

/** The console session `bl` keeps on disk, with the token it stamps onto gateway calls when cached. */
export interface BailianSession {
  gateway: BailianGateway
  token?: string
}

/** Parsed rolling-window percentages, already converted to consumed percent. */
export interface BailianWindows {
  fiveHour?: { percent: number; resetAt?: number; windowMinutes?: number }
  weekly?: { percent: number; resetAt?: number; windowMinutes?: number }
  monthly?: { percent: number; resetAt?: number }
}

/** In-band failure: stable short message plus the re-login flag. */
export interface BailianError {
  error: string
  authRejected?: boolean
}

export interface BailianTokenPlanSourceOptions {
  fetchImpl?: FetchLike
  logger?: SourceLogger
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  configPath?: string
  routes?: readonly string[]
  attempts?: number
  retryDelayMs?: number
  sleep?: (ms: number) => Promise<void>
}

/** Row-level overrides for the console gateway source. */
export interface BailianMonitorSettings {
  configPath?: string
  routes?: readonly string[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

/** The host/action pair for one region x site cell of the console gateway. */
export function gatewayFor(region: string, site: string): BailianGateway {
  const cn = region.trim().toLowerCase() !== 'ap-southeast-1'
  const international = site.trim().toLowerCase() === 'international'
  if (cn) {
    return {
      host: international ? 'bailian-cs.console.alibabacloud.com' : 'bailian-cs.console.aliyun.com',
      action: 'BroadScopeAspnGateway',
      region: 'cn-beijing',
    }
  }
  return {
    host: international
      ? 'bailian-singapore-cs.alibabacloud.com'
      : 'modelstudio-cs.console.aliyun.com',
    action: 'IntlBroadScopeAspnGateway',
    region: 'ap-southeast-1',
  }
}

/** The login file the CLI writes: `$BAILIAN_CONFIG_DIR` first, then `~/.bailian`. */
export function consoleConfigPath(env: NodeJS.ProcessEnv, override?: string): string {
  if (override !== undefined && override.trim() !== '') return override
  const dir = env[CONFIG_DIR_ENV]?.trim()
  if (dir !== undefined && dir !== '') {
    const expanded = dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir
    return join(expanded, 'config.json')
  }
  return join(homedir(), '.bailian', 'config.json')
}

/** A non-empty trimmed string field, or `undefined`. */
function stringOf(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** The host of an absolute http(s) origin, or `undefined` for anything else. */
function originHost(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    return url.host
  } catch {
    return undefined
  }
}

/** The key the CLI stamps its cached console token under (`Ni` in bailian-cli-core). */
function consoleTokenKey(
  region: string,
  site: string,
  switchAgent: string | undefined,
  gateway: string | undefined,
): string {
  return JSON.stringify([region, site, switchAgent ?? null, gateway ?? null])
}

/** One cached console token, dropped once `expiresAt` is near or past. */
function consoleTokenOf(value: unknown, now: number): string | undefined {
  const entry = asRecord(value)
  if (entry === null) return undefined
  const token = stringOf(entry, 'token')
  if (token === undefined) return undefined
  const expiresAt = entry.expiresAt
  if (
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    expiresAt <= now + TOKEN_SKEW_MS
  ) {
    return undefined
  }
  return token
}

/** One parsed `[region, site, switchAgent, gateway]` cache key, when it has the expected shape. */
function cellTupleOf(
  value: unknown,
): { region: string; site: string; agent: string | null } | undefined {
  if (!Array.isArray(value)) return undefined
  const tuple: unknown[] = value
  const region: unknown = tuple[0]
  const site: unknown = tuple[1]
  const agent: unknown = tuple[2]
  if (typeof region !== 'string' || typeof site !== 'string') return undefined
  return { region, site, agent: typeof agent === 'string' ? agent : null }
}

/** The console token for one target: exact key, then a logged-in cell with the same region and site. */
function consoleTokenFor(
  tokens: Record<string, unknown> | null,
  region: string,
  site: string,
  switchAgent: string | undefined,
  gateway: string | undefined,
  now: number,
): string | undefined {
  if (tokens === null) return undefined
  const exact = consoleTokenOf(tokens[consoleTokenKey(region, site, switchAgent, gateway)], now)
  if (exact !== undefined) return exact
  const cells: string[] = []
  let unparsed: string | undefined
  for (const [key, value] of Object.entries(tokens)) {
    const token = consoleTokenOf(value, now)
    if (token === undefined) continue
    let keyed: unknown
    try {
      keyed = JSON.parse(key)
    } catch {
      unparsed ??= token
      continue
    }
    const cell = cellTupleOf(keyed)
    if (cell === undefined) {
      unparsed ??= token
      continue
    }
    if (cell.region !== region || cell.site !== site) continue
    if (cell.agent !== null && cell.agent !== (switchAgent ?? null)) continue
    cells.push(token)
  }
  return cells[0] ?? unparsed
}

/**
 * Read the CLI's console session. `bl` keeps the OAuth tokens and the minted console token in a
 * separate file under `oauth/<session_ref>.json`; the config only points at it. The gateway rejects
 * the OAuth access token itself, so the token is present only while the CLI has cached one.
 */
export function readConsoleSession(path: string, now = Date.now()): BailianSession | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  const file = asRecord(parsed)
  if (file === null) return undefined
  const oauth = asRecord(file.aliyun_oauth)
  const sessionRef = stringOf(oauth, 'session_ref')
  if (sessionRef === undefined || !/^[A-Za-z0-9._-]+$/u.test(sessionRef)) return undefined
  let sessionRaw: string
  try {
    sessionRaw = readFileSync(join(dirname(path), 'oauth', `${sessionRef}.json`), 'utf8')
  } catch {
    return undefined
  }
  let sessionDoc: unknown
  try {
    sessionDoc = JSON.parse(sessionRaw)
  } catch {
    return undefined
  }
  const session = asRecord(asRecord(sessionDoc)?.session)
  const region =
    stringOf(oauth, 'console_region') ?? stringOf(file, 'console_region') ?? DEFAULT_REGION
  const site = stringOf(oauth, 'console_site') ?? stringOf(file, 'console_site') ?? DEFAULT_SITE
  const switchAgent = stringOf(file, 'console_switch_agent')
  const gatewayValue = stringOf(oauth, 'console_gateway')
  const token = consoleTokenFor(
    asRecord(session?.consoleTokens),
    region,
    site,
    switchAgent,
    gatewayValue,
    now,
  )
  const gateway = gatewayFor(region, site)
  const host = originHost(gatewayValue)
  return {
    gateway: host === undefined ? gateway : { ...gateway, host },
    ...(token === undefined ? {} : { token }),
  }
}

/** The form body: the region plus the fixed ONE_CONSOLE parameter blob, both percent-encoded. */
export function usageRequestBody(gateway: BailianGateway): string {
  const params = JSON.stringify({
    Api: USAGE_API,
    V: '1.0',
    Data: {
      cornerstoneParam: {
        protocol: 'V2',
        console: 'ONE_CONSOLE',
        productCode: 'p_efm',
        switchUserType: 3,
        consoleSite: 'BAILIAN_ALIYUN',
      },
    },
  })
  return `region=${encodeURIComponent(gateway.region)}&params=${encodeURIComponent(params)}`
}

/** The gateway dispatcher URL for one cell; every slash in `api` stays encoded. */
export function usageUrl(gateway: BailianGateway): string {
  return `https://${gateway.host}/cli/api.json?action=${gateway.action}&product=${PRODUCT}&api=${USAGE_API_ENCODED}`
}

/** True when the code or message names an expired console session rather than an upstream fault. */
function isLoginFailure(code: string | undefined): boolean {
  if (code === undefined) return false
  const lower = code.toLowerCase()
  return lower.includes('notlogin') || lower.includes('tokenerror') || lower.includes('needlogin')
}

/** Read the failure frame, if any, without trusting the outer success envelope. */
function failureOf(record: Record<string, unknown>): BailianError | undefined {
  if (record.success !== false) return undefined
  const code = typeof record.errorCode === 'string' ? record.errorCode : undefined
  if (isLoginFailure(code)) return { error: 'bailian: console session expired', authRejected: true }
  return { error: `bailian: gateway error (${code ?? 'unknown'})` }
}

/** The CLI's tolerant unwrap: live responses nest the fields under `data.DataV2.data.data`. */
function unwrapPayload(root: Record<string, unknown>): Record<string, unknown> {
  const nested = (value: unknown, ...keys: string[]): Record<string, unknown> | undefined => {
    let cursor: unknown = value
    for (const key of keys) {
      cursor = asRecord(cursor)?.[key]
    }
    return asRecord(cursor) ?? undefined
  }
  const data = asRecord(root.data) ?? undefined
  const candidates = [
    nested(data, 'DataV2', 'data', 'data'),
    nested(data, 'DataV2', 'data'),
    nested(data, 'DataV2'),
    nested(data, 'data'),
    data,
    nested(root, 'DataV2', 'data', 'data'),
    nested(root, 'DataV2', 'data'),
    nested(root, 'DataV2'),
    root,
  ]
  for (const candidate of candidates) {
    if (candidate !== undefined) return candidate
  }
  return root
}

/** A percentage field: absent means "no such window"; present must be a 0-1 ratio. */
function percentOf(payload: Record<string, unknown>, field: string): number | undefined {
  const value = payload[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${field} is not a ratio in [0,1]`)
  }
  return Math.round(value * 100)
}

/** A reset field: absent or nonsensical instants are dropped rather than rejected. */
function resetAtOf(payload: Record<string, unknown>, field: string): number | undefined {
  const value = payload[field]
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < MIN_RESET_MS || value > MAX_RESET_MS) return undefined
  return Math.round(value)
}

/** One window's percent and reset, or `undefined` when the payload omits that window. */
function windowOf(
  payload: Record<string, unknown>,
  percentField: string,
  resetField: string,
  windowMinutes?: number,
): { percent: number; resetAt?: number; windowMinutes?: number } | undefined {
  const percent = percentOf(payload, percentField)
  if (percent === undefined) return undefined
  const window: { percent: number; resetAt?: number; windowMinutes?: number } = { percent }
  const resetAt = resetAtOf(payload, resetField)
  if (resetAt !== undefined) window.resetAt = resetAt
  if (windowMinutes !== undefined) window.windowMinutes = windowMinutes
  return window
}

/** Parse a console-gateway usage body into the windows it actually reports. */
export function parseBailianUsage(body: unknown): BailianWindows | BailianError {
  const root = asRecord(body)
  if (root === null) return { error: 'bailian: response was not an object' }
  const outerFailure = failureOf(root)
  if (outerFailure !== undefined) return outerFailure
  const payload = unwrapPayload(root)
  const innerFailure = failureOf(payload)
  if (innerFailure !== undefined) return innerFailure
  try {
    const windows: BailianWindows = {}
    const fiveHour = windowOf(payload, 'per5HourPercentage', 'per5HourResetTime', 300)
    if (fiveHour !== undefined) windows.fiveHour = fiveHour
    const weekly = windowOf(payload, 'per1WeekPercentage', 'per1WeekResetTime', 10_080)
    if (weekly !== undefined) windows.weekly = weekly
    const monthly = windowOf(payload, 'per1MonthPercentage', 'per1MonthResetTime')
    if (monthly !== undefined) windows.monthly = monthly
    return windows
  } catch (error) {
    return { error: `bailian: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Whether a parsed payload carried any window at all. */
export function hasWindows(windows: BailianWindows): boolean {
  return (
    windows.fiveHour !== undefined || windows.weekly !== undefined || windows.monthly !== undefined
  )
}

/** Token Plan quota over the console gateway, reading only the CLI's own login file. */
export class BailianTokenPlanSource implements QuotaSource {
  readonly id = 'bailian-token-plan'
  readonly routes: readonly string[]
  private readonly fetchImpl: FetchLike
  private readonly logger?: SourceLogger
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv
  private readonly configPath?: string
  private readonly attempts: number
  private readonly retryDelayMs: number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(options: BailianTokenPlanSourceOptions = {}) {
    this.routes = options.routes ?? DEFAULT_ROUTES
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.logger = options.logger
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.env = options.env ?? process.env
    this.configPath = options.configPath
    this.attempts = options.attempts ?? ATTEMPTS
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS
    this.sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms)
        }))
  }

  /** The CLI's login file for this configuration. */
  path(): string {
    return consoleConfigPath(this.env, this.configPath)
  }

  /** Whether the route is served and a console session is readable right now. */
  ready(route: string): boolean {
    return this.routes.includes(route) && readConsoleSession(this.path()) !== undefined
  }

  async get(route: string): Promise<QuotaSnapshot | undefined> {
    if (!this.routes.includes(route)) return undefined
    const session = readConsoleSession(this.path())
    if (session === undefined) {
      this.logger?.warn(
        'plan-usage: no Bailian console login for "%s" (run `bl auth login --console`)',
        route,
      )
      return undefined
    }
    const { token } = session
    if (token === undefined) {
      this.logger?.warn(
        'plan-usage: Bailian console token missing or expired for "%s" (run `bl usage token-plan` to refresh it)',
        route,
      )
      return undefined
    }
    for (let attempt = 0; attempt < this.attempts; attempt += 1) {
      if (attempt > 0) await this.sleep(this.retryDelayMs)
      const parsed = await this.fetchAndParse({ ...session, token })
      if ('error' in parsed) {
        this.logger?.warn('plan-usage: bailian payload for "%s" unusable — %s', route, parsed.error)
        return undefined
      }
      if (hasWindows(parsed)) {
        return {
          provider: route,
          fetchedAt: Date.now(),
          source: 'bailian-token-plan',
          ...parsed,
        }
      }
    }
    this.logger?.warn(
      'plan-usage: bailian gateway returned no quota windows for "%s" after %d attempts',
      route,
      this.attempts,
    )
    return undefined
  }

  private async fetchAndParse(
    session: BailianSession & { token: string },
  ): Promise<BailianWindows | BailianError> {
    const url = usageUrl(session.gateway)
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: usageRequestBody(session.gateway),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      return {
        error: `bailian: fetch failed (${error instanceof Error ? error.message : String(error)})`,
      }
    }
    if (response.status === 401 || response.status === 403) {
      return { error: 'bailian: HTTP 401/403 — console session expired', authRejected: true }
    }
    if (!response.ok) return { error: `bailian: HTTP ${response.status}` }
    try {
      return parseBailianUsage(await response.json())
    } catch (error) {
      return {
        error: `bailian: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      }
    }
  }
}
