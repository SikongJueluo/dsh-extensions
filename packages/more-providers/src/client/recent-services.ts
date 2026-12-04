import { isRecord } from '../record.js'
import {
  assertRemoteSelectionSucceeded,
  availableRecentModels,
  parseRecentModelCatalog,
  parseRecentModelRecords,
  selectionForRecentModel,
  type RecentModelChoice,
  type RecentModelRecord,
  type RecentModelRef,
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

export interface RecentModelDirectory {
  load(): Promise<{ readonly groups: readonly { readonly id: string }[] }>
  select(selection: { provider: string; model: string; reasoningEffort?: string }): Promise<unknown>
}

export interface RecentModelDirectoryAccess {
  directoryFor(sessionId: string): RecentModelDirectory | undefined
}

export interface RecentServices {
  load(sessionId: string, signal: AbortSignal): Promise<RecentModelChoice[]>
  refs(signal: AbortSignal): Promise<readonly RecentModelRef[]>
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

async function fetchRecords(signal: AbortSignal): Promise<RecentModelRecord[]> {
  signal.throwIfAborted()
  const response = await fetch(RECENT_URL, {
    headers: { accept: 'application/json' },
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const records: unknown = await response.json()
  signal.throwIfAborted()
  return parseRecentModelRecords(records)
}

export function createRecentServices(
  remote: unknown,
  directoryForSession?: (sessionId: string) => RecentModelDirectory | undefined,
): RecentServices {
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
  const load = async (sessionId: string, signal: AbortSignal): Promise<RecentModelChoice[]> => {
    const groups = await catalog(signal)
    const recent = availableRecentModels(await fetchRecords(signal), groups)
    const directory = directoryForSession?.(sessionId)
    if (directory === undefined) return recent
    const { groups: visibleGroups } = await directory.load()
    signal.throwIfAborted()
    const providers = new Set(visibleGroups.map((group) => group.id))
    return recent.filter((model) => providers.has(model.provider))
  }
  return {
    load,
    refs: async (signal) =>
      (await fetchRecords(signal)).map(({ provider, model }) => ({ provider, model })),
    async select(sessionId, model, unavailableMessage, signal) {
      const groups = await catalog(signal)
      signal.throwIfAborted()
      const current = availableRecentModels(
        [{ provider: model.provider, model: model.model, usedAt: model.usedAt }],
        groups,
      )[0]
      if (current === undefined) throw new Error(unavailableMessage)
      const directory = directoryForSession?.(sessionId)
      if (directory !== undefined) {
        const { groups: visibleGroups } = await directory.load()
        signal.throwIfAborted()
        if (!visibleGroups.some((group) => group.id === current.provider)) {
          throw new Error(unavailableMessage)
        }
        const result = await directory.select(selectionForRecentModel(current))
        signal.throwIfAborted()
        if (result !== undefined) assertRemoteSelectionSucceeded(result)
      } else {
        const result = await remote.selectModel({
          sessionId,
          ...selectionForRecentModel(current),
        })
        signal.throwIfAborted()
        assertRemoteSelectionSucceeded(result)
      }
      signal.throwIfAborted()
    },
  }
}
