/** @module reme/client/observer-api */

import type {
  ObserverAmount,
  ObserverAverage,
  ObserverProject,
  ObserverQuery,
  ObserverSnapshot,
  ObserverSummary,
  ObserverTrendDay,
} from '../observer/contract.js'

/** Why the Host channel did not return a snapshot. */
export type ObserverChannelFailureCode = 'aborted' | 'http' | 'malformed' | 'network' | 'refused'

/** Outcome of one browser-side snapshot request; transport failures are values, not throws. */
export type ObserverSnapshotResult =
  | { readonly ok: true; readonly snapshot: ObserverSnapshot }
  | {
      readonly ok: false
      readonly code: ObserverChannelFailureCode
      readonly message: string
    }

/** Options for one snapshot request. */
export interface ObserverRequestOptions {
  readonly signal?: AbortSignal
}

/** Snapshot reader injected into the Host tab; stories substitute a synthetic reader. */
export type FetchSnapshot = (
  project: string | null,
  options?: ObserverRequestOptions,
) => Promise<ObserverSnapshotResult>

const RPC_PATH = '/dsh-reme/observer/snapshot'

const RPC_METHOD = 'snapshot'

let rpcSeq = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProject(value: unknown): value is ObserverProject {
  return isRecord(value) && typeof value.key === 'string' && typeof value.label === 'string'
}

function isAmount(value: unknown): value is ObserverAmount {
  return (
    isRecord(value) &&
    typeof value.currency === 'string' &&
    typeof value.total === 'number' &&
    typeof value.input === 'number' &&
    typeof value.output === 'number' &&
    typeof value.cacheRead === 'number' &&
    typeof value.cacheWrite === 'number'
  )
}

function isAmounts(value: unknown): value is readonly ObserverAmount[] {
  if (!Array.isArray(value)) return false
  for (const entry of value) {
    if (!isAmount(entry)) return false
  }
  return true
}

function isStatusPart(value: unknown): value is ObserverSnapshot['status'] {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false
  if (!value.ok) return typeof value.code === 'string'
  const status = value.value
  if (!isRecord(status)) return false
  if (typeof status.configured !== 'boolean' || typeof status.enabled !== 'boolean') return false
  if (
    status.model !== null &&
    (!isRecord(status.model) ||
      typeof status.model.provider !== 'string' ||
      typeof status.model.model !== 'string')
  ) {
    return false
  }
  return status.startedAt === null || typeof status.startedAt === 'string'
}

function isSummaryPart(value: unknown): value is ObserverSummary {
  if (!isRecord(value) || !isRecord(value.tokens)) return false
  if (typeof value.complete !== 'boolean' || !Array.isArray(value.unpricedModels)) return false
  return value.amounts === null || isAmounts(value.amounts)
}

function isAveragePart(value: unknown): value is ObserverAverage {
  return (
    isRecord(value) &&
    isAmounts(value.amounts) &&
    typeof value.days === 'number' &&
    typeof value.unknownDays === 'number'
  )
}

function isTrendDay(value: unknown): value is ObserverTrendDay {
  return (
    isRecord(value) &&
    typeof value.day === 'string' &&
    typeof value.today === 'boolean' &&
    typeof value.known === 'boolean' &&
    (value.amounts === null || isAmounts(value.amounts))
  )
}

function isTrend(value: unknown): value is readonly ObserverTrendDay[] {
  if (!Array.isArray(value)) return false
  for (const entry of value) {
    if (!isTrendDay(entry)) return false
  }
  return true
}

function isUsagePart(value: unknown): value is ObserverSnapshot['usage'] {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false
  if (!value.ok) return typeof value.code === 'string'
  const usage = value.value
  if (!isRecord(usage) || !isRecord(usage.today)) return false
  if (!isSummaryPart(usage.today.total) || !isSummaryPart(usage.today.history)) return false
  if (!isSummaryPart(usage.month)) return false
  if (usage.average !== null && !isAveragePart(usage.average)) return false
  return isTrend(usage.trend)
}

function readSnapshot(value: unknown): ObserverSnapshot | undefined {
  if (!isRecord(value) || typeof value.asOf !== 'string' || typeof value.timeZone !== 'string') {
    return undefined
  }
  if (!Array.isArray(value.projects)) return undefined
  const projects: ObserverProject[] = []
  for (const entry of value.projects) {
    if (!isProject(entry)) return undefined
    projects.push({ key: entry.key, label: entry.label })
  }
  const { status, usage } = value
  if (!isStatusPart(status) || !isUsagePart(usage)) return undefined
  return { asOf: value.asOf, timeZone: value.timeZone, projects, status, usage }
}

function malformed(message: string): ObserverSnapshotResult {
  return { ok: false, code: 'malformed', message }
}

function readEnvelope(body: unknown, rpcId: string): ObserverSnapshotResult {
  if (!isRecord(body)) return malformed('invalid response body')
  if (body.rpcId !== undefined && body.rpcId !== rpcId) return malformed('mismatched response id')
  const result = 'result' in body ? body.result : body
  if (!isRecord(result) || typeof result.ok !== 'boolean') return malformed('missing result')
  if (result.ok) {
    const snapshot = readSnapshot(result.value)
    return snapshot === undefined ? malformed('invalid snapshot') : { ok: true, snapshot }
  }
  const error = isRecord(result.error) ? result.error : undefined
  const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN'
  const message = typeof error?.message === 'string' ? error.message : 'request rejected'
  return { ok: false, code: 'refused', message: `${code}: ${message}` }
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/**
 * Read one snapshot from the Host channel; channel failures are returned, never thrown.
 * @param project - ledger project key, or null for every project.
 * @param options - abort signal for a superseded or unmounted page.
 * @returns the snapshot, or the channel failure.
 */
export async function fetchSnapshot(
  project: string | null,
  options: ObserverRequestOptions = {},
): Promise<ObserverSnapshotResult> {
  rpcSeq += 1
  const rpcId = `reme-observer-${String(rpcSeq)}`
  const query: ObserverQuery = {
    project,
    asOf: new Date().toISOString(),
    timeZone: browserTimeZone(),
  }
  let response: Response
  try {
    response = await fetch(RPC_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: RPC_METHOD,
        payload: query,
      }),
      signal: options.signal,
    })
  } catch (error) {
    return {
      ok: false,
      code: options.signal?.aborted === true ? 'aborted' : 'network',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  if (!response.ok) {
    return { ok: false, code: 'http', message: `HTTP ${String(response.status)}` }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return malformed('invalid JSON response')
  }
  return readEnvelope(body, rpcId)
}
