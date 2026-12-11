import {
  act,
  createElement,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { vi } from 'vitest'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { ModelDirectoryState, SnapshotStore } from '../src/client/model-directory.js'
import { ModelSectionsRegistry } from '../src/client/model-sections.js'
import { en } from '../src/client/locales.js'
import { ModelSelect } from '../src/client/model-select.js'
import { createOverlayTarget } from '../src/client/overlay-target.js'

Element.prototype.scrollIntoView = () => {}

type SelectProps = ComponentProps<typeof ModelSelect>
type RenderSlot = SelectProps['renderSlot']

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

export interface MemoryStore<T> extends SnapshotStore<T> {
  set(next: T): void
}

export function memoryStore<T>(initial: T): MemoryStore<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

export interface LabelOwner {
  provider: { id: string; name: string }
  model: ModelCatalogModel
  placement: 'trigger' | 'menu' | 'option'
  selected: boolean
}

export interface PaneRequest {
  key: string
  title: string
}

export interface OptionsOwner {
  locked: boolean
  dismiss: () => void
  reportFailure: (message: string) => void
  openPane: (pane: PaneRequest) => void
  inlineModelSections: true
}

export type PaneOwner = Omit<OptionsOwner, 'openPane'>

export interface SlotCall {
  name: string
  entryKey: string | undefined
  owner: unknown
}

export interface MenuContributions {
  label?: (owner: LabelOwner) => ReactNode
  options?: (owner: OptionsOwner) => ReactNode
  panes?: Record<string, (owner: PaneOwner) => ReactNode>
}

function menuSlots(contributions: MenuContributions = {}) {
  const calls: SlotCall[] = []
  const renderSlot = ((
    name: string,
    owner: unknown,
    options?: { fallback?: ReactNode; entryKey?: string },
  ): ReactNode => {
    calls.push({ name, entryKey: options?.entryKey, owner })
    if (name === 'conversation.input.model.label') {
      return contributions.label === undefined
        ? (options?.fallback ?? null)
        : createElement(contributions.label, owner as LabelOwner)
    }
    if (name === 'conversation.input.model.options') {
      return contributions.options === undefined
        ? null
        : createElement(contributions.options, owner as OptionsOwner)
    }
    if (name === 'conversation.input.model.pane') {
      const entry =
        options?.entryKey === undefined ? undefined : contributions.panes?.[options.entryKey]
      return entry === undefined ? null : createElement(entry, owner as PaneOwner)
    }
    return null
  }) as RenderSlot
  return { calls, renderSlot }
}

const teamMode = {
  label: 'Agent Team',
  paneKey: 'agent-team',
  paneTitle: 'Agent Team',
}

export function teamToggle(team: MemoryStore<{ enabled: boolean }>) {
  return function TeamToggleContribution({ locked, openPane }: OptionsOwner) {
    const mode = useSyncExternalStore(
      (listener) => team.subscribe(listener),
      () => team.getSnapshot(),
    )
    return (
      <div data-contribution="agent-team">
        <Switch
          checked={mode.enabled}
          disabled={locked}
          label={teamMode.label}
          onChange={(next) => {
            team.set({ enabled: next })
          }}
        />
        <button
          type="button"
          role="menuitem"
          data-model-menu-pane={teamMode.paneKey}
          onClick={() => openPane({ key: teamMode.paneKey, title: teamMode.paneTitle })}
        >
          {teamMode.label} details
        </button>
      </div>
    )
  }
}

export function teamPane() {
  return function TeamPaneContribution({ locked }: PaneOwner) {
    return (
      <div data-contribution="agent-team-pane" data-locked={String(locked)}>
        Agent Team pane
      </div>
    )
  }
}

export function providerGroup(
  id: string,
  name: string,
  models: ModelCatalogModel[],
): ModelProviderGroup {
  return { id, name, models }
}

export function directoryState(
  groups: ModelProviderGroup[],
  overrides: Partial<ModelDirectoryState> = {},
): ModelDirectoryState {
  return {
    current: { provider: 'deepseek', model: 'flash' },
    groups,
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
    ...overrides,
  }
}

function translate(key: string, params?: Record<string, unknown>): string {
  const text = en[key as keyof typeof en] ?? key
  return text.replaceAll(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name]))
}

interface Harness {
  host: HTMLDivElement
  toolbar: HTMLElement
  overlaySeat: HTMLElement
  overlay: HTMLElement
  root: Root
  target: ReturnType<typeof createOverlayTarget>
}

let active: Harness | undefined

export async function mountModelSelect(
  props: Omit<SelectProps, 't' | 'overlayTarget'>,
): Promise<Harness> {
  const host = document.createElement('div')
  document.body.append(host)
  const target = createOverlayTarget()
  const root = createRoot(host)
  active = undefined
  await act(async () =>
    root.render(
      <>
        <div data-seat="toolbar">
          <ModelSelect {...props} t={translate as SelectProps['t']} overlayTarget={target.store} />
        </div>
        <div data-seat="overlay">
          <target.OverlayTargetSlot />
        </div>
      </>,
    ),
  )
  const toolbar = host.querySelector<HTMLElement>('[data-seat="toolbar"]')
  const overlaySeat = host.querySelector<HTMLElement>('[data-seat="overlay"]')
  const overlay = host.querySelector<HTMLElement>('.dsh-preset-model-overlay')
  if (toolbar === null || overlaySeat === null || overlay === null) {
    throw new Error('expected the toolbar seat, the overlay seat, and its container')
  }
  const harness = { host, toolbar, overlaySeat, overlay, root, target }
  active = harness
  return harness
}

export async function rerenderModelSelect(
  props: Omit<SelectProps, 't' | 'overlayTarget'>,
): Promise<void> {
  const current = active
  if (current === undefined) throw new Error('expected a mounted model select')
  const target = current.target
  await act(async () =>
    current.root.render(
      <>
        <div data-seat="toolbar">
          <ModelSelect {...props} t={translate as SelectProps['t']} overlayTarget={target.store} />
        </div>
        <div data-seat="overlay">
          <target.OverlayTargetSlot />
        </div>
      </>,
    ),
  )
}

export async function unmountModelSelect(): Promise<void> {
  const current = active
  active = undefined
  if (current === undefined) return
  await act(async () => current.root.unmount())
  current.host.remove()
}

export function button(label: string, within: ParentNode = document): HTMLButtonElement {
  const matching = Array.from(within.querySelectorAll('button')).find((item) =>
    item.textContent?.trim().startsWith(label),
  )
  if (matching === undefined) throw new Error(`expected a button starting with ${label}`)
  return matching
}

export function trigger(within: ParentNode = document): HTMLButtonElement {
  const found = within.querySelector<HTMLButtonElement>('.dsh-preset-model-trigger')
  if (found === null) throw new Error('expected the model trigger')
  return found
}

export function requireFound<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}`)
  return value
}

export function groupHeadings(within: ParentNode = document): string[] {
  return [...within.querySelectorAll('[data-menu-group]')].map(
    (section) => section.querySelector('[data-menu-group-heading]')?.textContent ?? '',
  )
}

export function menuSurface(within: ParentNode = document): HTMLElement {
  const found = [...within.querySelectorAll<HTMLElement>('[role="menu"], [role="group"]')].find(
    (item) => item.closest('[data-menu-material]') === item,
  )
  if (found === undefined) throw new Error('expected an open menu surface')
  return found
}

export async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click())
}

export async function pressKey(element: Element, name: string): Promise<void> {
  await act(async () => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
    )
  })
}

export async function settle(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      })
    })
  }
}

export async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
  if (descriptor?.set === undefined) throw new Error('expected a native input value setter')
  await act(async () => {
    descriptor.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

export function searchBox(within: ParentNode = document): HTMLInputElement | null {
  return within.querySelector<HTMLInputElement>('input[type="search"], [role="searchbox"]')
}

export function statusText(within: ParentNode = document): string | null {
  const found = within.querySelector('output, [role="status"]')
  return found?.textContent ?? null
}

export function optionsContribution(within: ParentNode = document): HTMLElement | null {
  return within.querySelector<HTMLElement>('[data-contribution="agent-team"]')
}

export function backings(): Element[] {
  return [...document.querySelectorAll('[data-menu-backing]')]
}

export function modelRows(within: ParentNode = document): HTMLButtonElement[] {
  return [...within.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
}

export interface RenderOptions {
  state?: ModelDirectoryState
  contributions?: MenuContributions
  select?: (selection: ModelSelection) => Promise<ModelSelection | undefined>
  locked?: boolean
  directory?: MemoryStore<ModelDirectoryState>
  modelSections?: ModelSectionsRegistry
  sessionId?: string
  load?: () => void
}

export function sectionsRegistry(): ModelSectionsRegistry {
  return new ModelSectionsRegistry({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  })
}

export async function renderSelect(options: RenderOptions = {}) {
  const store = options.directory ?? memoryStore(options.state ?? directoryState([]))
  const select = vi.fn(
    options.select ??
      (async (selection: ModelSelection) => {
        store.set({ ...store.getSnapshot(), current: selection, pending: null, status: 'ready' })
        return selection
      }),
  )
  const slots = menuSlots(options.contributions)
  const props = {
    locked: options.locked ?? false,
    available: true,
    directory: store,
    sessionId: options.sessionId ?? 'session-1',
    modelSections: options.modelSections ?? sectionsRegistry(),
    load: options.load ?? (() => {}),
    select,
    resolveText: String,
    renderSlot: slots.renderSlot,
  }
  const mounted = await mountModelSelect(props)
  return { ...mounted, store, select, calls: slots.calls, props }
}

export function callsFor(calls: SlotCall[], name: string): SlotCall[] {
  return calls.filter((call) => call.name === name)
}
