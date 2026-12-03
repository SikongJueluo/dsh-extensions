import type {
  ModelCatalog,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'

export interface ModelDirectoryState {
  readonly current: ModelSelection | null
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: ModelCatalog['failures']
  readonly status: 'idle' | 'loading' | 'ready' | 'error' | 'selecting'
  readonly pending: ModelSelection | null
  readonly error: string | null
}

export interface SnapshotStore<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface ModelDirectoryHandle {
  readonly store: SnapshotStore<ModelDirectoryState>
  load(): Promise<ModelDirectoryState>
  select(selection: ModelSelection): Promise<void>
}

export interface ModelDirectoryAccess {
  directoryFor(sessionId: string): ModelDirectoryHandle
}
