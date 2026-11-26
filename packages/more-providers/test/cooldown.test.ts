/**
 * Re-fetch cooldown arithmetic: the countdown rounds up so the whole window stays acknowledged.
 * @module dsh-more-providers/test/cooldown
 */
import { describe, expect, it } from 'vitest'
import { REFETCH_COOLDOWN_MS, secondsLeft } from '../src/client/cooldown.js'

describe('refetch cooldown', () => {
  it('counts whole seconds left, rounded up', () => {
    const until = 10_000
    expect(secondsLeft(until, 5_000)).toBe(5)
    expect(secondsLeft(until, 5_001)).toBe(5)
    expect(secondsLeft(until, 9_999)).toBe(1)
  })

  it('reports zero once the window passed', () => {
    expect(secondsLeft(10_000, 10_000)).toBe(0)
    expect(secondsLeft(10_000, 12_000)).toBe(0)
  })

  it('keeps the window to five seconds', () => {
    expect(REFETCH_COOLDOWN_MS).toBe(5_000)
  })
})
