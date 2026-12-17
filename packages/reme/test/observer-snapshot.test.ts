import { describe, expect, it } from 'vitest'
import type { ObserverProject, ObserverQuery, ObserverSnapshot } from '../src/observer/contract.js'
import {
  AVERAGE_WINDOW_DAYS,
  buildSnapshot,
  failureOf,
  type ObserverUsageRequest,
} from '../src/observer/snapshot.js'
import type { ReMeReadFailure, ReMeReadOutcome } from '../src/reme/client.js'

const SHANGHAI = 'Asia/Shanghai'
const AS_OF = '2026-12-17T02:30:00.000Z'
const PROJECT: ObserverProject = { key: 'repo:/work/project', label: 'project' }
const TODAY_SINCE = '2026-12-17T00:00:00.000000+08:00'
const MONTH_SINCE = '2026-12-01T00:00:00.000000+08:00'
const DAY_14 = '2026-12-14T00:00:00.000000+08:00'
const DAY_15 = '2026-12-15T00:00:00.000000+08:00'
const DAY_16 = '2026-12-16T00:00:00.000000+08:00'

function ok(value: unknown): ReMeReadOutcome<unknown> {
  return { ok: true, value }
}

function readFailure(status: number | null, detail = ''): ReMeReadFailure {
  return { ok: false, status, detail, refused: false, malformed: false }
}

function refusedRead(detail = ''): ReMeReadFailure {
  return { ok: false, status: null, detail, refused: true, malformed: false }
}

function statusAnswer(startedAt: string | null): Record<string, unknown> {
  return {
    observer: {
      configured: true,
      enabled: true,
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      started_at: startedAt,
      pending_events: 3,
      unowned_events: 0,
      processed_events: 42,
      episodes: 12,
      blocked_batches: 0,
    },
  }
}

function dayAnswer(total: number | null, calls = 1, currency = 'CNY'): Record<string, unknown> {
  return {
    calls,
    successes: calls,
    failures: 0,
    retries: 0,
    tokens: {
      input: calls === 0 ? 0 : 100,
      output: calls === 0 ? 0 : 10,
      cache_input: 0,
      cache_creation_input: 0,
      calls_with_usage: calls,
      calls_without_usage: 0,
    },
    usage_complete: calls > 0,
    cost:
      total === null
        ? null
        : [{ currency, input: total, output: 0, cache_read: 0, cache_write: 0, total }],
    unpriced_models: [],
  }
}

function emptyAnswer(): Record<string, unknown> {
  return dayAnswer(null, 0)
}

interface FakeSource {
  readonly requests: ObserverUsageRequest[]
  readonly readStatus: () => Promise<ReMeReadOutcome<unknown>>
  readonly readUsage: (request: ObserverUsageRequest) => Promise<ReMeReadOutcome<unknown>>
}

function fakeSource(options: {
  readonly status?: () => ReMeReadOutcome<unknown>
  readonly usage?: (request: ObserverUsageRequest) => ReMeReadOutcome<unknown>
}): FakeSource {
  const requests: ObserverUsageRequest[] = []
  return {
    requests,
    readStatus: async () => options.status?.() ?? ok(statusAnswer('2026-12-13T09:00:00+08:00')),
    readUsage: async (request) => {
      requests.push(request)
      return options.usage?.(request) ?? readFailure(null, `unexpected request ${request.since}`)
    },
  }
}

function query(project: string | null = null, asOf = AS_OF): ObserverQuery {
  return { project, asOf, timeZone: SHANGHAI }
}

function contractExampleSource(): FakeSource {
  return fakeSource({
    status: () => ok(statusAnswer('2026-12-13T09:00:00+08:00')),
    usage: (request) => {
      if (request.since === TODAY_SINCE) {
        return ok(request.task === 'history' ? dayAnswer(2) : dayAnswer(0.2))
      }
      if (request.since === MONTH_SINCE) return ok(dayAnswer(3.1))
      if (request.since === DAY_14) return ok(dayAnswer(0.6))
      if (request.since === DAY_15) return ok(emptyAnswer())
      if (request.since === DAY_16) return ok(dayAnswer(0.3))
      return readFailure(null, `unexpected request ${request.since}`)
    },
  })
}

function usageOf(
  snapshot: ObserverSnapshot,
): Extract<ObserverSnapshot['usage'], { ok: true }>['value'] {
  if (!snapshot.usage.ok) throw new Error(`usage failed: ${snapshot.usage.code}`)
  return snapshot.usage.value
}

describe('buildSnapshot: contract example', () => {
  it('shows today 2.20 including 2.00 backfill, an average of 0.30 over 3 days, and 3.10 this month', async () => {
    const source = contractExampleSource()
    const snapshot = await buildSnapshot({ source, projects: [PROJECT], query: query() })
    const usage = usageOf(snapshot)
    expect(usage.today.total.amounts).toEqual([
      { currency: 'CNY', total: 2.2, input: 2.2, output: 0, cacheRead: 0, cacheWrite: 0 },
    ])
    expect(usage.today.history.amounts).toEqual([
      { currency: 'CNY', total: 2, input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
    ])
    expect(usage.average?.days).toBe(3)
    expect(usage.average?.unknownDays).toBe(0)
    expect(usage.average?.amounts[0]?.total).toBeCloseTo(0.3, 10)
    expect(usage.month.amounts?.[0]?.total).toBe(3.1)
    expect(usage.trend.map((day) => day.day)).toEqual([
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
    ])
    expect(usage.trend.at(-1)?.today).toBe(true)
    expect(usage.trend[1]).toEqual({ day: '2026-12-15', today: false, known: true, amounts: [] })
    expect(snapshot.asOf).toBe(AS_OF)
    expect(snapshot.timeZone).toBe(SHANGHAI)
  })

  it('asks for today, the month and each complete day with disjoint inclusive ranges', async () => {
    const source = contractExampleSource()
    await buildSnapshot({ source, projects: [PROJECT], query: query() })
    expect(source.requests).toHaveLength(6)
    const today = source.requests.filter((request) => request.since === TODAY_SINCE)
    const tasks = today
      .map((request) => request.task ?? '')
      .toSorted((left, right) => left.localeCompare(right))
    expect(tasks).toEqual(['history', 'incremental'])
    expect(today.every((request) => request.until === AS_OF)).toBe(true)
    const month = source.requests.find((request) => request.since === MONTH_SINCE)
    expect(month?.task).toBeUndefined()
    expect(month?.until).toBe(AS_OF)
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && request.since !== TODAY_SINCE,
    )
    expect(days).toEqual([
      {
        project: null,
        task: 'incremental',
        since: '2026-12-14T00:00:00.000000+08:00',
        until: '2026-12-14T23:59:59.999999+08:00',
      },
      {
        project: null,
        task: 'incremental',
        since: '2026-12-15T00:00:00.000000+08:00',
        until: '2026-12-15T23:59:59.999999+08:00',
      },
      {
        project: null,
        task: 'incremental',
        since: '2026-12-16T00:00:00.000000+08:00',
        until: '2026-12-16T23:59:59.999999+08:00',
      },
    ])
    expect(source.requests.every((request) => request.project === null)).toBe(true)
  })
})

describe('buildSnapshot: average window', () => {
  it('shows no average when the observer was enabled today', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-12-17T09:00:00+08:00')),
      usage: () => ok(dayAnswer(0.2)),
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    expect(usage.average).toBeNull()
    expect(usage.trend).toHaveLength(1)
    expect(usage.trend[0]?.today).toBe(true)
    expect(source.requests).toHaveLength(3)
  })

  it('uses at most the seven newest complete days', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-11-30T09:00:00+08:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && request.since !== TODAY_SINCE,
    )
    expect(days).toHaveLength(AVERAGE_WINDOW_DAYS)
    expect(days[0]?.since).toBe('2026-12-10T00:00:00.000000+08:00')
    expect(usage.trend.map((day) => day.day)).toEqual([
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
    ])
    expect(usage.average?.days).toBe(7)
    expect(usage.average?.amounts).toEqual([])
  })

  it('leaves a day with unknown usage out of the average and marks it unknown', async () => {
    const source = fakeSource({
      usage: (request) => {
        if (request.since === DAY_16) return ok(dayAnswer(null, 2))
        if (request.since === DAY_14) return ok(dayAnswer(0.6))
        return ok(emptyAnswer())
      },
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    expect(usage.trend.find((day) => day.day === '2026-12-16')).toEqual({
      day: '2026-12-16',
      today: false,
      known: false,
      amounts: null,
    })
    expect(usage.average?.days).toBe(2)
    expect(usage.average?.unknownDays).toBe(1)
    expect(usage.average?.amounts[0]?.total).toBeCloseTo(0.3, 10)
  })

  it('averages every currency separately and never adds currencies together', async () => {
    const source = fakeSource({
      usage: (request) => {
        if (request.since === DAY_14) return ok(dayAnswer(0.6, 1, 'CNY'))
        if (request.since === DAY_16) return ok(dayAnswer(0.3, 1, 'USD'))
        return ok(emptyAnswer())
      },
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    expect(usage.average?.days).toBe(3)
    expect(usage.average?.amounts.map((amount) => amount.currency)).toEqual(['CNY', 'USD'])
    expect(usage.average?.amounts[0]?.total).toBeCloseTo(0.2, 10)
    expect(usage.average?.amounts[1]?.total).toBeCloseTo(0.1, 10)
  })

  it('keeps the window across a month boundary and starts this month at its first day', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-12-20T09:00:00+08:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(
      await buildSnapshot({
        source,
        projects: [PROJECT],
        query: query(null, '2027-01-02T02:30:00.000Z'),
      }),
    )
    const days = source.requests.filter(
      (request) =>
        request.task === 'incremental' && request.since !== '2027-01-02T00:00:00.000000+08:00',
    )
    expect(days).toHaveLength(7)
    expect(days[0]?.since).toBe('2026-12-26T00:00:00.000000+08:00')
    expect(days.at(-1)?.since).toBe('2027-01-01T00:00:00.000000+08:00')
    expect(
      source.requests.some((request) => request.since === '2027-01-01T00:00:00.000000+08:00'),
    ).toBe(true)
    expect(usage.trend.at(-1)?.day).toBe('2027-01-02')
  })

  it('counts an enable day that starts exactly at local midnight', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-12-16T00:00:00+08:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && request.since !== TODAY_SINCE,
    )
    expect(days).toHaveLength(1)
    expect(days[0]?.since).toBe('2026-12-16T00:00:00.000000+08:00')
    expect(usage.average?.days).toBe(1)
    expect(usage.trend.map((day) => day.day)).toEqual(['2026-12-16', '2026-12-17'])
  })

  it('excludes an enable day that misses its first moment', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-12-16T00:00:00.001+08:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && request.since !== TODAY_SINCE,
    )
    expect(days).toHaveLength(0)
    expect(usage.average).toBeNull()
    expect(usage.trend.map((day) => day.day)).toEqual(['2026-12-17'])
  })

  it('excludes an enable time a microsecond after midnight', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-12-16T00:00:00.000001+08:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && request.since !== TODAY_SINCE,
    )
    expect(days).toHaveLength(0)
    expect(usage.average).toBeNull()
    expect(usage.trend.map((day) => day.day)).toEqual(['2026-12-17'])
  })

  it('excludes a microsecond after the first surviving instant of a day', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-09-06T01:00:00.000001-03:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(
      await buildSnapshot({
        source,
        projects: [PROJECT],
        query: {
          project: null,
          asOf: '2026-09-08T12:00:00.000Z',
          timeZone: 'America/Santiago',
        },
      }),
    )
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && !request.since.startsWith('2026-09-08'),
    )
    expect(days).toHaveLength(1)
    expect(days[0]?.since).toBe('2026-09-07T00:00:00.000000-03:00')
    expect(usage.average?.days).toBe(1)
    expect(usage.trend.map((day) => day.day)).toEqual(['2026-09-07', '2026-09-08'])
  })

  it('treats the first surviving instant of a day as its whole start', async () => {
    const source = fakeSource({
      status: () => ok(statusAnswer('2026-09-06T01:00:00-03:00')),
      usage: () => ok(emptyAnswer()),
    })
    const usage = usageOf(
      await buildSnapshot({
        source,
        projects: [PROJECT],
        query: {
          project: null,
          asOf: '2026-09-08T12:00:00.000Z',
          timeZone: 'America/Santiago',
        },
      }),
    )
    const days = source.requests.filter(
      (request) => request.task === 'incremental' && !request.since.startsWith('2026-09-08'),
    )
    expect(days).toHaveLength(2)
    expect(days[0]?.since).toBe('2026-09-06T01:00:00.000000-03:00')
    expect(usage.average?.days).toBe(2)
  })

  it('leaves the average unknown when the status read fails', async () => {
    const source = fakeSource({
      status: () => readFailure(404),
      usage: () => ok(dayAnswer(0.2)),
    })
    const snapshot = await buildSnapshot({ source, projects: [PROJECT], query: query() })
    expect(snapshot.status).toEqual({ ok: false, code: 'missing-endpoint' })
    const usage = usageOf(snapshot)
    expect(usage.average).toBeNull()
    expect(source.requests).toHaveLength(3)
  })
})

describe('buildSnapshot: failures', () => {
  it('fails the usage read without touching the status read', async () => {
    const source = fakeSource({
      usage: (request) => (request.task === 'incremental' ? readFailure(500) : ok(dayAnswer(2))),
    })
    const snapshot = await buildSnapshot({ source, projects: [PROJECT], query: query() })
    expect(snapshot.status.ok).toBe(true)
    expect(snapshot.usage).toEqual({ ok: false, code: 'unreachable' })
  })

  it('turns one failed day into an unknown day instead of failing the page', async () => {
    const source = fakeSource({
      usage: (request) => {
        if (request.since === DAY_15) return readFailure(503)
        return ok(emptyAnswer())
      },
    })
    const usage = usageOf(await buildSnapshot({ source, projects: [PROJECT], query: query() }))
    expect(usage.trend.find((day) => day.day === '2026-12-15')?.known).toBe(false)
    expect(usage.average?.unknownDays).toBe(1)
  })

  it('refuses an unknown project instead of falling back to every project', async () => {
    const source = fakeSource({ usage: () => ok(emptyAnswer()) })
    const snapshot = await buildSnapshot({
      source,
      projects: [PROJECT],
      query: query('repo:/work/other'),
    })
    expect(snapshot.usage).toEqual({ ok: false, code: 'refused' })
    expect(source.requests).toHaveLength(0)
  })

  it('passes the selected project key through every usage filter', async () => {
    const source = fakeSource({ usage: () => ok(emptyAnswer()) })
    await buildSnapshot({ source, projects: [PROJECT], query: query(PROJECT.key) })
    expect(source.requests).toHaveLength(6)
    expect(source.requests.every((request) => request.project === PROJECT.key)).toBe(true)
  })
})

describe('failureOf', () => {
  it('keeps the answer status even when the body carries an error text', () => {
    expect(failureOf(readFailure(404, 'Not Found'))).toEqual({ code: 'missing-endpoint' })
    expect(failureOf(readFailure(403, 'forbidden by policy'))).toEqual({ code: 'refused' })
    expect(failureOf(readFailure(502, 'bad gateway'))).toEqual({ code: 'unreachable' })
  })

  it('names a job refusal and a malformed answer apart from a transport failure', () => {
    expect(failureOf(refusedRead())).toEqual({ code: 'refused' })
    expect(failureOf(refusedRead('no model is configured'))).toEqual({ code: 'refused' })
    expect(
      failureOf({
        ok: false,
        status: 200,
        detail: 'invalid JSON response',
        refused: false,
        malformed: true,
      }),
    ).toEqual({
      code: 'malformed',
    })
    expect(failureOf(readFailure(null, 'fetch failed'))).toEqual({ code: 'unreachable' })
  })
})
