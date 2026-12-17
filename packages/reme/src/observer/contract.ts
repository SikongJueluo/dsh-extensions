/**
 * Wire shapes for the read-only memory-system page.
 * The Host computes these from the configured ReMe service; the browser half only reads them.
 * @module reme/observer/contract
 */

/** Why one Observer read failed, so the page can name the cause instead of one generic error. */
export type ObserverFailureCode = 'missing-endpoint' | 'unreachable' | 'refused' | 'malformed'

/** One failed read; only the code crosses the wire, so service text never reaches the browser. */
export interface ObserverFailure {
  readonly code: ObserverFailureCode
}

/** Availability and backlog from `POST /observer_status`; this is not a health heartbeat. */
export interface ObserverStatus {
  readonly configured: boolean
  readonly enabled: boolean
  readonly model: { readonly provider: string; readonly model: string } | null
  readonly startedAt: string | null
  readonly pendingEvents: number
  readonly unownedEvents: number
  readonly processedEvents: number
  readonly episodes: number
  readonly blockedBatches: number
}

/** Estimated cost for one currency; never converted or added across currencies. */
export interface ObserverAmount {
  readonly currency: string
  readonly total: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** Token and call counts; the cache figures are reported separately, never added into input. */
export interface ObserverTokens {
  readonly input: number
  readonly output: number
  readonly cacheInput: number
  readonly cacheCreationInput: number
  readonly callsWithUsage: number
  readonly callsWithoutUsage: number
}

/** One ledger selection the service aggregated, with completeness decided by this Host. */
export interface ObserverSummary {
  readonly calls: number
  readonly successes: number
  readonly failures: number
  readonly retries: number
  readonly tokens: ObserverTokens
  readonly amounts: readonly ObserverAmount[] | null
  readonly complete: boolean
  readonly unpricedModels: readonly string[]
}

/** One automatic-organization day; an unknown day is excluded from the average, not zero. */
export interface ObserverTrendDay {
  readonly day: string
  readonly today: boolean
  readonly known: boolean
  readonly amounts: readonly ObserverAmount[] | null
}

/** The average and the day counts behind it, so the page can state its own coverage. */
export interface ObserverAverage {
  readonly amounts: readonly ObserverAmount[]
  readonly days: number
  readonly unknownDays: number
}

/** Every figure the page shows for one selected project. */
export interface ObserverUsage {
  readonly today: {
    readonly total: ObserverSummary
    readonly history: ObserverSummary
  }
  readonly month: ObserverSummary
  readonly average: ObserverAverage | null
  readonly trend: readonly ObserverTrendDay[]
}

/** One project the ledger can hold calls for, resolved through the Host workspace registry. */
export interface ObserverProject {
  readonly key: string
  readonly label: string
}

/** One complete read of the page; the two reads fail independently. */
export interface ObserverSnapshot {
  readonly asOf: string
  readonly timeZone: string
  readonly projects: readonly ObserverProject[]
  readonly status:
    | { readonly ok: true; readonly value: ObserverStatus }
    | ({ readonly ok: false } & ObserverFailure)
  readonly usage:
    | { readonly ok: true; readonly value: ObserverUsage }
    | ({ readonly ok: false } & ObserverFailure)
}

/** What the browser asks for; a null project means every project. */
export interface ObserverQuery {
  readonly project: string | null
  readonly asOf: string
  readonly timeZone: string
}
