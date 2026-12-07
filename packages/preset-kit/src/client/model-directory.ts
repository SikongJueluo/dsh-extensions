import type {
  ModelSelection,
  ModelProviderGroup,
  ModelCatalog,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ModelDirectoryAccess,
  ModelDirectoryState,
  SnapshotStore,
} from '../model-directory-types.js'
import type { ResolvedPresetPolicy } from '../policy.js'
import { checkProviderPolicy } from '../policy.js'

export type { ModelDirectoryState, SnapshotStore } from '../model-directory-types.js'

class StateStore<T> implements SnapshotStore<T> {
  private listeners = new Set<() => void>()

  constructor(private value: T) {}

  getSnapshot(): T {
    return this.value
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  set(value: T): void {
    this.value = value
    for (const listener of this.listeners) listener()
  }
}

interface PresetKitSnapshotWire {
  revision: number
  presets: Record<string, ResolvedPresetPolicy>
  exclusiveProviders: Record<string, string[]>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const CATALOG_RETRY_DELAY_MS = 300
const DIAGNOSTICS_URL = '/dsh-preset-kit/diagnostics'

const TRANSIENT_CATALOG_CODES: ReadonlySet<string> = new Set([
  'gateway/service-unavailable',
  'gateway/context-unavailable',
])

function catalogFailureCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined
}

export function isTransientCatalogFailure(error: unknown): boolean {
  const code = catalogFailureCode(error)
  return code !== undefined && TRANSIENT_CATALOG_CODES.has(code)
}

function postDiagnostic(body: Record<string, unknown>): void {
  fetch(DIAGNOSTICS_URL, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {})
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** The client connection generation, read for diagnostics only. */
function connectionGeneration(value: unknown): number {
  if (!isRecord(value)) return 0
  const generation = value.generation
  if (!isRecord(generation) || typeof generation.getSnapshot !== 'function') return 0
  const snapshot: unknown = Reflect.apply(generation.getSnapshot, generation, [])
  return isRecord(snapshot) && typeof snapshot.id === 'number' ? snapshot.id : 0
}

function isPolicy(value: unknown): value is ResolvedPresetPolicy {
  if (!isRecord(value)) return false
  if (value.features !== undefined) {
    if (!isRecord(value.features)) return false
    if (
      Object.values(value.features).some(
        (item) =>
          item !== undefined &&
          typeof item !== 'boolean' &&
          typeof item !== 'string' &&
          typeof item !== 'number',
      )
    )
      return false
  }
  const models = value.models
  if (models === undefined) return true
  if (!isRecord(models)) return false
  if (
    (models.exclusive !== undefined && typeof models.exclusive !== 'boolean') ||
    (models.allowProviders !== undefined &&
      (!Array.isArray(models.allowProviders) ||
        models.allowProviders.some((provider) => typeof provider !== 'string')))
  )
    return false
  if (models.default !== undefined) {
    if (!isRecord(models.default)) return false
    if (typeof models.default.provider !== 'string' || typeof models.default.model !== 'string')
      return false
    if (
      models.default.reasoningEffort !== undefined &&
      typeof models.default.reasoningEffort !== 'string'
    )
      return false
  }
  return true
}

function parseSnapshot(value: unknown): PresetKitSnapshotWire {
  if (
    !isRecord(value) ||
    typeof value.revision !== 'number' ||
    !isRecord(value.presets) ||
    !isRecord(value.exclusiveProviders)
  )
    throw new TypeError('invalid preset-kit snapshot')
  const presets: Record<string, ResolvedPresetPolicy> = {}
  for (const [id, policy] of Object.entries(value.presets)) {
    if (!isPolicy(policy)) throw new TypeError(`invalid policy for preset "${id}"`)
    presets[id] = policy
  }
  const exclusiveProviders: Record<string, string[]> = {}
  for (const [provider, presetIds] of Object.entries(value.exclusiveProviders)) {
    if (!Array.isArray(presetIds)) {
      throw new TypeError(`invalid exclusive preset index for provider "${provider}"`)
    }
    const ids: string[] = []
    for (const id of presetIds) {
      if (typeof id !== 'string') {
        throw new TypeError(`invalid exclusive preset index for provider "${provider}"`)
      }
      ids.push(id)
    }
    exclusiveProviders[provider] = ids
  }
  return { revision: value.revision, presets, exclusiveProviders }
}

function isModelSelection(value: unknown): value is ModelSelection {
  return (
    isRecord(value) &&
    typeof value.provider === 'string' &&
    typeof value.model === 'string' &&
    (value.reasoningEffort === undefined || typeof value.reasoningEffort === 'string')
  )
}

interface ModelSelectionProjection {
  readonly next: ModelSelection | null
  readonly lastUsed: ModelSelection | null
}

function modelSelectionProjection(value: unknown): ModelSelectionProjection | undefined {
  if (!isRecord(value)) return undefined
  const { next, lastUsed } = value
  if (
    (next !== null && next !== undefined && !isModelSelection(next)) ||
    (lastUsed !== null && lastUsed !== undefined && !isModelSelection(lastUsed))
  )
    return undefined
  return {
    next: next === undefined ? null : next,
    lastUsed: lastUsed === undefined ? null : lastUsed,
  }
}

function isModelCatalog(value: unknown): value is ModelCatalog {
  if (
    !isRecord(value) ||
    !isModelSelection(value.default) ||
    !Array.isArray(value.routableProviders) ||
    value.routableProviders.some((provider) => typeof provider !== 'string') ||
    !Array.isArray(value.groups) ||
    !Array.isArray(value.failures)
  )
    return false
  if (
    value.groups.some(
      (group) =>
        !isRecord(group) ||
        typeof group.id !== 'string' ||
        typeof group.name !== 'string' ||
        !Array.isArray(group.models) ||
        group.models.some(
          (model) =>
            !isRecord(model) || typeof model.id !== 'string' || typeof model.name !== 'string',
        ),
    )
  )
    return false
  return value.failures.every(
    (failure) =>
      isRecord(failure) &&
      typeof failure.id === 'string' &&
      typeof failure.name === 'string' &&
      typeof failure.message === 'string',
  )
}

export class ModelDirectory {
  readonly store = new StateStore<ModelDirectoryState>({
    current: null,
    groups: [],
    failures: [],
    status: 'idle',
    pending: null,
    error: null,
  })

  private catalogGeneration = 0
  private selectionGeneration = 0
  private selectionError: string | null = null
  private disposed = false
  private catalogDefault: ModelSelection | null = null
  private readonly stopPreset: () => void
  private readonly stopSelection: () => void

  constructor(
    private readonly ctx: Context,
    private readonly binding: SessionBinding,
    private readonly loadCatalog: () => Promise<ModelCatalog>,
    private readonly loadPresetKit: () => Promise<PresetKitSnapshotWire>,
  ) {
    this.stopPreset = binding.session.projections.faceOf('agentPreset').subscribe(() => {
      this.syncSelection()
      void this.load().catch(() => {})
    })
    this.stopSelection = binding.session.projections
      .faceOf('modelSelection')
      .subscribe(() => this.syncSelection())
    this.syncSelection()
  }

  async load(): Promise<ModelDirectoryState> {
    if (this.disposed) throw new Error('model directory is disposed')
    const generation = ++this.catalogGeneration
    const selectionGeneration = this.selectionGeneration
    const selectionWasPending = this.store.getSnapshot().pending !== null
    this.updateCatalog({ status: 'loading', error: null })
    try {
      const [catalog, snapshot] = await Promise.all([this.loadCatalog(), this.loadPresetKit()])
      if (this.disposed || generation !== this.catalogGeneration) return this.store.getSnapshot()
      const presetValue = this.binding.session.projections.faceOf('agentPreset').getSnapshot()
      const presetId = typeof presetValue === 'string' ? presetValue : undefined
      const groups = this.visibleGroups(catalog.groups, snapshot, presetId)
      this.catalogDefault = catalog.default
      const canSyncSelection =
        !selectionWasPending && selectionGeneration === this.selectionGeneration
      this.updateCatalog({
        ...(canSyncSelection
          ? {
              current: this.selectionOf(
                this.binding.session.projections.faceOf('modelSelection').getSnapshot(),
                catalog,
              ),
            }
          : {}),
        groups,
        failures: catalog.failures.filter(
          (failure) =>
            checkProviderPolicy(presetId, failure.id, snapshot.presets, snapshot.exclusiveProviders)
              .allowed,
        ),
        status: 'ready',
        error: null,
      })
      return this.store.getSnapshot()
    } catch (error) {
      if (!this.disposed && generation === this.catalogGeneration) {
        this.updateCatalog(
          isTransientCatalogFailure(error)
            ? { status: 'idle', error: null }
            : { status: 'error', error: errorMessage(error) },
        )
      }
      throw error
    }
  }

  private updateCatalog(update: Omit<Partial<ModelDirectoryState>, 'pending'>): void {
    const state = this.store.getSnapshot()
    this.store.set({
      ...state,
      ...update,
      ...(state.pending !== null ? { status: 'selecting' } : {}),
      ...(this.selectionError === null ? {} : { status: 'error', error: this.selectionError }),
    })
  }

  async select(selection: ModelSelection): Promise<void> {
    await this.selectEffective(selection)
  }

  /**
   * Select a model and report the selection that took effect.
   * @returns the effective selection, or undefined when a newer selection or reset superseded it.
   */
  async selectEffective(selection: ModelSelection): Promise<ModelSelection | undefined> {
    if (this.disposed) throw new Error('model directory is disposed')
    const generation = ++this.selectionGeneration
    this.selectionError = null
    this.store.set({
      ...this.store.getSnapshot(),
      status: 'selecting',
      pending: selection,
      error: null,
    })
    try {
      const preset = this.binding.session.projections.faceOf('agentPreset').getSnapshot()
      const presetId = typeof preset === 'string' ? preset : undefined
      const snapshot = await this.loadPresetKit()
      const policy = presetId === undefined ? undefined : snapshot.presets[presetId]
      const verdict = checkProviderPolicy(
        presetId,
        selection.provider,
        snapshot.presets,
        snapshot.exclusiveProviders,
      )
      if (!verdict.allowed) throw new Error(verdict.reason)
      let selected: ModelSelection
      if (policy?.models?.exclusive === true) {
        const response = await fetch('/dsh-preset-kit/select-model', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: this.binding.sessionId, ...selection }),
        })
        const result: unknown = await response.json()
        if (
          !response.ok ||
          !isRecord(result) ||
          result.ok !== true ||
          !isModelSelection(result.selected)
        ) {
          const error = isRecord(result) && isRecord(result.error) ? result.error : undefined
          throw new Error(
            typeof error?.message === 'string' ? error.message : `HTTP ${response.status}`,
          )
        }
        selected = result.selected
      } else {
        const result = await this.ctx.remote.session.selectModel({
          sessionId: this.binding.sessionId,
          ...selection,
        })
        if (!result.ok) throw result.error
        selected = result.value.selected
      }
      if (this.disposed || generation !== this.selectionGeneration) return undefined
      this.store.set({
        ...this.store.getSnapshot(),
        current: selected,
        pending: null,
        status: 'ready',
        error: null,
      })
      return selected
    } catch (error) {
      if (!this.disposed && generation === this.selectionGeneration) {
        this.selectionError = errorMessage(error)
        this.store.set({
          ...this.store.getSnapshot(),
          pending: null,
          status: 'error',
          error: this.selectionError,
        })
      }
      throw error
    }
  }

  resetConnected(): void {
    if (this.disposed) return
    this.catalogGeneration += 1
    this.selectionGeneration += 1
    this.selectionError = null
    this.catalogDefault = null
    this.store.set({
      ...this.store.getSnapshot(),
      status: 'idle',
      pending: null,
      error: null,
      current: null,
    })
    this.syncSelection()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopPreset()
    this.stopSelection()
  }

  private syncSelection(): void {
    if (this.disposed) return
    const current = this.store.getSnapshot()
    const projection = modelSelectionProjection(
      this.binding.session.projections.faceOf('modelSelection').getSnapshot(),
    )
    const selection = projection?.next ?? projection?.lastUsed ?? this.catalogDefault
    this.store.set({ ...current, current: selection })
  }

  private selectionOf(value: unknown, catalog: ModelCatalog): ModelSelection | null {
    const projection = modelSelectionProjection(value)
    return projection?.next ?? projection?.lastUsed ?? catalog.default
  }

  private visibleGroups(
    groups: readonly ModelProviderGroup[],
    snapshot: PresetKitSnapshotWire,
    presetId: string | undefined,
  ): ModelProviderGroup[] {
    return groups
      .filter(
        (group) =>
          checkProviderPolicy(presetId, group.id, snapshot.presets, snapshot.exclusiveProviders)
            .allowed,
      )
      .map((group) => Object.assign({}, group, { models: [...group.models] }))
  }
}

export class ModelDirectoryResolver extends Service implements ModelDirectoryAccess {
  static inject = ['sessions', 'remote', 'remote.session']

  private readonly directories = new Map<SessionBinding, ModelDirectory>()
  private catalog: ModelCatalog | undefined
  private catalogRequest: Promise<ModelCatalog> | undefined
  private catalogGeneration = 0
  private catalogFailures = 0
  private snapshotRequest: Promise<PresetKitSnapshotWire> | undefined

  constructor(ctx: Context) {
    super(ctx, 'modelDirectories')
    ctx.effect(
      () => () => {
        for (const directory of this.directories.values()) directory.dispose()
        this.directories.clear()
      },
      'dsh-preset-kit: model directory resolver',
    )
    ctx.on('connection/reset', () => {
      this.invalidateCatalog()
      this.snapshotRequest = undefined
      for (const directory of this.directories.values()) {
        directory.resetConnected()
        void directory.load().catch((error: unknown) => {
          if (isTransientCatalogFailure(error)) return
          this.ctx.logger('dsh-preset-kit').warn('model catalog reconnect failed', {
            error: errorMessage(error),
          })
        })
      }
    })
    ctx.remote.$on('llm/adapters-updated', () => this.refreshCatalog())
    ctx.remote.$on('llm/models-updated', () => this.refreshCatalog())
    ctx.remote.$on('settings/document-updated', () => this.refreshCatalog())
    ctx.remote.$on('credentials/record-updated', () => this.refreshCatalog())
    ctx.remote.$on('credentials/reference-updated', () => this.refreshCatalog())
  }

  directoryFor(sessionId: string): ModelDirectory {
    const binding = this.ctx.sessions.binding(SessionId(sessionId))
    if (binding === undefined)
      throw new Error(`dsh-preset-kit: session "${sessionId}" has no binding`)
    const existing = this.directories.get(binding)
    if (existing !== undefined) return existing
    const directory = new ModelDirectory(
      this.ctx,
      binding,
      () => this.loadCatalog(),
      () => this.loadPresetKit(),
    )
    this.directories.set(binding, directory)
    binding.ctx.effect(
      () => () => {
        directory.dispose()
        this.directories.delete(binding)
      },
      'dsh-preset-kit: session model directory',
    )
    return directory
  }

  private loadCatalog(): Promise<ModelCatalog> {
    if (this.catalog !== undefined) return Promise.resolve(this.catalog)
    if (this.catalogRequest !== undefined) return this.catalogRequest
    const generation = this.catalogGeneration
    const request = this.requestCatalog(generation)
      .then((value) => {
        if (generation === this.catalogGeneration && this.catalogRequest === request) {
          this.catalog = value
          this.catalogFailures = 0
        }
        return value
      })
      .finally(() => {
        if (this.catalogRequest === request) this.catalogRequest = undefined
      })
    this.catalogRequest = request
    return request
  }

  /** One catalog read, retried once when the Host reports the provider service is being rebuilt. */
  private async requestCatalog(generation: number): Promise<ModelCatalog> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result: RemoteResult<ModelCatalog> = await this.ctx.remote.session.modelCatalog()
        if (!result.ok) throw result.error
        if (!isModelCatalog(result.value)) throw new TypeError('invalid model catalog response')
        return result.value
      } catch (error) {
        const transient = isTransientCatalogFailure(error)
        const superseded = generation !== this.catalogGeneration
        if (!transient || attempt >= 2 || superseded) {
          if (transient && !superseded) this.reportCatalogFailure(error, attempt)
          throw error
        }
        await wait(CATALOG_RETRY_DELAY_MS)
        if (generation !== this.catalogGeneration) throw error
      }
    }
  }

  /** Report an exhausted catalog read to the Host best effort; a dropped report never affects the read. */
  private reportCatalogFailure(error: unknown, attempt: number): void {
    this.catalogFailures += 1
    const code = catalogFailureCode(error) ?? 'unknown'
    const generation = connectionGeneration(this.ctx.get('connection'))
    this.ctx.logger('dsh-preset-kit').warn('model catalog load failed', {
      code,
      attempt,
      generation,
      failures: this.catalogFailures,
    })
    const body: Record<string, unknown> = {
      event: 'catalog-load-failed',
      code,
      attempt,
      generation,
      failures: this.catalogFailures,
      at: new Date().toISOString(),
    }
    postDiagnostic(body)
  }

  private loadPresetKit(): Promise<PresetKitSnapshotWire> {
    if (this.snapshotRequest !== undefined) return this.snapshotRequest
    const request = fetch('/dsh-preset-kit/snapshot', { credentials: 'same-origin' })
      .then((response) => {
        if (!response.ok) throw new Error(`preset-kit snapshot failed: HTTP ${response.status}`)
        return response.json() as Promise<unknown>
      })
      .then(parseSnapshot)
      .finally(() => {
        if (this.snapshotRequest === request) this.snapshotRequest = undefined
      })
    this.snapshotRequest = request
    return request
  }

  private invalidateCatalog(): void {
    this.catalogGeneration += 1
    this.catalog = undefined
    this.catalogRequest = undefined
  }

  private refreshCatalog(): void {
    this.invalidateCatalog()
    for (const directory of this.directories.values()) {
      void directory.load().catch((error: unknown) => {
        if (isTransientCatalogFailure(error)) return
        this.ctx.logger('dsh-preset-kit').warn('model catalog refresh failed', {
          error: errorMessage(error),
        })
      })
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelDirectories: ModelDirectoryResolver
  }
}
