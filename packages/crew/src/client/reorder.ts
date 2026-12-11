/** @module dsh-crew/client/reorder */

/**
 * Move one list entry to another index without mutating the input.
 * @param items - Source list.
 * @param from - Index of the entry to move.
 * @param to - Destination index in the resulting list.
 * @returns The reordered copy, or a copy of the source for an out-of-range move.
 */
export function moveCandidate<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= items.length || to < 0 || to >= items.length) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(from, 1)
  if (moved !== undefined) next.splice(to, 0, moved)
  return next
}
