import { isRecord } from '../record.js'
import {
  assertRemoteSelectionSucceeded,
  availableRecentModels,
  parseRecentModelCatalog,
  parseRecentModelRecords,
  selectionForRecentModel,
  type RecentModelChoice,
} from './recent-models.js'

const RECENT_URL = '/dsh-more-providers/recent-models'

interface RecentSessionRemote {
  modelCatalog(): unknown
  selectModel(request: {
    sessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }): unknown
}

export interface RecentServices {
  load(signal: AbortSignal): Promise<RecentModelChoice[]>
  select(
    sessionId: string,
    model: RecentModelChoice,
    unavailableMessage: string,
    signal: AbortSignal,
  ): Promise<void>
}

function isRecentSessionRemote(value: unknown): value is RecentSessionRemote {
  return (
    isRecord(value) &&
    typeof value.modelCatalog === 'function' &&
    typeof value.selectModel === 'function'
  )
}

export function createRecentServices(remote: unknown): RecentServices {
  if (!isRecentSessionRemote(remote)) {
    throw new Error('session model selection is unavailable')
  }
  const catalog = async (
    signal: AbortSignal,
  ): Promise<ReturnType<typeof parseRecentModelCatalog>> => {
    signal.throwIfAborted()
    const response = await remote.modelCatalog()
    signal.throwIfAborted()
    return parseRecentModelCatalog(response)
  }
  return {
    async load(signal) {
      const groups = await catalog(signal)
      signal.throwIfAborted()
      const response = await fetch(RECENT_URL, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal,
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const records: unknown = await response.json()
      signal.throwIfAborted()
      return availableRecentModels(parseRecentModelRecords(records), groups)
    },
    async select(sessionId, model, unavailableMessage, signal) {
      const groups = await catalog(signal)
      signal.throwIfAborted()
      const current = availableRecentModels(
        [{ provider: model.provider, model: model.model, usedAt: model.usedAt }],
        groups,
      )[0]
      if (current === undefined) throw new Error(unavailableMessage)
      const result = await remote.selectModel({
        sessionId,
        ...selectionForRecentModel(current),
      })
      signal.throwIfAborted()
      assertRemoteSelectionSucceeded(result)
    },
  }
}
