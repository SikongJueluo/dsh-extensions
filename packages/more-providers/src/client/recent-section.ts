import type { ModelSectionContribution } from 'dsh-preset-kit'
import type { RecentModelAccess } from './recent-access.js'
import type { RecentModelRef } from './recent-models.js'

export interface RecentModelSectionOptions {
  title: () => string
  refs: (signal: AbortSignal) => Promise<readonly RecentModelRef[]>
  accessForSession: (sessionId: string) => RecentModelAccess
}

/**
 * Build the preset-kit model section listing a session's recently used models.
 * Without an access lease it reports no rows; a revoked lease aborts an in-flight fetch.
 * @returns The contribution registered with `ctx.modelSections`.
 */
export function createRecentModelSection(
  options: RecentModelSectionOptions,
): ModelSectionContribution {
  return {
    id: 'more-providers.recent-models',
    title: options.title,
    async load({ sessionId, signal }) {
      const lease = options.accessForSession(sessionId).getSnapshot()
      if (lease === null) return []
      const request = AbortSignal.any([signal, lease.signal])
      return options.refs(request)
    },
    subscribe(sessionId, invalidate) {
      return options.accessForSession(sessionId).subscribe(invalidate)
    },
  }
}
