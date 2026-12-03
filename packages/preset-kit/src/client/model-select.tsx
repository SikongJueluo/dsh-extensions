import { useEffect, useState, useSyncExternalStore } from 'react'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Alert, Root, Select, type SelectGroup } from '@dsh-extensions/ui'
import type { ModelDirectoryState, SnapshotStore } from './model-directory.js'
import type { ModelKey } from './locales.js'

interface ModelLabelOwner {
  readonly provider: Pick<ModelProviderGroup, 'id' | 'name'>
  readonly model: ModelCatalogModel
  readonly placement: 'trigger' | 'menu' | 'option'
  readonly selected: boolean
}

export interface ModelSelectInjected {
  readonly available: boolean
  readonly directory: SnapshotStore<ModelDirectoryState>
  readonly load: () => void
  readonly select: (selection: ModelSelection) => Promise<void>
  readonly resolveText: (text: NonNullable<ModelCatalogModel['badge']>['text']) => string
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    model: ModelKey
  }

  interface SlotMap {
    'conversation.input.model.options': {
      kind: 'list'
      scope: 'session'
      owner: {
        readonly locked: boolean
        readonly dismiss: () => void
        readonly reportFailure: (message: string) => void
      }
    }
    'conversation.input.model.label': {
      kind: 'single'
      scope: 'session'
      inline: true
      owner: ModelLabelOwner
    }
  }
}

type ModelSelectProps = ModelSelectInjected &
  Pick<PropsRuntime<'conversation.input.model'>, 'locked'> &
  PropsLocale<'model'> &
  Omit<
    PropsRenderSlots<'conversation.input.model.label' | 'conversation.input.model.options'>,
    'SessionProvider'
  >

const PROVIDER_DEFAULT = '__provider_default__'

export function ModelSelect({
  locked,
  available,
  directory,
  load,
  select,
  resolveText,
  t,
  renderSlot,
}: ModelSelectProps) {
  const state = useSyncExternalStore(
    (listener) => directory.subscribe(listener),
    () => directory.getSnapshot(),
    () => directory.getSnapshot(),
  )
  const [slotError, setSlotError] = useState<string | null>(null)
  const [menuGeneration, setMenuGeneration] = useState(0)

  useEffect(() => {
    load()
  }, [load])

  if (!available) return null

  const selectedGroup = state.groups.find((group) => group.id === state.current?.provider)
  const selectedModel = selectedGroup?.models.find((model) => model.id === state.current?.model)
  const selectedEffort =
    state.current?.reasoningEffort ?? selectedModel?.reasoning?.defaultEffort ?? PROVIDER_DEFAULT
  const busy = locked || state.status === 'selecting'
  const modelGroups: SelectGroup[] = state.groups.map((group) => ({
    id: group.id,
    label: group.name,
    options: group.models.map((model) => ({
      value: `${group.id}/${model.id}`,
      label: renderModelLabel(
        group,
        model,
        'option',
        state.current?.provider === group.id && state.current.model === model.id,
      ),
    })),
  }))
  const effortOptions = [
    ...(selectedModel?.reasoning?.defaultEffort === undefined
      ? [{ value: PROVIDER_DEFAULT, label: t('effort.providerDefault') }]
      : []),
    ...(selectedModel?.reasoning?.efforts ?? []).map((effort) => ({
      value: effort.id,
      label: effort.name,
    })),
  ]

  function renderModelLabel(
    group: ModelProviderGroup,
    model: ModelCatalogModel,
    placement: ModelLabelOwner['placement'],
    selected: boolean,
  ) {
    const fallback =
      model.badge === undefined ? (
        model.name
      ) : (
        <span className="dshx:inline-flex dshx:items-center dshx:gap-1">
          <span className="dshx:text-xs dshx:text-fg-muted">{resolveText(model.badge.text)}</span>
          <span>{model.name}</span>
        </span>
      )
    return renderSlot(
      'conversation.input.model.label',
      { provider: { id: group.id, name: group.name }, model, placement, selected },
      { fallback },
    )
  }

  function pickModel(value: string) {
    for (const group of state.groups) {
      for (const model of group.models) {
        if (`${group.id}/${model.id}` !== value) continue
        const sameRoute = state.current?.provider === group.id && state.current.model === model.id
        const reasoningEffort = sameRoute
          ? (state.current?.reasoningEffort ?? model.reasoning?.defaultEffort)
          : model.reasoning?.defaultEffort
        void select({
          provider: group.id,
          model: model.id,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        }).catch(() => {})
        return
      }
    }
  }

  function pickEffort(value: string) {
    if (state.current === null) return
    void select({
      provider: state.current.provider,
      model: state.current.model,
      ...(value === PROVIDER_DEFAULT ? {} : { reasoningEffort: value }),
    }).catch(() => {})
  }

  return (
    <Root className="dshx:flex dshx:min-w-0 dshx:max-w-[min(360px,72vw)] dshx:items-center dshx:gap-1">
      <Select
        key={`model-${menuGeneration}`}
        value={selectedModel === undefined ? '' : `${selectedGroup?.id}/${selectedModel.id}`}
        onValueChange={pickModel}
        groups={modelGroups}
        placeholder={
          selectedModel?.name ??
          (state.current === null
            ? t(state.status === 'loading' ? 'trigger.loading' : 'trigger.fallback')
            : `${state.current.provider}/${state.current.model}`)
        }
        aria-label={t('menu.model')}
        variant="ghost"
        disabled={busy}
        className="dshx:min-w-0 dshx:flex-1"
      />
      {selectedModel?.reasoning?.efforts.length ? (
        <Select
          key={`effort-${menuGeneration}`}
          value={selectedEffort}
          onValueChange={pickEffort}
          options={effortOptions}
          aria-label={t('menu.effort')}
          variant="ghost"
          disabled={busy}
          className="dshx:max-w-[min(132px,32vw)]"
        />
      ) : null}
      {state.status === 'loading' ? (
        <output className="dshx:sr-only" aria-live="polite">
          {t('status.loading')}
        </output>
      ) : null}
      {state.failures.map((failure) => (
        <Alert key={failure.id} variant="error" className="dshx:max-w-[min(320px,80vw)]">
          {t('option.loadError', { message: `${failure.name}: ${failure.message}` })}
        </Alert>
      ))}
      {state.error !== null || slotError !== null ? (
        <Alert variant="error" className="dshx:max-w-[min(320px,80vw)]">
          {t('error.action', { message: slotError ?? state.error })}
        </Alert>
      ) : null}
      {renderSlot('conversation.input.model.options', {
        locked: busy,
        dismiss: () => setMenuGeneration((value) => value + 1),
        reportFailure: setSlotError,
      })}
    </Root>
  )
}
