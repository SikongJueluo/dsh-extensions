/** @module client/model-select */

import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { cn } from '@dsh-extensions/ui'
import {
  IconChevronDownOutlineRegular,
  IconDataOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
  useDismissOnOutsidePointer,
} from '@dsh-extensions/ui/host'
import { CatalogLabel, ModelMenu, modelEffortLabel, type ModelLabelRenderer } from './model-menu.js'
import type { ModelDirectoryState, SnapshotStore } from './model-directory.js'
import type { ModelKey } from './locales.js'

interface ModelLabelOwner {
  readonly provider: Pick<ModelProviderGroup, 'id' | 'name'>
  readonly model: ModelCatalogModel
  readonly placement: 'trigger' | 'menu' | 'option'
  readonly selected: boolean
}

interface ModelMenuOwner {
  readonly locked: boolean
  readonly dismiss: () => void
  readonly reportFailure: (message: string) => void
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
      owner: ModelMenuOwner & {
        readonly openPane: (pane: { readonly key: string; readonly title: string }) => void
      }
    }
    'conversation.input.model.label': {
      kind: 'single'
      scope: 'session'
      inline: true
      owner: ModelLabelOwner
    }
    'conversation.input.model.pane': {
      kind: 'keyed'
      scope: 'session'
      owner: ModelMenuOwner
    }
  }
}

type ModelSelectProps = ModelSelectInjected &
  Pick<PropsRuntime<'conversation.input.model'>, 'locked'> &
  PropsLocale<'model'> &
  Omit<
    PropsRenderSlots<
      | 'conversation.input.model.label'
      | 'conversation.input.model.options'
      | 'conversation.input.model.pane'
    >,
    'SessionProvider'
  >

/**
 * Render the composer model seat: the trigger chip and, while open, the model menu.
 * @returns the seat, or nothing when the session cannot select a model.
 */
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
  const container = useSyncExternalStore(
    (listener) => overlayTarget.subscribe(listener),
    () => overlayTarget.getSnapshot(),
    () => null,
  )
  const [menu, setMenu] = useState<{ readonly visit: symbol } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const open = available && container !== null && menu !== null
  const busy = state.pending !== null
  const catalogFailure = state.failures.length > 0
  const actionError = state.error

  useEffect(() => {
    load()
  }, [load])

  useDismissOnOutsidePointer(
    rootRef,
    open,
    (next) => {
      if (!next) setMenu(null)
    },
    menuRef,
  )

  useEffect(() => {
    if (!open) return undefined
    const onFocusIn = (event: globalThis.FocusEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target) === true || menuRef.current?.contains(target) === true)
        return
      setMenu(null)
    }
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [open])

  const currentGroup = state.groups.find((group) => group.id === state.current?.provider)
  const currentModel = currentGroup?.models.find((model) => model.id === state.current?.model)
  const current =
    currentGroup === undefined || currentModel === undefined
      ? undefined
      : { group: currentGroup, model: currentModel }
  const modelName =
    current === undefined
      ? t(state.status === 'loading' ? 'trigger.loading' : 'trigger.fallback')
      : current.model.name
  const effortLabel =
    currentModel === undefined
      ? undefined
      : modelEffortLabel(
          currentModel.reasoning,
          state.current?.reasoningEffort ?? currentModel.reasoning?.defaultEffort,
          t,
        )
  const triggerLabel = effortLabel === undefined ? modelName : `${modelName} · ${effortLabel}`

  if (!available) return null

  const dismiss = (): void => {
    triggerRef.current?.focus({ preventScroll: true })
    setMenu(null)
  }

  const submit = (selection: ModelSelection): void => {
    const visit = menu?.visit
    triggerRef.current?.focus({ preventScroll: true })
    void select(selection).then(
      () => setMenu((currentMenu) => (currentMenu?.visit === visit ? null : currentMenu)),
      () => {},
    )
  }

  const renderModelLabel: ModelLabelRenderer = (group, model, placement, selected) => (
    <span data-provider-id={group.id} data-model-id={model.id}>
      {renderSlot(
        'conversation.input.model.label',
        { provider: { id: group.id, name: group.name }, model, placement, selected },
        {
          fallback: <CatalogLabel model={model} placement={placement} resolveText={resolveText} />,
        },
      )}
    </span>
  )

  const firstRow = (): HTMLElement | null =>
    menuRef.current?.querySelector<HTMLElement>(
      'button[role="menuitem"]:not(:disabled), button[role="menuitemradio"]:not(:disabled), button[role="switch"]:not(:disabled)',
    ) ?? null

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      dismiss()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const row = firstRow()
      if (row === null) return
      event.preventDefault()
      row.focus()
      return
    }
    if (event.key !== 'Tab') return
    if (event.shiftKey) {
      event.preventDefault()
      dismiss()
      return
    }
    const row = firstRow()
    if (row === null) return
    event.preventDefault()
    row.focus()
  }

  return (
    <div ref={rootRef} className="dsh-preset-model-root">
      <button
        ref={triggerRef}
        type="button"
        className="dsh-preset-model-trigger"
        disabled={locked || container === null}
        aria-busy={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${menuId}-menu` : undefined}
        aria-label={triggerLabel}
        title={triggerLabel}
        onKeyDown={onTriggerKeyDown}
        onClick={() => {
          if (open) {
            setMenu(null)
            return
          }
          setMenu({ visit: Symbol('dsh-preset-kit model menu') })
        }}
      >
        <IconDataOutlineRegular className="dsh-preset-model-trigger-icon" size={16} />
        <span className="dsh-preset-model-trigger-label">
          {current === undefined
            ? modelName
            : renderModelLabel(current.group, current.model, 'trigger', true)}
        </span>
        {effortLabel === undefined ? null : (
          <span className="dsh-preset-model-trigger-effort">{effortLabel}</span>
        )}
        {busy ? (
          <StateDot state="ongoing" />
        ) : (
          <IconChevronDownOutlineRegular
            className={cn(
              'dsh-preset-model-trigger-chevron',
              open && 'dsh-preset-model-trigger-chevron-open',
            )}
          />
        )}
        {actionError === null && !catalogFailure ? null : (
          <IconWarningOutlineRegular className="dsh-preset-model-trigger-warning" />
        )}
      </button>
      {open && container !== null && menu !== null ? (
        <ModelMenu
          anchor={triggerRef}
          container={container}
          menuId={menuId}
          menuRef={menuRef}
          state={state}
          locked={locked}
          t={t}
          renderSlot={renderSlot}
          renderModelLabel={renderModelLabel}
          onDismiss={dismiss}
          onSelect={submit}
        />
      ) : null}
      {open || actionError === null ? null : (
        <output className="dshx:sr-only">{t('error.action', { message: actionError })}</output>
      )}
    </div>
  )
}
