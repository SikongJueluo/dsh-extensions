/** @module client/model-select */

import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { cn, ToastProvider, ToastViewport, useToastManager } from '@dsh-extensions/ui'
import {
  IconChevronDownOutlineRegular,
  IconCloseFillRegular,
  IconDataOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
  useDismissOnOutsidePointer,
} from '@dsh-extensions/ui/host'
import { CatalogLabel, ModelMenu, modelEffortLabel, type ModelLabelRenderer } from './model-menu.js'
import type { ModelDirectoryState, SnapshotStore } from './model-directory.js'
import type { ModelSectionsRegistry } from './model-sections.js'
import type { ModelKey } from './locales.js'

const CATALOG_ERROR_TOAST_MS = 8_000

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
  readonly inlineModelSections: true
}

export interface ModelSelectInjected {
  readonly available: boolean
  readonly overlayTarget: SnapshotStore<HTMLDivElement | null>
  readonly directory: SnapshotStore<ModelDirectoryState>
  readonly sessionId: string
  readonly modelSections: ModelSectionsRegistry
  readonly load: () => void
  readonly select: (selection: ModelSelection) => Promise<ModelSelection | undefined>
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
export function ModelSelect(props: ModelSelectProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  return (
    <ToastProvider key={props.sessionId} limit={3} timeout={6000}>
      <ModelSelectSeat {...props} menuOpen={menuOpen} setMenuOpen={setMenuOpen} />
    </ToastProvider>
  )
}

function ModelSelectSeat({
  locked,
  available,
  overlayTarget,
  directory,
  sessionId,
  modelSections,
  load,
  select,
  resolveText,
  t,
  renderSlot,
  menuOpen,
  setMenuOpen,
}: ModelSelectProps & { menuOpen: boolean; setMenuOpen: (open: boolean) => void }) {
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
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const { add, close, update } = useToastManager()
  const dismissedCatalogError = useRef<string | null>(null)
  const open = available && container !== null && menuOpen
  const busy = state.pending !== null
  const catalogError = state.failures
    .map((failure) => `${failure.name}: ${failure.message}`)
    .join('\n')
  const actionError = state.error

  useEffect(() => {
    if (catalogError === '') {
      close('catalog-error')
      dismissedCatalogError.current = null
      return
    }
    if (!open) {
      update('catalog-error', { title: t('toast.catalogError'), description: catalogError })
      return
    }
    if (dismissedCatalogError.current === catalogError) return
    dismissedCatalogError.current = null
    const signature = catalogError
    add({
      id: 'catalog-error',
      title: t('toast.catalogError'),
      description: signature,
      type: 'error',
      timeout: CATALOG_ERROR_TOAST_MS,
      actionProps: {
        children: t('toast.retry'),
        onClick: () => {
          close('catalog-error')
          load()
        },
      },
      onClose: () => {
        dismissedCatalogError.current = signature
      },
    })
  }, [add, catalogError, close, load, open, t, update])

  useEffect(() => {
    if (!available || actionError === null) return
    add({
      id: 'action-error',
      title: t('toast.actionError'),
      description: actionError,
      type: 'error',
    })
  }, [add, available, actionError, t])

  const reportFailure = (message: string): void => {
    add({
      id: 'option-error',
      title: t('toast.optionError'),
      description: message,
      type: 'error',
    })
  }

  useEffect(() => {
    load()
  }, [load])

  useDismissOnOutsidePointer(
    rootRef,
    open,
    (next) => {
      if (!next) setMenuOpen(false)
    },
    overlayRef,
  )

  useEffect(() => {
    if (!open) return undefined
    const onFocusIn = (event: globalThis.FocusEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (
        rootRef.current?.contains(target) === true ||
        overlayRef.current?.contains(target) === true
      )
        return
      setMenuOpen(false)
    }
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [open, setMenuOpen])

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
    setMenuOpen(false)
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
          setMenuOpen(!open)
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
        {actionError === null && catalogError === '' ? null : (
          <IconWarningOutlineRegular className="dsh-preset-model-trigger-warning" />
        )}
      </button>
      {container === null
        ? null
        : createPortal(
            <div ref={overlayRef}>
              <ToastViewport
                data-model-toast-viewport=""
                className="dshx:fixed dshx:inset-x-0 dshx:top-[var(--dsh-frame-overlay-top,0px)] dshx:z-[1050] dshx:mx-auto dshx:flex dshx:max-w-[440px] dshx:flex-col dshx:gap-2 dshx:p-4 dshx:pointer-coarse:p-3"
                aria-label={t('toast.aria')}
                closeLabel={t('toast.close')}
                closeIcon={<IconCloseFillRegular className="dshx:size-3.5" aria-hidden="true" />}
              />
              {open ? (
                <ModelMenu
                  anchor={triggerRef}
                  menuId={menuId}
                  menuRef={menuRef}
                  state={state}
                  getState={() => directory.getSnapshot()}
                  sessionId={sessionId}
                  modelSections={modelSections}
                  locked={locked}
                  select={select}
                  t={t}
                  renderSlot={renderSlot}
                  renderModelLabel={renderModelLabel}
                  reportFailure={reportFailure}
                  onDismiss={dismiss}
                />
              ) : null}
            </div>,
            container,
          )}
    </div>
  )
}
