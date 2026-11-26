/**
 * The re-fetch button's own cooldown: whole seconds left before it can run again, rounded up so a
 * press stays visibly acknowledged for the whole window.
 * @module dsh-more-providers/client/cooldown
 */

/** Milliseconds the re-fetch button stays locked after a successful run. */
export const REFETCH_COOLDOWN_MS = 5_000

/** Whole seconds a countdown still shows at `now`; 0 means the cooldown is over. */
export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000))
}
