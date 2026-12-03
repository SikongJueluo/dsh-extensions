import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Popover } from '@base-ui/react/popover'
import { ArrowLeft, Check, ChevronDown, ChevronRight, Database, TriangleAlert } from 'lucide-react'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Alert, Root, Spinner } from '@dsh-extensions/ui'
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
  readonly overlayTarget: SnapshotStore<HTMLDivElement | null>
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

type Pane = 'root' | 'model' | 'effort'

type OpenMenu = { visit: symbol; pane: Pane }

const MENU_ROW = 'dsh-preset-model-row'

export function ModelSelect({
  locked,
  available,
  overlayTarget,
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
  const [menu, setMenu] = useState<OpenMenu | null>(null)
  const pane = menu?.pane
  const [slotError, setSlotError] = useState<string | null>(null)
  const container = useSyncExternalStore(
    (listener) => overlayTarget.subscribe(listener),
    () => overlayTarget.getSnapshot(),
    () => null,
  )
  const [trigger, setTrigger] = useState<HTMLElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const modelRef = useRef<HTMLButtonElement>(null)
  const effortRef = useRef<HTMLButtonElement>(null)
  const previousPane = useRef<Pane | undefined>(undefined)
  const open = available && container !== null && menu !== null

  useEffect(() => {
    load()
  }, [load])

  const selectedGroup = state.groups.find((group) => group.id === state.current?.provider)
  const selectedModel = selectedGroup?.models.find((model) => model.id === state.current?.model)
  const reasoning = selectedModel?.reasoning
  if (menu?.pane === 'effort' && !reasoning?.efforts.length) {
    setMenu({ ...menu, pane: 'root' })
  }

  useLayoutEffect(() => {
    const previous = previousPane.current
    previousPane.current = pane
    if (!open) return
    if (pane === 'root') {
      if (previous === 'effort') (effortRef.current ?? modelRef.current)?.focus()
      else if (previous === 'model') modelRef.current?.focus()
    } else {
      const panel = menuRef.current
      const checked = panel?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]:not(:disabled)',
      )
      const first = panel?.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)')
      const backButton = panel?.querySelector<HTMLButtonElement>('button')
      ;(checked ?? first ?? backButton)?.focus()
    }
  }, [open, pane])

  if (!available) return null

  const selectedEffort = state.current?.reasoningEffort ?? reasoning?.defaultEffort
  const effortLabel = reasoning?.efforts.length
    ? (reasoning.efforts.find((effort) => effort.id === selectedEffort)?.name ??
      selectedEffort ??
      t('effort.providerDefault'))
    : undefined
  const modelName =
    selectedModel?.name ?? t(state.status === 'loading' ? 'trigger.loading' : 'trigger.fallback')
  const triggerLabel = effortLabel === undefined ? modelName : `${modelName} · ${effortLabel}`
  const busy = state.status === 'selecting'
  const actionError = slotError ?? state.error
  const catalogFailure = state.failures.length > 0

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
        <span className="dsh-preset-model-badged-name">
          <span className="dshx:shrink-0 dshx:text-xs dshx:text-fg-muted">
            {resolveText(model.badge.text)}
          </span>
          <span className="dshx:min-w-0 dshx:truncate">{model.name}</span>
        </span>
      )
    return renderSlot(
      'conversation.input.model.label',
      { provider: { id: group.id, name: group.name }, model, placement, selected },
      { fallback },
    )
  }

  function currentLabel(placement: 'trigger' | 'menu') {
    return selectedGroup !== undefined && selectedModel !== undefined
      ? renderModelLabel(selectedGroup, selectedModel, placement, true)
      : modelName
  }

  function runSelection(selection: ModelSelection) {
    const visit = menu?.visit
    setSlotError(null)
    void select(selection).then(
      () => setMenu((current) => (current?.visit === visit ? null : current)),
      () => {},
    )
  }

  function dismissOptions() {
    trigger?.focus({ preventScroll: true })
    setMenu(null)
  }

  function pickModel(group: ModelProviderGroup, model: ModelCatalogModel) {
    const sameRoute = state.current?.provider === group.id && state.current.model === model.id
    const effort = sameRoute ? selectedEffort : model.reasoning?.defaultEffort
    runSelection({
      provider: group.id,
      model: model.id,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    })
  }

  function pickEffort(effort: string | undefined) {
    if (state.current === null) return
    const { provider, model } = state.current
    runSelection({ provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
  }

  function showPane(next: Pane) {
    setMenu((current) => (current === null ? null : { ...current, pane: next }))
  }

  return (
    <Root className="dshx:min-w-0">
      <Popover.Root
        open={open}
        onOpenChange={(next, details) => {
          if (!next && details.reason === 'escape-key' && pane !== 'root') {
            details.cancel()
            showPane('root')
            return
          }
          setMenu(next ? { visit: Symbol('model menu'), pane: 'root' } : null)
        }}
      >
        <Popover.Trigger
          ref={setTrigger}
          type="button"
          className="dsh-preset-model-trigger"
          disabled={locked || container === null}
          aria-busy={busy}
          aria-haspopup="menu"
          aria-label={triggerLabel}
          title={triggerLabel}
        >
          <Database aria-hidden="true" size={16} className="dsh-preset-model-icon" />
          <span className="dsh-preset-model-text dshx:min-w-0 dshx:truncate">
            {currentLabel('trigger')}
          </span>
          {effortLabel === undefined ? null : (
            <span className="dsh-preset-model-text dsh-preset-model-effort">{effortLabel}</span>
          )}
          {busy ? (
            <Spinner className="dshx:size-3.5 dshx:shrink-0" />
          ) : (
            <ChevronDown aria-hidden="true" size={12} className="dshx:shrink-0" />
          )}
          {actionError !== null || catalogFailure ? (
            <TriangleAlert
              aria-hidden="true"
              size={14}
              className="dshx:shrink-0 dshx:text-danger"
            />
          ) : null}
        </Popover.Trigger>
        {container === null ? null : (
          <Popover.Portal container={container}>
            <Popover.Positioner
              positionMethod="fixed"
              side="top"
              align="end"
              sideOffset={8}
              collisionPadding={12}
              collisionBoundary={[]}
              className="dshx:z-[100]"
            >
              <Popover.Popup
                ref={menuRef}
                role="menu"
                aria-label={t('menu.aria')}
                className="dsh-preset-model-menu"
                onKeyDown={moveMenuFocus}
              >
                {pane === 'root' ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      ref={modelRef}
                      disabled={locked}
                      className={MENU_ROW}
                      onClick={() => showPane('model')}
                    >
                      <span>{t('menu.model')}</span>
                      <span className="dsh-preset-model-value">{currentLabel('menu')}</span>
                      <ChevronRight aria-hidden="true" size={14} />
                    </button>
                    {effortLabel === undefined ? null : (
                      <button
                        type="button"
                        role="menuitem"
                        ref={effortRef}
                        disabled={locked}
                        className={MENU_ROW}
                        onClick={() => showPane('effort')}
                      >
                        <span>{t('menu.effort')}</span>
                        <span className="dsh-preset-model-value">{effortLabel}</span>
                        <ChevronRight aria-hidden="true" size={14} />
                      </button>
                    )}
                    <div role="presentation" className="dsh-preset-model-options">
                      {renderSlot('conversation.input.model.options', {
                        locked: locked || busy,
                        dismiss: dismissOptions,
                        reportFailure: setSlotError,
                      })}
                    </div>
                  </>
                ) : pane === undefined ? null : (
                  <button
                    type="button"
                    role="menuitem"
                    className={MENU_ROW}
                    onClick={() => showPane('root')}
                  >
                    <ArrowLeft aria-hidden="true" size={14} />
                    {t('menu.back', { pane: t(pane === 'model' ? 'menu.model' : 'menu.effort') })}
                  </button>
                )}
                {pane === 'model' ? (
                  <>
                    {state.groups.map((group) => (
                      <fieldset key={group.id} className="dshx:m-0 dshx:min-w-0 dshx:p-0">
                        <legend className="dshx:px-2 dshx:pt-2 dshx:text-xs dshx:text-fg-muted">
                          {group.name}
                        </legend>
                        {group.models.map((model) => {
                          const checked =
                            state.current?.provider === group.id && state.current.model === model.id
                          return (
                            <Choice
                              key={model.id}
                              checked={checked}
                              disabled={locked || busy}
                              onClick={() => pickModel(group, model)}
                            >
                              {renderModelLabel(group, model, 'option', checked)}
                            </Choice>
                          )
                        })}
                      </fieldset>
                    ))}
                    {state.groups.every((group) => group.models.length === 0) &&
                    state.status === 'ready' ? (
                      <output className="dshx:block dshx:p-2 dshx:text-fg-muted">
                        {t('empty.models')}
                      </output>
                    ) : null}
                  </>
                ) : null}
                {pane === 'effort' && reasoning?.efforts.length ? (
                  <>
                    {reasoning.defaultEffort === undefined ? (
                      <Choice
                        checked={selectedEffort === undefined}
                        disabled={locked || busy}
                        onClick={() => pickEffort(undefined)}
                      >
                        {t('effort.providerDefault')}
                      </Choice>
                    ) : null}
                    {reasoning.efforts.map((effort) => (
                      <Choice
                        key={effort.id}
                        checked={effort.id === selectedEffort}
                        disabled={locked || busy}
                        onClick={() => pickEffort(effort.id)}
                      >
                        {effort.name}
                      </Choice>
                    ))}
                  </>
                ) : null}
                {state.status === 'loading' ? (
                  <output className="dshx:block dshx:p-2">{t('status.loading')}</output>
                ) : null}
                {state.failures.map((failure) => (
                  <Alert key={failure.id} variant="error" className="dshx:wrap-anywhere">
                    {t('option.loadError', { message: `${failure.name}: ${failure.message}` })}
                  </Alert>
                ))}
                {actionError === null ? null : (
                  <Alert variant="error" className="dshx:wrap-anywhere">
                    {t('error.action', { message: actionError })}
                  </Alert>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        )}
      </Popover.Root>
      {!open && actionError !== null ? (
        <output className="dshx:sr-only">{t('error.action', { message: actionError })}</output>
      ) : null}
    </Root>
  )
}

function Choice({
  checked,
  disabled,
  onClick,
  children,
}: {
  checked: boolean
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      className={MENU_ROW}
      onClick={onClick}
    >
      <span className="dshx:min-w-0 dshx:flex-1 dshx:truncate">{children}</span>
      {checked ? <Check aria-hidden="true" size={14} /> : null}
    </button>
  )
}

function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
  const { key, currentTarget } = event
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
  const buttons = Array.from(
    currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
  )
  if (buttons.length === 0) return
  const index = buttons.findIndex((button) => button === currentTarget.ownerDocument.activeElement)
  const next =
    key === 'Home' || (key === 'ArrowDown' && index < 0)
      ? 0
      : key === 'End' || index < 0
        ? buttons.length - 1
        : (index + (key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
  event.preventDefault()
  event.stopPropagation()
  buttons[next]?.focus()
}
