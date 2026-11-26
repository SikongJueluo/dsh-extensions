import type { DshClientServices } from '@dsh-extensions/ui'
import {
  observeRecentModelAccess,
  type RecentGlobalAccess,
  type RecentSessionAccess,
} from '../src/client/recent-access.js'

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

class Permission {
  private allowed = false
  private readonly observers = new Set<() => void>()

  watch(callback: () => () => void): () => void {
    let cleanup: (() => void) | undefined
    const reconcile = (): void => {
      if (this.allowed && cleanup === undefined) cleanup = callback()
      if (!this.allowed) {
        cleanup?.()
        cleanup = undefined
      }
    }
    this.observers.add(reconcile)
    reconcile()
    return () => {
      this.observers.delete(reconcile)
      cleanup?.()
    }
  }

  set(allowed: boolean): void {
    this.allowed = allowed
    for (const observer of this.observers) observer()
  }

  get observersCount(): number {
    return this.observers.size
  }
}

export function recentAccessFixture() {
  const catalog = new Permission()
  const selection = new Permission()
  const connectionObservers = new Set<() => void>()
  let generation: { id: number } | undefined = { id: 1 }
  const connection: NonNullable<DshClientServices['connection']> = {
    generation: {
      getSnapshot: () => generation,
      subscribe: (listener) => {
        connectionObservers.add(listener)
        return () => {
          connectionObservers.delete(listener)
        }
      },
    },
  }
  const globalAccess: RecentGlobalAccess = {
    whenAccess: (_action, callback) => catalog.watch(callback),
  }
  const sessionAccess: RecentSessionAccess = {
    whenAccess: (_sessionId, _action, callback) => selection.watch(callback),
  }
  const access = observeRecentModelAccess(connection, globalAccess, sessionAccess, 'session-1')
  return {
    access,
    catalog,
    selection,
    connect(id: number | undefined) {
      generation = id === undefined ? undefined : { id }
      for (const observer of connectionObservers) observer()
    },
    grant() {
      catalog.set(true)
      selection.set(true)
    },
    connectionObservers,
  }
}
