/**
 * Root-session resolution: the scratch directory is keyed by the top of a subagent chain, so every
 * subagent of one conversation lands in the same place.
 * @module dsh-session-tmp/sessions
 */
import type { Session, SessionId } from '@deepseek-ai/dsh-session'

/** Resolve one Session by id; the plugin passes `ctx.agents.get(id)?.session`. */
export type SessionLookup = (id: SessionId) => Session | undefined

/**
 * Walk up to the top of a subagent chain.
 * @param session - the calling session.
 * @param lookup - resolves a parent session by id; a miss stops the walk.
 * @returns the outermost ancestor reached, or `session` itself for a top-level session.
 */
export function rootSessionOf(session: Session, lookup: SessionLookup): Session {
  let current = session
  const visited = new Set<SessionId>([current.id])
  for (;;) {
    const header = current.header
    if (header.origin !== 'subagent' || header.parentSession === undefined) return current
    if (visited.has(header.parentSession)) return current
    const parent = lookup(header.parentSession)
    if (parent === undefined) return current
    visited.add(parent.id)
    current = parent
  }
}
