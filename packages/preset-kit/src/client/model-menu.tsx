/** @module client/model-menu */

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { Alert, Root } from '@dsh-extensions/ui'
import { AnchoredSurface } from '@dsh-extensions/ui/host/anchored-surface'
import {
  IconCheckOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseFillRegular,
  Input,
  MenuGroup,
  observeStickyMenuGroups,
  rankByName,
  StateDot,
  Tag,
} from '@dsh-extensions/ui/host'
import type { ModelDirectoryState } from './model-directory.js'
import { useModelSections, type ModelSectionsRegistry } from './model-sections.js'

/** Locale lookup of the `model` namespace. */
export type ModelMenuTranslate = PropsLocale<'model'>['t']

type ModelSlotRender = PropsRenderSlots<
  | 'conversation.input.model.label'
  | 'conversation.input.model.options'
  | 'conversation.input.model.pane'
>['renderSlot']

/** Placement-aware model label, delegated to the inline label slot. */
export type ModelLabelRenderer = (
  group: ModelProviderGroup,
  model: ModelCatalogModel,
  placement: 'trigger' | 'menu' | 'option',
  selected: boolean,
) => ReactNode

/** Which card the menu shows: the root rows, a drilled list, or one keyed pane. */
type ModelMenuPane =
  | { readonly kind: 'root' }
  | { readonly kind: 'model' }
  | { readonly kind: 'effort' }
  | { readonly kind: 'detail'; readonly key: string; readonly title: string }

interface ModelRow {
  readonly group: ModelProviderGroup
  readonly model: ModelCatalogModel
  readonly providerLabel?: string
  readonly tooltip?: string
}

interface MenuBlock {
  readonly key: string
  readonly label: string
  readonly rows: readonly ModelRow[]
}

/** Full props of the composer model menu. */
export interface ModelMenuProps {
  anchor: RefObject<HTMLElement | null>
  container: HTMLElement
  menuId: string
  menuRef: RefObject<HTMLDivElement>
  state: ModelDirectoryState
  getState: () => ModelDirectoryState
  sessionId: string
  modelSections: ModelSectionsRegistry
  locked: boolean
  select: (selection: ModelSelection) => Promise<ModelSelection | undefined>
  t: ModelMenuTranslate
  renderSlot: ModelSlotRender
  renderModelLabel: ModelLabelRenderer
  onDismiss: () => void
}

const MENU_ROWS =
  'button[role="menuitem"]:not(:disabled), button[role="menuitemradio"]:not(:disabled), button[role="switch"]:not(:disabled)'
const ROW_ROLES = new Set(['menuitem', 'menuitemradio', 'switch'])

function modelRowKey(blockKey: string, row: ModelRow): string {
  return JSON.stringify([blockKey, row.group.id, row.model.id])
}

/**
 * Report whether the primary pointer is coarse, where search keeps its soft keyboard down.
 * @returns true on touch-first devices.
 */
function coarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  )
}

/**
 * Resolve the caption of the current reasoning effort.
 * @param reasoning - reasoning metadata of the selected model, when it advertises any.
 * @param effort - the effective effort id, already including the provider default.
 * @param t - locale lookup for the provider-default caption.
 * @returns the advertised effort name, the provider-default caption, or undefined without metadata.
 */
export function modelEffortLabel(
  reasoning: ModelCatalogModel['reasoning'],
  effort: string | undefined,
  t: ModelMenuTranslate,
): string | undefined {
  if (reasoning === undefined) return undefined
  return (
    reasoning.efforts.find((level) => level.id === effort)?.name ??
    effort ??
    t('effort.providerDefault')
  )
}

/**
 * Filter provider groups for a search query, hiding empty groups.
 * @param groups - the session's visible catalog groups in source order.
 * @param rawQuery - text typed in the search field; blank keeps the catalog order.
 * @returns the groups that still hold matches, ranked per group by name and id.
 */
function filterModelGroups(
  groups: readonly ModelProviderGroup[],
  rawQuery: string,
): readonly ModelProviderGroup[] {
  const query = rawQuery.trim()
  if (query === '') return groups
  const needle = query.toLowerCase()
  const filtered: ModelProviderGroup[] = []
  for (const group of groups) {
    if (group.name.toLowerCase().includes(needle)) {
      filtered.push(group)
      continue
    }
    const ranked = rankByName(
      group.models.map((model) => ({ model, name: model.name, label: model.id })),
      query,
    ).map((entry) => entry.model)
    const matched = new Set(ranked.map((model) => model.id))
    const described = group.models.filter(
      (model) =>
        !matched.has(model.id) && model.description?.toLowerCase().includes(needle) === true,
    )
    const models = [...ranked, ...described]
    if (models.length > 0) filtered.push({ id: group.id, name: group.name, models })
  }
  return filtered
}

/**
 * Move the keyboard to the next enabled menu row.
 * @param card - the open card, when mounted.
 * @param offset - one step forward or backward.
 */
function moveRowFocus(card: HTMLElement | null, offset: number): void {
  const rows = Array.from(card?.querySelectorAll<HTMLButtonElement>(MENU_ROWS) ?? [])
  if (rows.length === 0) return
  const focused = document.activeElement
  const index = focused instanceof HTMLButtonElement ? rows.indexOf(focused) : -1
  const next =
    index === -1 ? (offset > 0 ? 0 : rows.length - 1) : (index + offset + rows.length) % rows.length
  rows[next]?.focus()
}

/**
 * Focus the row a pane switch hands the keyboard to.
 * @param elements - the open card, its scrolling body, and the search field.
 * @param pane - the pane now shown.
 * @param previous - the pane that handed over the keyboard.
 * @param searchable - whether the model pane shows a search field.
 */
function focusPane(
  elements: {
    readonly card: HTMLDivElement | null
    readonly body: HTMLDivElement | null
    readonly search: HTMLInputElement | null
  },
  pane: ModelMenuPane,
  previous: ModelMenuPane,
  searchable: boolean,
): void {
  const { card, body, search } = elements
  const focusValueInUse = (): void => {
    const checked = card?.querySelector<HTMLButtonElement>(
      '[role="menuitemradio"][aria-checked="true"]:not(:disabled)',
    )
    ;(checked ?? card?.querySelector<HTMLButtonElement>(MENU_ROWS) ?? card)?.focus()
  }
  if (pane.kind === 'detail') {
    ;(
      body?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? card
    )?.focus()
    return
  }
  if (pane.kind === 'root') {
    const selector = previous.kind === 'detail' ? 'data-model-menu-pane' : 'data-model-menu-cell'
    const value = previous.kind === 'detail' ? previous.key : previous.kind
    const rows = Array.from(card?.querySelectorAll<HTMLElement>(`[${selector}]`) ?? [])
    const target = rows.find((element) => element.getAttribute(selector) === value)
    ;(target ?? card?.querySelector<HTMLElement>(MENU_ROWS) ?? card)?.focus()
    return
  }
  if (pane.kind === 'effort' && previous.kind === 'model') {
    focusValueInUse()
    return
  }
  if (previous.kind !== 'root') return
  if (pane.kind === 'model' && searchable && !coarsePointer()) {
    search?.focus()
    return
  }
  focusValueInUse()
}

/**
 * Keep section rows identifiable across providers even when their display names match.
 * @param rows - section rows in contribution order.
 * @returns rows with a full route tooltip and visible provider labels for repeated names.
 */
function disambiguateRows(
  rows: readonly { group: ModelProviderGroup; model: ModelCatalogModel }[],
): readonly ModelRow[] {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.model.name, (counts.get(row.model.name) ?? 0) + 1)
  return rows.map((row) => ({
    ...row,
    tooltip: `${row.group.id}/${row.model.id}`,
    ...(counts.get(row.model.name) === 1 ? {} : { providerLabel: row.group.name }),
  }))
}

/**
 * Render the composer model seat's dropdown card into the shell overlay.
 * @returns the portaled four-pane card.
 */
export function ModelMenu({
  anchor,
  container,
  menuId,
  menuRef,
  state,
  getState,
  sessionId,
  modelSections,
  locked,
  select,
  t,
  renderSlot,
  renderModelLabel,
  onDismiss,
}: ModelMenuProps) {
  const [pane, setPane] = useState<ModelMenuPane>({ kind: 'root' })
  const [query, setQuery] = useState('')
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const [slotError, setSlotError] = useState<string | null>(null)
  const previousPane = useRef<ModelMenuPane>({ kind: 'root' })
  const bodyRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])
  const mounted = useRef(true)

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const busy = state.pending !== null
  const currentGroup = state.groups.find((group) => group.id === state.current?.provider)
  const currentModel = currentGroup?.models.find((model) => model.id === state.current?.model)
  const current =
    currentGroup === undefined || currentModel === undefined
      ? undefined
      : { group: currentGroup, model: currentModel }
  const reasoning = currentModel?.reasoning
  const effectiveEffort = state.current?.reasoningEffort ?? reasoning?.defaultEffort
  const effortLabel =
    current === undefined ? undefined : modelEffortLabel(reasoning, effectiveEffort, t)
  const effortChoices: readonly { key: string; effort: string | undefined; label: string }[] =
    reasoning === undefined
      ? []
      : [
          ...(reasoning.defaultEffort === undefined
            ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
            : []),
          ...reasoning.efforts.map((level) => ({
            key: `effort:${level.id}`,
            effort: level.id,
            label: level.name,
          })),
        ]
  const modelCount = state.groups.reduce((total, group) => total + group.models.length, 0)
  const showSearch = modelCount > 4
  const filteredGroups = useMemo(
    () => filterModelGroups(state.groups, showSearch ? query : ''),
    [state.groups, query, showSearch],
  )
  const sections = useModelSections(modelSections, sessionId, state.groups)
  const searchActive = showSearch && query.trim() !== ''
  const blocks: readonly MenuBlock[] = [
    ...(searchActive
      ? []
      : sections.map((section) => ({
          key: `section:${section.id}`,
          label: section.title,
          rows: disambiguateRows(section.rows),
        }))),
    ...filteredGroups.map((group) => ({
      key: `group:${group.id}`,
      label: group.name,
      rows: group.models.map((model) => ({ group, model })),
    })),
  ]
  const rows = blocks.flatMap((block) =>
    block.rows.map((row) => ({ ...row, key: modelRowKey(block.key, row) })),
  )
  const rowOffsets = new Map<string, number>()
  let rowOffset = 0
  for (const block of blocks) {
    rowOffsets.set(block.key, rowOffset)
    rowOffset += block.rows.length
  }
  const currentIndex = rows.findIndex(
    (row) => row.group.id === state.current?.provider && row.model.id === state.current?.model,
  )
  let activeIndex = -1
  if (highlighted !== null) activeIndex = rows.findIndex((row) => row.key === highlighted)
  else if (rows.length > 0) activeIndex = searchActive ? 0 : Math.max(0, currentIndex)
  const modelsId = `${menuId}-models`
  const searching = pane.kind === 'model' && showSearch
  const blocksKey = blocks
    .map((block) => `${block.key}/${block.label}/${String(block.rows.length)}`)
    .join('|')

  useEffect(() => {
    const body = bodyRef.current
    if (body === null || pane.kind !== 'model' || blocksKey === '') return undefined
    return observeStickyMenuGroups(body)
  }, [pane, blocksKey])

  useEffect(() => {
    if (pane.kind !== 'model' || (highlighted === null && !searchActive) || activeIndex < 0) return
    optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [pane, highlighted, searchActive, activeIndex])

  useLayoutEffect(() => {
    const previous = previousPane.current
    previousPane.current = pane
    if (previous.kind === pane.kind) return
    focusPane(
      { card: menuRef.current, body: bodyRef.current, search: searchRef.current },
      pane,
      previous,
      showSearch,
    )
  }, [pane, showSearch, menuRef])

  if (pane.kind === 'effort' && reasoning === undefined) setPane({ kind: 'root' })

  const clearQuery = (): void => {
    setQuery('')
    setHighlighted(null)
    searchRef.current?.focus()
  }

  const drill = (kind: 'model' | 'effort'): void => {
    setQuery('')
    setHighlighted(null)
    setPane({ kind })
  }

  const back = (): void => {
    setPane({ kind: 'root' })
  }

  const openPane = (request: { readonly key: string; readonly title: string }): void => {
    setSlotError(null)
    setPane({ kind: 'detail', key: request.key, title: request.title })
  }

  const settleModelSelection = (effective: ModelSelection | undefined): void => {
    if (!mounted.current || effective === undefined) return
    const groups = getState().groups
    const group = groups.find((entry) => entry.id === effective.provider)
    const model = group?.models.find((entry) => entry.id === effective.model)
    if (model?.reasoning !== undefined && model.reasoning.efforts.length > 0) {
      setQuery('')
      setHighlighted(null)
      setPane({ kind: 'effort' })
      return
    }
    onDismiss()
  }

  const chooseModel = (group: ModelProviderGroup, model: ModelCatalogModel): void => {
    if (locked || busy) return
    const sameRoute = state.current?.provider === group.id && state.current.model === model.id
    const effort = sameRoute ? effectiveEffort : model.reasoning?.defaultEffort
    void select({
      provider: group.id,
      model: model.id,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }).then(settleModelSelection, () => {})
  }

  const chooseEffort = (effort: string | undefined): void => {
    if (locked || busy || state.current === null) return
    void select({
      provider: state.current.provider,
      model: state.current.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }).then(
      (effective) => {
        if (mounted.current && effective !== undefined) onDismiss()
        return undefined
      },
      () => {},
    )
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (event.repeat) return
      if (searching && query !== '') {
        clearQuery()
        return
      }
      if (pane.kind === 'root') onDismiss()
      else back()
      return
    }
    if (pane.kind === 'detail') return
    if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault()
      if (pane.kind === 'root') onDismiss()
      else back()
      return
    }
    if (searching && event.target instanceof HTMLInputElement) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (busy || rows.length === 0) return
        const step = event.key === 'ArrowDown' ? 1 : -1
        const next =
          activeIndex === -1
            ? step > 0
              ? 0
              : rows.length - 1
            : (activeIndex + step + rows.length) % rows.length
        setHighlighted(rows[next]?.key ?? null)
        searchRef.current?.focus()
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const target = rows[activeIndex]
        if (target === undefined) return
        event.preventDefault()
        chooseModel(target.group, target.model)
        return
      }
    }
    if (event.key === 'Tab') {
      const focused = document.activeElement
      if (
        focused instanceof HTMLButtonElement &&
        ROW_ROLES.has(focused.getAttribute('role') ?? '')
      ) {
        event.preventDefault()
        focused.click()
      }
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveRowFocus(menuRef.current, event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const owner = {
    locked: locked || busy,
    dismiss: onDismiss,
    reportFailure: setSlotError,
    inlineModelSections: true as const,
  }
  const backLabel = t('menu.back', {
    pane:
      pane.kind === 'detail'
        ? pane.title
        : t(pane.kind === 'effort' ? 'menu.effort' : 'menu.model'),
  })

  return createPortal(
    <AnchoredSurface
      ref={menuRef}
      anchor={anchor}
      align="end"
      className="dsh-preset-model-menu"
      id={`${menuId}-menu`}
      role={pane.kind === 'model' || pane.kind === 'detail' ? 'group' : 'menu'}
      tabIndex={-1}
      aria-label={pane.kind === 'detail' ? pane.title : t('menu.aria')}
      aria-busy={state.status === 'loading' || busy}
      onKeyDown={onKeyDown}
    >
      <div className="dsh-preset-model-header">
        {pane.kind === 'root' ? null : (
          <button type="button" role="menuitem" className="dsh-preset-model-back" onClick={back}>
            <IconChevronLeftOutlineRegular className="dsh-preset-model-back-icon" />
            <span>{backLabel}</span>
          </button>
        )}
        {searching ? (
          <div className="dsh-preset-model-search">
            <Input
              ref={searchRef}
              className="dsh-preset-model-search-input"
              type="search"
              aria-label={t('search.placeholder')}
              aria-controls={modelsId}
              aria-activedescendant={
                activeIndex < 0 ? undefined : `${modelsId}-${String(activeIndex)}`
              }
              placeholder={t('search.placeholder')}
              value={query}
              readOnly={busy}
              onChange={(event) => {
                setQuery(event.target.value)
                setHighlighted(null)
              }}
            />
            {query === '' ? null : (
              <button
                type="button"
                className="dsh-preset-model-search-clear"
                aria-label={t('search.clear')}
                disabled={busy}
                onClick={clearQuery}
              >
                <IconCloseFillRegular />
              </button>
            )}
          </div>
        ) : null}
        {state.status === 'loading' ? (
          <div className="dsh-preset-model-status">{t('status.loading')}</div>
        ) : null}
        {state.failures.map((failure) => (
          <MenuAlert
            key={failure.id}
            text={t('option.loadError', { message: `${failure.name}: ${failure.message}` })}
          />
        ))}
        {state.error === null ? null : (
          <MenuAlert text={t('error.action', { message: state.error })} />
        )}
        {slotError === null ? null : <MenuAlert text={t('error.action', { message: slotError })} />}
      </div>

      {pane.kind === 'root' ? (
        <div className="dsh-preset-model-body">
          <button
            type="button"
            role="menuitem"
            data-model-menu-cell="model"
            className="dsh-preset-model-cell"
            onClick={() => {
              drill('model')
            }}
          >
            <span className="dsh-preset-model-cell-label">{t('menu.model')}</span>
            <span className="dsh-preset-model-cell-value">
              {current === undefined
                ? t(state.status === 'loading' ? 'trigger.loading' : 'trigger.fallback')
                : renderModelLabel(current.group, current.model, 'menu', true)}
            </span>
            <IconChevronRightOutlineRegular className="dsh-preset-model-cell-chevron" />
          </button>
          {effortLabel === undefined ? null : (
            <button
              type="button"
              role="menuitem"
              data-model-menu-cell="effort"
              className="dsh-preset-model-cell"
              onClick={() => {
                drill('effort')
              }}
            >
              <span className="dsh-preset-model-cell-label">{t('menu.effort')}</span>
              <span className="dsh-preset-model-cell-value">{effortLabel}</span>
              <IconChevronRightOutlineRegular className="dsh-preset-model-cell-chevron" />
            </button>
          )}
          <div className="dsh-preset-model-options" role="presentation">
            {renderSlot('conversation.input.model.options', { ...owner, openPane })}
          </div>
        </div>
      ) : null}

      {pane.kind === 'model' ? (
        blocks.length > 0 ? (
          <div
            ref={bodyRef}
            className="dsh-preset-model-body"
            role="menu"
            id={modelsId}
            aria-label={t('menu.model')}
          >
            {blocks.map((block) => (
              <MenuGroup key={block.key} label={block.label}>
                {block.rows.map((row, position) => {
                  const index = (rowOffsets.get(block.key) ?? 0) + position
                  const checked =
                    state.current?.provider === row.group.id && state.current.model === row.model.id
                  return (
                    <Choice
                      key={modelRowKey(block.key, row)}
                      id={`${modelsId}-${String(index)}`}
                      rowRef={(node) => {
                        optionRefs.current[index] = node
                      }}
                      checked={checked}
                      pending={
                        state.pending !== null &&
                        state.pending.provider === row.group.id &&
                        state.pending.model === row.model.id
                      }
                      disabled={locked || busy}
                      highlighted={index === activeIndex}
                      tabIndex={showSearch ? -1 : 0}
                      title={row.tooltip ?? row.model.name}
                      note={
                        row.providerLabel === undefined ? undefined : (
                          <Tag tone="quiet">{row.providerLabel}</Tag>
                        )
                      }
                      onSelect={() => {
                        chooseModel(row.group, row.model)
                      }}
                    >
                      {renderModelLabel(row.group, row.model, 'option', checked)}
                    </Choice>
                  )
                })}
              </MenuGroup>
            ))}
          </div>
        ) : state.status === 'ready' ? (
          <div className="dsh-preset-model-body">
            <output className="dsh-preset-model-empty">
              {t(modelCount === 0 ? 'empty.models' : 'search.empty')}
            </output>
          </div>
        ) : (
          <div ref={bodyRef} className="dsh-preset-model-body" />
        )
      ) : null}

      {pane.kind === 'effort' ? (
        <div ref={bodyRef} className="dsh-preset-model-body">
          {effortChoices.length === 0 ? (
            <output className="dsh-preset-model-empty">{t('empty.efforts')}</output>
          ) : (
            effortChoices.map((choice) => (
              <Choice
                key={choice.key}
                checked={effectiveEffort === choice.effort}
                pending={
                  state.pending !== null &&
                  state.current !== null &&
                  state.pending.provider === state.current.provider &&
                  state.pending.model === state.current.model &&
                  state.pending.reasoningEffort === choice.effort
                }
                disabled={locked || busy}
                onSelect={() => {
                  chooseEffort(choice.effort)
                }}
              >
                {choice.label}
              </Choice>
            ))
          )}
        </div>
      ) : null}

      {pane.kind === 'detail' ? (
        <div ref={bodyRef} className="dsh-preset-model-body">
          <div className="dsh-preset-model-pane">
            {renderSlot('conversation.input.model.pane', owner, { entryKey: pane.key })}
          </div>
        </div>
      ) : null}
    </AnchoredSurface>,
    container,
  )
}

/**
 * Render one selectable menu row with its trailing selection marker.
 * @returns the menu row button.
 */
function Choice({
  id,
  rowRef,
  checked,
  pending,
  disabled,
  highlighted = false,
  tabIndex,
  title,
  note,
  onSelect,
  children,
}: {
  id?: string | undefined
  rowRef?: ((node: HTMLButtonElement | null) => void) | undefined
  checked: boolean
  pending: boolean
  disabled: boolean
  highlighted?: boolean | undefined
  tabIndex?: number | undefined
  title?: string | undefined
  note?: ReactNode
  onSelect: () => void
  children: ReactNode
}) {
  return (
    <button
      ref={rowRef}
      type="button"
      role="menuitemradio"
      id={id}
      aria-checked={checked}
      tabIndex={tabIndex}
      data-highlighted={highlighted ? '' : undefined}
      className="dsh-preset-model-choice"
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      <span className="dsh-preset-model-choice-name">{children}</span>
      {note}
      <span className="dsh-preset-model-choice-mark">
        {pending ? <StateDot state="ongoing" /> : checked ? <IconCheckOutlineRegular /> : null}
      </span>
    </button>
  )
}

/**
 * Render a catalog load or action failure inside the menu.
 * @param text - already-localized message.
 * @returns the scoped alert.
 */
function MenuAlert({ text }: { text: string }) {
  return (
    <Root className="dsh-preset-model-alert">
      <Alert variant="error">{text}</Alert>
    </Root>
  )
}

/**
 * Render a provider-authored model badge beside its catalog name.
 * @returns the name with its badge, or the plain name.
 */
export function CatalogLabel({
  model,
  placement,
  resolveText,
}: {
  model: ModelCatalogModel
  placement: 'trigger' | 'menu' | 'option'
  resolveText: (text: NonNullable<ModelCatalogModel['badge']>['text']) => string
}) {
  const badge = model.badge
  if (badge === undefined) return model.name
  const tag = (
    <Tag tone={badge.tone} className="dsh-preset-model-badge">
      {resolveText(badge.text)}
    </Tag>
  )
  return (
    <span className="dsh-preset-model-badged-name">
      {placement === 'trigger' ? <>{tag} </> : null}
      <span className="dsh-preset-model-badged-name-text">{model.name}</span>
      {placement === 'trigger' ? null : <> {tag}</>}
    </span>
  )
}
