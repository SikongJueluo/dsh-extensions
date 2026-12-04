import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ClientLogger } from '@dsh-extensions/ui'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  ModelSectionContribution,
  ModelSectionRef,
  ModelSectionsService,
} from '../model-sections-types.js'

export interface ResolvedModelSection {
  readonly id: string
  readonly title: string
  readonly rows: readonly { group: ModelProviderGroup; model: ModelCatalogModel }[]
}

export class ModelSectionsRegistry implements ModelSectionsService {
  private readonly listeners = new Set<() => void>()
  private sections: readonly ModelSectionContribution[] = []

  constructor(private readonly logger: ClientLogger) {}

  readonly getSnapshot = () => this.sections

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  register(section: ModelSectionContribution): () => void {
    if (this.sections.some(({ id }) => id === section.id)) {
      throw new Error(`model section is already registered: ${section.id}`)
    }
    this.set([...this.sections, section])
    let active = true
    return () => {
      if (!active) return
      active = false
      this.set(this.sections.filter((entry) => entry !== section))
    }
  }

  reportFailure(section: ModelSectionContribution, error: unknown): void {
    this.logger.warn('model section load failed', { id: section.id, error })
  }

  private set(sections: readonly ModelSectionContribution[]): void {
    this.sections = sections
    for (const listener of this.listeners) listener()
  }
}

interface LoadedSections {
  readonly sections: readonly ModelSectionContribution[]
  readonly sessionId: string
  readonly refs: ReadonlyMap<ModelSectionContribution, readonly ModelSectionRef[]>
}

function observeSection(
  registry: ModelSectionsRegistry,
  section: ModelSectionContribution,
  sessionId: string,
  update: (section: ModelSectionContribution, refs: readonly ModelSectionRef[]) => void,
): () => void {
  let request: AbortController | undefined
  const reload = (): void => {
    request?.abort()
    request = new AbortController()
    const { signal } = request
    update(section, [])
    void (async () => {
      try {
        const refs = await section.load({ sessionId, signal })
        if (!signal.aborted) update(section, refs)
      } catch (error) {
        if (!signal.aborted) registry.reportFailure(section, error)
      }
    })()
  }
  const unsubscribe = section.subscribe?.(sessionId, reload)
  reload()
  return () => {
    unsubscribe?.()
    request?.abort()
  }
}

export function useModelSections(
  registry: ModelSectionsRegistry,
  sessionId: string,
  groups: readonly ModelProviderGroup[],
): readonly ResolvedModelSection[] {
  const sections = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  )
  const [loaded, setLoaded] = useState<LoadedSections>()

  useEffect(() => {
    const update = (section: ModelSectionContribution, refs: readonly ModelSectionRef[]): void => {
      setLoaded((previous) => {
        const entries =
          previous?.sections === sections && previous.sessionId === sessionId
            ? new Map(previous.refs)
            : new Map<ModelSectionContribution, readonly ModelSectionRef[]>()
        entries.set(section, refs)
        return { sections, sessionId, refs: entries }
      })
    }
    const stops = sections.map((section) => observeSection(registry, section, sessionId, update))
    return () => {
      for (const stop of stops) stop()
    }
  }, [registry, sections, sessionId])

  if (loaded?.sections !== sections || loaded.sessionId !== sessionId) return []
  const groupsById = new Map(groups.map((group) => [group.id, group]))
  return sections.flatMap((section) => {
    const rows = (loaded.refs.get(section) ?? []).flatMap((ref) => {
      const group = groupsById.get(ref.provider)
      const model = group?.models.find(({ id }) => id === ref.model)
      return group === undefined || model === undefined ? [] : [{ group, model }]
    })
    if (rows.length === 0) return []
    const title = typeof section.title === 'function' ? section.title() : section.title
    return [{ id: section.id, title, rows }]
  })
}
