/**
 * Nested views inside one dialog: a small push/pop stack whose last entry is the current view.
 * @module ui/lib/nav-stack
 */
import { useCallback, useState } from 'react'

/** One navigation stack over view keys of type `T`. */
export interface NavStack<T> {
  readonly current: T | null
  readonly depth: number
  push(view: T): void
  pop(): void
  reset(): void
}

/**
 * Hold the nested views of one surface so its back control steps out one level at a time.
 * @param initial - views to start from, usually empty.
 * @returns the current view plus push, pop, and reset.
 */
export function useNavStack<T>(initial: readonly T[] = []): NavStack<T> {
  const [views, setViews] = useState<T[]>(() => [...initial])
  const push = useCallback((view: T) => {
    setViews((current) => [...current, view])
  }, [])
  const pop = useCallback(() => {
    setViews((current) => current.slice(0, -1))
  }, [])
  const reset = useCallback(() => {
    setViews([])
  }, [])
  return { current: views.at(-1) ?? null, depth: views.length, push, pop, reset }
}
