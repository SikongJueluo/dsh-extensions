import { describe, expect, it } from 'vitest'
import type { ObserverAmount, ObserverSummary } from '../src/observer/contract.js'
import {
  averageAmounts,
  combineAmounts,
  mergeSummaries,
  readStatus,
  readUsage,
} from '../src/observer/usage.js'

function cost(total: number, currency = 'CNY'): Record<string, unknown> {
  return { currency, input: total, output: 0, cache_read: 0, cache_write: 0, total }
}

function answer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    calls: 1,
    successes: 1,
    failures: 0,
    retries: 0,
    tokens: {
      input: 1200,
      output: 300,
      cache_input: 400,
      cache_creation_input: 100,
      calls_with_usage: 1,
      calls_without_usage: 0,
    },
    usage_complete: true,
    cost: [cost(0.2)],
    unpriced_models: [],
    ...overrides,
  }
}

function emptyAnswer(): Record<string, unknown> {
  return {
    calls: 0,
    successes: 0,
    failures: 0,
    retries: 0,
    tokens: {
      input: 0,
      output: 0,
      cache_input: 0,
      cache_creation_input: 0,
      calls_with_usage: 0,
      calls_without_usage: 0,
    },
    usage_complete: false,
    cost: null,
    unpriced_models: [],
  }
}

function summary(overrides: Partial<ObserverSummary> = {}): ObserverSummary {
  return {
    calls: 1,
    successes: 1,
    failures: 0,
    retries: 0,
    tokens: {
      input: 1000,
      output: 100,
      cacheInput: 0,
      cacheCreationInput: 0,
      callsWithUsage: 1,
      callsWithoutUsage: 0,
    },
    amounts: [{ currency: 'CNY', total: 0.2, input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0 }],
    complete: true,
    unpricedModels: [],
    ...overrides,
  }
}

describe('readStatus', () => {
  it('reads availability, model, start point and backlog', () => {
    const status = readStatus({
      observer: {
        configured: true,
        enabled: true,
        model: { provider: 'deepseek', model: 'deepseek-chat' },
        started_at: '2026-12-13T09:00:00+08:00',
        pending_events: 3,
        unowned_events: 1,
        processed_events: 42,
        episodes: 12,
        blocked_batches: 2,
      },
    })
    expect(status).toEqual({
      configured: true,
      enabled: true,
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      startedAt: '2026-12-13T09:00:00+08:00',
      pendingEvents: 3,
      unownedEvents: 1,
      processedEvents: 42,
      episodes: 12,
      blockedBatches: 2,
    })
  })

  it('keeps an unconfigured observer distinct from a disabled one', () => {
    const unconfigured = readStatus({ observer: { configured: false, enabled: true, model: null } })
    const disabled = readStatus({ observer: { configured: true, enabled: false, model: null } })
    expect(unconfigured?.configured).toBe(false)
    expect(disabled?.enabled).toBe(false)
    expect(unconfigured?.startedAt).toBeNull()
  })

  it('rejects an answer that is not the documented status', () => {
    expect(readStatus({ observer: { configured: 'yes' } })).toBeUndefined()
    expect(readStatus({ usage: {} })).toBeUndefined()
    expect(readStatus(null)).toBeUndefined()
  })
})

describe('readUsage', () => {
  it('normalises tokens, calls and one priced currency', () => {
    expect(readUsage(answer())).toEqual({
      calls: 1,
      successes: 1,
      failures: 0,
      retries: 0,
      tokens: {
        input: 1200,
        output: 300,
        cacheInput: 400,
        cacheCreationInput: 100,
        callsWithUsage: 1,
        callsWithoutUsage: 0,
      },
      amounts: [
        { currency: 'CNY', total: 0.2, input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0 },
      ],
      complete: true,
      unpricedModels: [],
    })
  })

  it('treats an empty selection as a known zero-usage day, not an incomplete one', () => {
    const usage = readUsage(emptyAnswer())
    expect(usage?.calls).toBe(0)
    expect(usage?.amounts).toEqual([])
    expect(usage?.complete).toBe(true)
  })

  it('keeps a missing price unknown instead of zero', () => {
    const usage = readUsage(
      answer({ cost: null, unpriced_models: ['deepseek-chat', 'other', 'deepseek-chat'] }),
    )
    expect(usage?.amounts).toBeNull()
    expect(usage?.complete).toBe(false)
    expect(usage?.unpricedModels).toEqual(['deepseek-chat', 'other'])
  })

  it('marks a priced selection with calls that lack usage as incomplete', () => {
    const usage = readUsage(
      answer({
        calls: 3,
        usage_complete: false,
        cost: [cost(0.1)],
        tokens: {
          input: 100,
          output: 10,
          cache_input: 0,
          cache_creation_input: 0,
          calls_with_usage: 2,
          calls_without_usage: 1,
        },
      }),
    )
    expect(usage?.amounts).toEqual([
      { currency: 'CNY', total: 0.1, input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
    ])
    expect(usage?.complete).toBe(false)
    expect(usage?.tokens.callsWithoutUsage).toBe(1)
  })

  it('rejects an answer with an unreadable cost entry rather than dropping money', () => {
    expect(readUsage(answer({ cost: [{ currency: 'CNY', total: 1 }] }))).toBeUndefined()
    expect(
      readUsage(
        answer({ cost: [{ total: 1, input: 1, output: 0, cache_read: 0, cache_write: 0 }] }),
      ),
    ).toBeUndefined()
  })
})

describe('combineAmounts', () => {
  it('adds one currency and never converts between currencies', () => {
    const cny: ObserverAmount = {
      currency: 'CNY',
      total: 0.6,
      input: 0.6,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }
    const usd: ObserverAmount = {
      currency: 'USD',
      total: 0.1,
      input: 0.1,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }
    expect(combineAmounts([cny], [cny])).toEqual([{ ...cny, total: 1.2, input: 1.2 }])
    expect(combineAmounts([cny], [usd])).toEqual([cny, usd])
  })
})

describe('mergeSummaries', () => {
  it('adds automatic and backfill money for today', () => {
    const merged = mergeSummaries(
      summary(),
      summary({
        calls: 1,
        amounts: [{ currency: 'CNY', total: 2, input: 2, output: 0, cacheRead: 0, cacheWrite: 0 }],
      }),
    )
    expect(merged.calls).toBe(2)
    expect(merged.amounts).toEqual([
      { currency: 'CNY', total: 2.2, input: 2.2, output: 0, cacheRead: 0, cacheWrite: 0 },
    ])
    expect(merged.complete).toBe(true)
  })

  it('stays unknown when one side has known calls but no price', () => {
    const merged = mergeSummaries(summary(), summary({ amounts: null, complete: false }))
    expect(merged.amounts).toBeNull()
    expect(merged.complete).toBe(false)
  })

  it('ignores a side that ran no calls', () => {
    const merged = mergeSummaries(summary(), summary({ calls: 0, amounts: null, complete: true }))
    expect(merged.amounts).toEqual(summary().amounts)
    expect(merged.complete).toBe(true)
  })
})

describe('averageAmounts', () => {
  it('divides each currency total by the complete-day count', () => {
    const [average] = averageAmounts(
      [{ currency: 'CNY', total: 0.9, input: 0.9, output: 0, cacheRead: 0, cacheWrite: 0 }],
      3,
    )
    expect(average?.total).toBeCloseTo(0.3, 10)
  })

  it('returns nothing without a single complete day', () => {
    expect(averageAmounts([], 0)).toEqual([])
  })
})
