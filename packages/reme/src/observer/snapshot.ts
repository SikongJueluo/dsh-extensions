/** @module reme/observer/snapshot */

import type { ReMeReadFailure, ReMeReadOutcome } from '../reme/client.js'
import type {
  ObserverAverage,
  ObserverFailure,
  ObserverProject,
  ObserverQuery,
  ObserverSnapshot,
  ObserverStatus,
  ObserverSummary,
  ObserverTrendDay,
  ObserverUsage,
} from './contract.js'
import { addDays, dayBounds, dayStart, instantText, localDate, monthStart } from './time.js'
import { averageAmounts, combineAmounts, mergeSummaries, readStatus, readUsage } from './usage.js'

/** One `POST /observer_usage` filter; `task` selects automatic organization or history backfill. */
export interface ObserverUsageRequest {
  readonly project: string | null
  readonly task?: 'incremental' | 'history'
  readonly since: string
  readonly until: string
}

/** The two service jobs one snapshot reads, each returning the untrusted `answer`. */
export interface ObserverSource {
  readStatus(): Promise<ReMeReadOutcome<unknown>>
  readUsage(request: ObserverUsageRequest): Promise<ReMeReadOutcome<unknown>>
}

/** Everything one snapshot is computed from. */
export interface SnapshotInput {
  readonly source: ObserverSource
  readonly projects: readonly ObserverProject[]
  readonly query: ObserverQuery
}

export const AVERAGE_WINDOW_DAYS = 7

/**
 * Classify one failed read from its transport facts; service text stays on the Host side.
 * @param failure - status and the refused/malformed flags of the read.
 * @returns the failure code the page maps to its own copy.
 */
export function failureOf(failure: ReMeReadFailure): ObserverFailure {
  if (failure.refused) return { code: 'refused' }
  if (failure.malformed) return { code: 'malformed' }
  if (failure.status === 404) return { code: 'missing-endpoint' }
  if (failure.status !== null && failure.status >= 400 && failure.status < 500) {
    return { code: 'refused' }
  }
  return { code: 'unreachable' }
}

function statusPart(
  outcome: ReMeReadOutcome<unknown>,
):
  | { readonly ok: true; readonly value: ObserverStatus }
  | ({ readonly ok: false } & ObserverFailure) {
  if (!outcome.ok) return { ok: false, ...failureOf(outcome) }
  const status = readStatus(outcome.value)
  return status === undefined ? { ok: false, code: 'malformed' } : { ok: true, value: status }
}

function readSummary(
  outcome: ReMeReadOutcome<unknown>,
):
  | { readonly ok: true; readonly value: ObserverSummary }
  | ({ readonly ok: false } & ObserverFailure) {
  if (!outcome.ok) return { ok: false, ...failureOf(outcome) }
  const summary = readUsage(outcome.value)
  return summary === undefined ? { ok: false, code: 'malformed' } : { ok: true, value: summary }
}

function windowEnd(today: string): string {
  return addDays(today, -1)
}

function microsBeyondMs(instant: string): number {
  const match = /\.(\d+)/u.exec(instant)
  if (match === null) return 0
  const digits = match[1] ?? ''
  return Number(digits.slice(3, 6).padEnd(3, '0'))
}

function startsWholeDay(startedAt: string, dayStartInstant: number): boolean {
  const milliseconds = Date.parse(startedAt)
  if (milliseconds < dayStartInstant) return true
  if (milliseconds > dayStartInstant) return false
  return microsBeyondMs(startedAt) === 0
}

function averageRange(
  status: ObserverStatus,
  today: string,
  timeZone: string,
): { readonly start: string; readonly end: string } | null {
  if (status.startedAt === null) return null
  const enableDay = localDate(new Date(status.startedAt), timeZone)
  const wholeDay = startsWholeDay(status.startedAt, dayStart(enableDay, timeZone).getTime())
  const start = wholeDay ? enableDay : addDays(enableDay, 1)
  const end = windowEnd(today)
  if (start > end) return null
  const earliest = addDays(end, -(AVERAGE_WINDOW_DAYS - 1))
  return { start: start < earliest ? earliest : start, end }
}

function daysBetween(start: string, end: string): string[] {
  const days: string[] = []
  for (let day = start; day <= end; day = addDays(day, 1)) days.push(day)
  return days
}

function trendDays(
  days: readonly string[],
  summaries: readonly (ObserverSummary | undefined)[],
  today: string,
  todayAuto: ObserverSummary,
): ObserverTrendDay[] {
  const trend: ObserverTrendDay[] = days.map((day, index) => {
    const summary = summaries[index]
    const known = summary !== undefined && summary.complete
    return {
      day,
      today: false,
      known,
      amounts: known ? (summary.amounts ?? []) : null,
    }
  })
  const todayKnown = todayAuto.complete
  trend.push({
    day: today,
    today: true,
    known: todayKnown,
    amounts: todayKnown ? (todayAuto.amounts ?? []) : null,
  })
  return trend
}

function averageOf(trend: readonly ObserverTrendDay[]): ObserverAverage | null {
  const known = trend.filter((day) => !day.today && day.known)
  if (known.length === 0) return null
  const unknownDays = trend.filter((day) => !day.today && !day.known).length
  const sums = combineAmounts(...known.map((day) => day.amounts ?? []))
  return { amounts: averageAmounts(sums, known.length), days: known.length, unknownDays }
}

/**
 * Read and assemble one snapshot: status, today (automatic plus backfill), this month, the
 * average window and the trend, every figure under one cutoff instant and time zone.
 * @param input - service source, resolvable projects, and the browser's query.
 * @returns the snapshot, with the two reads failing independently.
 */
export async function buildSnapshot(input: SnapshotInput): Promise<ObserverSnapshot> {
  const { source, projects, query } = input
  const at = new Date(query.asOf)
  const today = localDate(at, query.timeZone)
  const until = at.toISOString()
  const status = statusPart(await source.readStatus())
  const statusValue = status.ok ? status.value : undefined
  const requested = query.project
  if (requested !== null && !projects.some((project) => project.key === requested)) {
    return {
      asOf: until,
      timeZone: query.timeZone,
      projects: [...projects],
      status,
      usage: { ok: false, code: 'refused' },
    }
  }
  const range = statusValue === undefined ? null : averageRange(statusValue, today, query.timeZone)
  const days = range === null ? [] : daysBetween(range.start, range.end)
  const monthSince = instantText(
    dayStart(monthStart(today), query.timeZone),
    query.timeZone,
    '000000',
  )
  const todaySince = instantText(dayStart(today, query.timeZone), query.timeZone, '000000')
  const base = { project: requested, until }
  const [todayAuto, todayHistory, month, ...dayOutcomes] = await Promise.all([
    source.readUsage({ ...base, task: 'incremental', since: todaySince }),
    source.readUsage({ ...base, task: 'history', since: todaySince }),
    source.readUsage({ ...base, since: monthSince }),
    ...days.map((day) => {
      const bounds = dayBounds(day, query.timeZone)
      return source.readUsage({
        ...base,
        task: 'incremental',
        since: bounds.since,
        until: bounds.until,
      })
    }),
  ])
  const empty = { asOf: until, timeZone: query.timeZone, projects: [...projects], status }
  const auto = readSummary(todayAuto)
  if (!auto.ok) return { ...empty, usage: auto }
  const history = readSummary(todayHistory)
  if (!history.ok) return { ...empty, usage: history }
  const monthSummary = readSummary(month)
  if (!monthSummary.ok) return { ...empty, usage: monthSummary }
  const daySummaries = dayOutcomes.map((outcome) =>
    outcome.ok ? readUsage(outcome.value) : undefined,
  )
  const trend = trendDays(days, daySummaries, today, auto.value)
  const usage: ObserverUsage = {
    today: { total: mergeSummaries(auto.value, history.value), history: history.value },
    month: monthSummary.value,
    average: averageOf(trend),
    trend,
  }
  return {
    asOf: until,
    timeZone: query.timeZone,
    projects: [...projects],
    status,
    usage: { ok: true, value: usage },
  }
}
