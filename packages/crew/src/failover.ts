/** @module dsh-crew/failover */
import type { CrewPolicy } from './protocol.js'
import { selectRoute, type RouteSelection, type RouteSelectionContext } from './selection.js'

const MAX_RECORDS = 256

const NEVER_ABORTED = new AbortController().signal

/** Where a crew-launched child runs: its route, the winning candidate index, and that candidate's preset. */
interface ChildRouteRecord {
  routeId: string
  index: number
  preset: string | undefined
}

/** A candidate a running child can move to; the preset is never part of the move. */
export interface FailoverTarget {
  provider: string
  model: string
  reasoningEffort?: string
}

/** In-memory child-to-route registry and the candidate move it supports. */
export interface RouteFailover {
  /** Remembers where a child was launched so advance() can continue its route. */
  record(childId: string, routeId: string, selection: RouteSelection): void

  /** Moves the child to the next preset-compatible candidate; undefined when there is none. */
  advance(childId: string): Promise<FailoverTarget | undefined>
}

export interface RouteFailoverOptions {
  ctx: RouteSelectionContext
  policy: () => CrewPolicy | undefined
  warn: (message: string, ...args: unknown[]) => void
}

/** Creates the registry; it lives as long as the crew plugin and is never persisted. */
export function createRouteFailover({ ctx, policy, warn }: RouteFailoverOptions): RouteFailover {
  const records = new Map<string, ChildRouteRecord>()
  return {
    record(childId, routeId, selection) {
      if (records.size >= MAX_RECORDS && !records.has(childId)) {
        const oldest = records.keys().next()
        if (!oldest.done) records.delete(oldest.value)
      }
      records.set(childId, { routeId, index: selection.index, preset: selection.target.preset })
    },
    async advance(childId) {
      const record = records.get(childId)
      if (record === undefined) return undefined
      const current = policy()
      if (current === undefined) return undefined
      let selection: RouteSelection
      try {
        selection = await selectRoute(ctx, current, record.routeId, NEVER_ABORTED, {
          from: record.index + 1,
          accept: (target) => target.preset === record.preset,
        })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        warn(`crew: cannot advance child "${childId}" on route "${record.routeId}": ${detail}`)
        return undefined
      }
      record.index = selection.index
      return {
        provider: selection.target.provider,
        model: selection.target.model,
        ...(selection.target.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selection.target.reasoningEffort }),
      }
    },
  }
}
