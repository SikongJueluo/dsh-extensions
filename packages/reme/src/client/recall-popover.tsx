/** @module reme/client/recall-popover */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import type {
  SessionBinding,
  SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { Root, cn } from '@dsh-extensions/ui'
import {
  IconCloseOutlineRegular,
  IconContextInjectionOutlineRegular,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@dsh-extensions/ui/host'
import { MenuPanel } from '@dsh-extensions/ui/host/menu-panel'
import { placePanel, type PanelPlacement } from './placement'
import { attributeRecall, type RecallItem, type RecallView } from './recall-view'
import type { RecallT } from './messages'

/** Sessions face this component needs: a borrowed binding for one visible session. */
export interface SessionsLike {
  binding(sessionId: string): Pick<SessionBinding, 'eventSource'> | undefined
}

/** Slot props plus the injected translator and session service. */
export interface RecallPopoverProps {
  readonly sessionId: string
  readonly messageId: string
  readonly sessions: SessionsLike
  readonly t: RecallT
}

const TRIGGER_CLASS = cn(
  'dshx:inline-flex dshx:h-7 dshx:min-w-7 dshx:items-center dshx:justify-center dshx:gap-0.5',
  'dshx:rounded-[var(--dsw-radius-sm)] dshx:border-0 dshx:bg-transparent dshx:px-1',
  'dshx:text-[11px] dshx:font-medium dshx:tabular-nums dshx:text-fg-tertiary',
  'dshx:hover:bg-surface-hover dshx:hover:text-fg-secondary',
  'dshx:aria-expanded:bg-surface-hover dshx:aria-expanded:text-fg-secondary',
  'dshx:pointer-coarse:-my-2 dshx:pointer-coarse:h-11 dshx:pointer-coarse:w-11',
)

const MEASURED_SURFACE = {
  position: 'fixed',
  right: 'auto',
  bottom: 'auto',
  positionTryFallbacks: 'none',
} as CSSProperties

const ITEM_BODY_CLASS =
  'dshx:min-w-0 dshx:whitespace-pre-wrap dshx:break-words dshx:text-[12px] dshx:leading-5 dshx:text-fg-secondary'

/**
 * Whether a fragment keeps the collapsed body shorter than its full text.
 * @param text - the fragment body exactly as injected.
 * @returns true when the body needs an explicit expand control.
 */
function needsToggle(text: string): boolean {
  return Array.from(text).length > 240 || text.split('\n').length > 4
}

function useSessionWindow(
  sessions: SessionsLike,
  sessionId: string,
): SessionEventWindow | undefined {
  const source = useMemo(() => sessions.binding(sessionId)?.eventSource, [sessions, sessionId])
  const subscribe = useCallback(
    (listener: () => void) => source?.subscribe(listener) ?? (() => {}),
    [source],
  )
  const snapshot = useCallback(() => source?.getSnapshot(), [source])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

function SourceLine({ item }: { item: RecallItem }) {
  return (
    <div className="dshx:min-w-0 dshx:break-all dshx:font-mono dshx:text-[11px] dshx:leading-4 dshx:text-fg-tertiary">
      {`${item.path}:${String(item.startLine)}-${String(item.endLine)}`}
    </div>
  )
}

function ItemBody({ item, t }: { item: RecallItem; t: RecallT }) {
  const [expanded, setExpanded] = useState(false)
  const long = needsToggle(item.text)
  return (
    <article className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-1 dshx:rounded-[var(--dsw-radius-sm)] dshx:px-2 dshx:py-1.5 dshx:[&:not(:first-child)]:mt-1 dshx:[&:not(:first-child)]:border-t dshx:[&:not(:first-child)]:border-[var(--dsw-alias-border-l1)] dshx:[&:not(:first-child)]:pt-2.5">
      <SourceLine item={item} />
      <div className={cn(ITEM_BODY_CLASS, !expanded && long && 'dshx:line-clamp-4')}>
        {item.text}
      </div>
      {long ? (
        <button
          type="button"
          className="dshx:self-start dshx:cursor-pointer dshx:border-0 dshx:bg-transparent dshx:px-0 dshx:text-[11px] dshx:leading-4 dshx:text-fg-muted dshx:hover:text-fg-secondary"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((value) => !value)
          }}
        >
          {expanded ? t('collapse') : t('expand')}
        </button>
      ) : null}
    </article>
  )
}

/** Read-only card listing one turn's injected fragments or its verbatim block. */
export function RecallPanel({
  view,
  t,
  anchor,
  panelRef,
  placement,
  onClose,
  id,
}: {
  readonly view: Extract<RecallView, { kind: 'items' } | { kind: 'text' }>
  readonly t: RecallT
  readonly anchor: RefObject<HTMLElement | null>
  readonly panelRef?: RefObject<HTMLDivElement>
  readonly placement?: PanelPlacement
  readonly onClose: () => void
  readonly id: string
}) {
  const items = view.kind === 'items' ? view.items.length : undefined
  return (
    <MenuPanel
      anchor={anchor}
      ref={panelRef}
      tabIndex={-1}
      style={
        placement === undefined
          ? { visibility: 'hidden' }
          : { ...MEASURED_SURFACE, left: placement.left, top: placement.top }
      }
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
      header={
        <div className="dshx:flex dshx:items-start dshx:justify-between dshx:gap-2 dshx:px-2 dshx:pt-1 dshx:pb-2">
          <div className="dshx:flex dshx:min-w-0 dshx:flex-col">
            <span className="dshx:text-[13px] dshx:font-medium dshx:leading-5 dshx:text-fg">
              {t('title')}
            </span>
            <span className="dshx:text-[11px] dshx:leading-4 dshx:text-fg-tertiary">
              {items === undefined ? t('providedText') : t('providedItems', { count: items })}
            </span>
          </div>
          <button
            type="button"
            aria-label={t('close')}
            className="dshx:inline-flex dshx:h-7 dshx:w-7 dshx:shrink-0 dshx:cursor-pointer dshx:items-center dshx:justify-center dshx:rounded-[var(--dsw-radius-sm)] dshx:border-0 dshx:bg-transparent dshx:text-fg-tertiary dshx:hover:bg-surface-hover dshx:hover:text-fg-secondary dshx:focus-visible:outline-2"
            onClick={onClose}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
      }
    >
      <section
        id={id}
        aria-label={t('title')}
        className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-1"
      >
        {view.kind === 'items' ? (
          <div className="dshx:flex dshx:flex-col dshx:gap-1">
            {view.items.map((item) => (
              <ItemBody
                key={`${item.path}:${String(item.startLine)}-${String(item.endLine)}`}
                item={item}
                t={t}
              />
            ))}
          </div>
        ) : (
          <pre className="dshx:m-0 dshx:min-w-0 dshx:whitespace-pre-wrap dshx:break-words dshx:px-2 dshx:py-1 dshx:font-sans dshx:text-[12px] dshx:leading-5 dshx:text-fg-secondary">
            {view.text}
          </pre>
        )}
      </section>
    </MenuPanel>
  )
}

/**
 * Reply action for one finalized turn: hidden unless a recall was attributed to it.
 */
export function RecallPopover({ sessionId, messageId, sessions, t }: RecallPopoverProps) {
  const window = useSessionWindow(sessions, sessionId)
  const view = window === undefined ? undefined : attributeRecall(window, messageId)
  if (view === undefined || view.kind === 'none' || view.kind === 'unattributable') return null
  return <RecallTrigger key={sessionId} view={view} t={t} />
}

function RecallTrigger({
  view,
  t,
}: {
  readonly view: Extract<RecallView, { kind: 'items' } | { kind: 'text' }>
  readonly t: RecallT
}) {
  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<PanelPlacement>()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const focusedRef = useRef(false)
  const panelId = useId().replaceAll(':', '')
  const count = view.kind === 'items' ? view.items.length : undefined
  const label = count === undefined ? t('openText') : t('openItems', { count })
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])
  const track = useCallback(() => {
    const trigger = triggerRef.current
    const surface = panelRef.current
    if (trigger === null || surface === null) return
    const rect = trigger.getBoundingClientRect()
    const size = surface.getBoundingClientRect()
    const next = placePanel(
      { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      { width: size.width, height: size.height },
      { width: window.innerWidth, height: window.innerHeight },
    )
    setPlacement((current) =>
      current !== undefined && current.left === next.left && current.top === next.top
        ? current
        : next,
    )
  }, [])
  useLayoutEffect(() => {
    if (open) track()
  }, [open, track])
  useLayoutEffect(() => {
    if (!open || placement === undefined || focusedRef.current) return
    const dismiss = panelRef.current?.querySelector<HTMLButtonElement>('button')
    dismiss?.focus({ preventScroll: true })
    focusedRef.current = dismiss !== undefined
  }, [open, placement])
  useEffect(() => {
    if (!open) return undefined
    const surface = panelRef.current
    const observer = new ResizeObserver(track)
    if (surface !== null) observer.observe(surface)
    window.addEventListener('scroll', track, true)
    window.addEventListener('resize', track)
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', track, true)
      window.removeEventListener('resize', track)
    }
  }, [open, track])
  useDismissOnOutsidePointer(rootRef, open, () => {
    setOpen(false)
  })
  return (
    <Root className="dshx:inline-flex">
      <div ref={rootRef} className="dshx:inline-flex dshx:items-center">
        <Tooltip label={label} side="bottom">
          <button
            ref={triggerRef}
            type="button"
            className={TRIGGER_CLASS}
            aria-label={label}
            aria-expanded={open}
            aria-controls={open ? `dsh-reme-recall-${panelId}` : undefined}
            onClick={() => {
              setPlacement(undefined)
              focusedRef.current = false
              setOpen((value) => !value)
            }}
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              if (!open || event.key !== 'Escape') return
              event.preventDefault()
              close(true)
            }}
          >
            <IconContextInjectionOutlineRegular size={17} />
            {count === undefined ? null : <span>{count}</span>}
          </button>
        </Tooltip>
        {open ? (
          <RecallPanel
            view={view}
            t={t}
            anchor={triggerRef}
            panelRef={panelRef}
            placement={placement}
            id={`dsh-reme-recall-${panelId}`}
            onClose={() => {
              close(true)
            }}
          />
        ) : null}
      </div>
    </Root>
  )
}
