import type { DshClientServices } from '@dsh-extensions/ui'

export interface RecentAccessLease {
  id: number
  signal: AbortSignal
}

export interface RecentModelAccess {
  getSnapshot: () => RecentAccessLease | null
  subscribe: (listener: () => void) => () => void
  dispose: () => void
}

export interface RecentGlobalAccess {
  whenAccess(action: string, callback: () => () => void): () => void
}

export interface RecentSessionAccess {
  whenAccess(sessionId: string, action: string, callback: () => () => void): () => void
}

export function observeRecentModelAccess(
  connection: DshClientServices['connection'],
  globalAccess: RecentGlobalAccess | undefined,
  sessionAccess: RecentSessionAccess | undefined,
  sessionId: string,
): RecentModelAccess {
  let catalogAllowed = false
  let selectionAllowed = false
  let generation: number | undefined
  let nextId = 0
  let active: AbortController | undefined
  let snapshot: RecentAccessLease | null = null
  let disposed = false
  const listeners = new Set<() => void>()

  const reconcile = (): void => {
    const nextGeneration = connection?.generation.getSnapshot()?.id
    const allowed = !disposed && catalogAllowed && selectionAllowed && nextGeneration !== undefined
    if (allowed && snapshot !== null && generation === nextGeneration) return
    if (!allowed && snapshot === null) return
    const previous = active
    active = undefined
    snapshot = null
    previous?.abort()
    generation = nextGeneration
    if (allowed) {
      active = new AbortController()
      snapshot = { id: ++nextId, signal: active.signal }
    }
    for (const listener of listeners) listener()
  }

  const stopCatalog = globalAccess?.whenAccess('session/modelCatalog', () => {
    catalogAllowed = true
    reconcile()
    return () => {
      catalogAllowed = false
      reconcile()
    }
  })
  const stopSelection = sessionAccess?.whenAccess(sessionId, 'session/selectModel', () => {
    selectionAllowed = true
    reconcile()
    return () => {
      selectionAllowed = false
      reconcile()
    }
  })
  const stopConnection = connection?.generation.subscribe(reconcile)

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose() {
      disposed = true
      stopConnection?.()
      stopSelection?.()
      stopCatalog?.()
      reconcile()
      listeners.clear()
    },
  }
}
