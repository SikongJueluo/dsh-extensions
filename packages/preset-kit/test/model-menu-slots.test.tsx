// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  ModelCatalogModel,
  ModelSelection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import {
  backings,
  button,
  callsFor,
  click,
  deferred,
  directoryState,
  groupHeadings,
  menuSurface,
  memoryStore,
  modelRows,
  optionsContribution,
  pressKey,
  providerGroup,
  renderSelect,
  rerenderModelSelect,
  requireFound,
  searchBox,
  sectionsRegistry,
  settle,
  statusText,
  teamPane,
  teamToggle,
  trigger,
  typeInto,
  unmountModelSelect,
  type OptionsOwner,
  type RenderOptions,
} from './model-menu-fixtures.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const flash: ModelCatalogModel = {
  id: 'flash',
  name: 'DeepSeek Flash',
  reasoning: {
    defaultEffort: 'high',
    efforts: [
      { id: 'high', name: 'High' },
      { id: 'low', name: 'Low' },
    ],
  },
}
const chat: ModelCatalogModel = { id: 'chat', name: 'DeepSeek Chat' }
const reasoner: ModelCatalogModel = { id: 'reasoner', name: 'DeepSeek Reasoner' }
const sonnet: ModelCatalogModel = { id: 'sonnet', name: 'Claude Sonnet' }
const opus: ModelCatalogModel = {
  id: 'opus-preview',
  name: 'Claude Opus',
  description: 'Suited to extended context windows',
}
const deepseek = providerGroup('deepseek', 'DeepSeek', [flash, chat, reasoner])
const anthropic = providerGroup('anthropic', 'Anthropic', [sonnet, opus])
const catalog = () => directoryState([deepseek, anthropic])

afterEach(async () => {
  await unmountModelSelect()
  vi.unstubAllGlobals()
})

async function openModelPane(
  status: ReturnType<typeof directoryState>,
  options: Partial<RenderOptions> = {},
) {
  const mounted = await renderSelect({ state: status, ...options })
  await click(trigger(mounted.toolbar))
  await click(button('Model', mounted.overlaySeat))
  return mounted
}

it('mounts the three child seats only where the contract places them', async () => {
  const team = memoryStore({ enabled: false })
  const { toolbar, overlay, overlaySeat, calls } = await renderSelect({
    state: directoryState([deepseek]),
    contributions: { options: teamToggle(team), panes: { 'agent-team': teamPane() } },
  })
  expect(callsFor(calls, 'conversation.input.model.options')).toHaveLength(0)
  expect(callsFor(calls, 'conversation.input.model.pane')).toHaveLength(0)
  expect(toolbar.querySelector('[data-contribution="agent-team"]')).toBeNull()
  expect(optionsContribution(overlaySeat)).toBeNull()

  await click(trigger(toolbar))
  const contribution = requireFound(optionsContribution(overlaySeat), 'the options contribution')
  expect(overlay.contains(contribution)).toBe(true)
  expect(contribution.closest('.dshx-root')).toBeNull()
  const owner = callsFor(calls, 'conversation.input.model.options').at(-1)?.owner as OptionsOwner
  expect(owner).toMatchObject({ locked: false, inlineModelSections: true })
  expect([owner.dismiss, owner.reportFailure, owner.openPane].map((verb) => typeof verb)).toEqual([
    'function',
    'function',
    'function',
  ])

  await click(button('Model', overlaySeat))
  expect(optionsContribution(overlaySeat)).toBeNull()
  expect(callsFor(calls, 'conversation.input.model.pane')).toHaveLength(0)
})

it('portals the menu into the overlay container and leaves no native backing behind', async () => {
  const { toolbar, overlay, overlaySeat } = await renderSelect({
    state: directoryState([deepseek]),
  })
  const seat = trigger(toolbar)
  expect(backings()).toHaveLength(0)
  await click(seat)
  const surface = menuSurface(overlaySeat)
  expect(overlay.contains(surface)).toBe(true)
  expect(toolbar.contains(surface)).toBe(false)
  expect(surface.closest('.dshx-root')).toBeNull()
  expect(backings()).toHaveLength(1)
  await click(seat)
  expect(overlaySeat.querySelector('[data-menu-material]')).toBeNull()
  expect(backings()).toHaveLength(0)
  await click(seat)
  expect(backings()).toHaveLength(1)
  await unmountModelSelect()
  expect(backings()).toHaveLength(0)
})

it('selects the surface role per pane with one inner list on the model pane', async () => {
  const { toolbar, overlaySeat } = await renderSelect({ state: catalog() })
  const seat = trigger(toolbar)
  await click(seat)
  const root = menuSurface(overlaySeat)
  expect(root.getAttribute('role')).toBe('menu')
  expect(root.getAttribute('aria-label')).toBe('Model and reasoning effort')

  await click(button('Model', overlaySeat))
  const pane = menuSurface(overlaySeat)
  expect(pane.getAttribute('role')).toBe('group')
  const list = requireFound(pane.querySelector('[role="menu"]'), 'the model list')
  expect(list.getAttribute('aria-label')).toBe('Model')
  expect(list.querySelectorAll(':scope > [data-menu-group]')).toHaveLength(2)
  expect(groupHeadings(overlaySeat)).toEqual(['DeepSeek', 'Anthropic'])
  expect(list.contains(button('Back · Model', overlaySeat))).toBe(false)

  await pressKey(pane, 'Escape')
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('menu')
  await click(button('Effort', overlaySeat))
  const effort = menuSurface(overlaySeat)
  expect(effort.getAttribute('role')).toBe('menu')
  expect(effort.textContent).toContain('High')
})

it('renders the keyed pane opened through openPane and restores focus to its invoker', async () => {
  const team = memoryStore({ enabled: false })
  const { toolbar, overlaySeat, calls } = await renderSelect({
    state: directoryState([deepseek]),
    contributions: { options: teamToggle(team), panes: { 'agent-team': teamPane() } },
  })
  const seat = trigger(toolbar)
  await click(seat)
  await click(
    requireFound(overlaySeat.querySelector('[data-model-menu-pane="agent-team"]'), 'invoker'),
  )

  const detail = requireFound(
    overlaySeat.querySelector('[data-contribution="agent-team-pane"]'),
    'the pane contribution',
  )
  expect(detail.closest('.dshx-root')).toBeNull()
  const surface = menuSurface(overlaySeat)
  expect(surface.getAttribute('role')).toBe('group')
  expect(surface.getAttribute('aria-label')).toBe('Agent Team')
  const paneCall = callsFor(calls, 'conversation.input.model.pane').at(-1)
  expect(paneCall?.entryKey).toBe('agent-team')
  expect(paneCall?.owner).toMatchObject({ locked: false })

  await pressKey(detail, 'Escape')
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('menu')
  expect(
    document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset.modelMenuPane
      : undefined,
  ).toBe('agent-team')
})

it('keeps the inline switch in the open menu and follows the projection', async () => {
  const team = memoryStore({ enabled: false })
  const { toolbar, overlaySeat } = await renderSelect({
    state: directoryState([deepseek]),
    contributions: { options: teamToggle(team) },
  })
  const seat = trigger(toolbar)
  await click(seat)
  const toggle = requireFound(overlaySeat.querySelector('[role="switch"]'), 'the team switch')
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(toggle.getAttribute('aria-label')).toBe('Agent Team')

  await click(toggle)
  expect(team.getSnapshot().enabled).toBe(true)
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  expect(
    requireFound(overlaySeat.querySelector('[role="switch"]'), 'the team switch').getAttribute(
      'aria-checked',
    ),
  ).toBe('true')

  await click(requireFound(overlaySeat.querySelector('[role="switch"]'), 'the team switch'))
  expect(team.getSnapshot().enabled).toBe(false)
  expect(
    requireFound(overlaySeat.querySelector('[role="switch"]'), 'the team switch').getAttribute(
      'aria-checked',
    ),
  ).toBe('false')
})

it('locks the options while a selection is pending', async () => {
  const team = memoryStore({ enabled: false })
  const store = memoryStore(directoryState([deepseek]))
  const pending = new Promise<void>(() => {})
  const { toolbar, overlaySeat, calls } = await renderSelect({
    directory: store,
    contributions: { options: teamToggle(team) },
    select: async () => {
      store.set({
        ...store.getSnapshot(),
        status: 'selecting',
        pending: { provider: 'deepseek', model: 'chat' },
      })
      await pending
    },
  })
  await click(trigger(toolbar))
  await click(button('Model', overlaySeat))
  await click(button('DeepSeek Chat', overlaySeat))
  await pressKey(menuSurface(overlaySeat), 'Escape')
  const owner = callsFor(calls, 'conversation.input.model.options').at(-1)?.owner as OptionsOwner
  expect(owner.locked).toBe(true)
  expect(
    requireFound(overlaySeat.querySelector('[role="switch"]'), 'the team switch').disabled,
  ).toBe(true)
})

it('dismisses before a secondary overlay and reports failures outside the menu surface', async () => {
  const openRecent = vi.fn()
  const contributions = {
    options: ({ dismiss, reportFailure }: OptionsOwner) => (
      <>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            dismiss()
            openRecent(document.activeElement)
          }}
        >
          Recent models
        </button>
        <button type="button" role="menuitem" onClick={() => reportFailure('Options unavailable')}>
          Report failure
        </button>
      </>
    ),
  }
  const { toolbar, overlaySeat } = await renderSelect({
    state: directoryState([deepseek]),
    contributions,
  })
  const seat = trigger(toolbar)
  await click(seat)
  await click(button('Report failure', overlaySeat))
  const toast = requireFound(
    overlaySeat.querySelector('[data-model-toast-viewport][aria-live="polite"] [role="dialog"]'),
    'the alert',
  )
  expect(toast.textContent).toContain('Options unavailable')
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  expect(toast.closest('.dshx-root')).not.toBeNull()
  expect(menuSurface(overlaySeat).contains(toast)).toBe(false)
  expect(button('Report failure', overlaySeat).closest('.dshx-root')).toBeNull()

  await click(button('Recent models', overlaySeat))
  expect(openRecent).toHaveBeenCalledWith(seat)
  expect(seat.getAttribute('aria-expanded')).toBe('false')
})

it('allows Escape while a contributed action is pending and shows its eventual failure once', async () => {
  const result = deferred<string>()
  const contributions = {
    options: ({ reportFailure }: OptionsOwner) => (
      <button
        type="button"
        role="switch"
        aria-checked="false"
        onClick={() => {
          void result.promise.then(reportFailure)
        }}
      >
        Agent Team
      </button>
    ),
  }
  const { toolbar, overlaySeat } = await renderSelect({ state: catalog(), contributions })
  const seat = trigger(toolbar)
  await click(seat)
  const toggle = button('Agent Team', overlaySeat)
  await click(toggle)
  await pressKey(toggle, 'Escape')
  expect(seat.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(seat)

  await act(async () => result.resolve('Failed to enable Agent Team'))
  const notices = overlaySeat.querySelector('[data-model-toast-viewport][aria-live="polite"]')
  const toasts = notices?.querySelectorAll('[role="dialog"]')
  expect(toasts).toHaveLength(1)
  expect(toasts?.[0]?.textContent).toContain('Failed to enable Agent Team')
  expect(overlaySeat.querySelector('[data-menu-material]')).toBeNull()
  expect(document.activeElement).toBe(seat)
})

it('keeps provider diagnostics in one toast outside the usable menu', async () => {
  const failures = ['Provider A', 'Provider B', 'Provider C'].map((name, index) => ({
    id: String(index),
    name,
    message: 'HTTP 503\nThe model catalog is currently unavailable.',
  }))
  const team = memoryStore({ enabled: false })
  const directory = memoryStore(directoryState([deepseek, anthropic], { failures }))
  const { toolbar, overlaySeat } = await renderSelect({
    directory,
    contributions: { options: teamToggle(team) },
  })
  await click(trigger(toolbar))
  const surface = menuSurface(overlaySeat)
  const notices = requireFound(
    overlaySeat.querySelector('[data-model-toast-viewport]'),
    'model toast viewport',
  )
  expect(notices.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  for (const failure of failures) expect(notices.textContent).toContain(failure.name)
  expect(surface.contains(notices)).toBe(false)
  expect(surface.textContent).not.toContain('HTTP 503')
  const toggle = requireFound(surface.querySelector<HTMLButtonElement>('[role="switch"]'), 'switch')
  await click(toggle)
  expect(team.getSnapshot().enabled).toBe(true)
  await click(button('Model', overlaySeat))
  expect(searchBox(overlaySeat)).not.toBeNull()
  expect(modelRows(overlaySeat)).toHaveLength(5)
  expect(notices.querySelectorAll('[role="dialog"]')).toHaveLength(1)

  await click(trigger(toolbar))
  await act(async () => directory.set({ ...directory.getSnapshot(), failures: failures.slice(1) }))
  expect(notices.textContent).not.toContain('Provider A')
  expect(notices.textContent).toContain('Provider B')
  await act(async () => directory.set({ ...directory.getSnapshot(), failures: [] }))
  await settle()
  expect(notices.querySelector('[role="dialog"]')).toBeNull()
})

it('hides search until the catalog exceeds four models', async () => {
  const small = await renderSelect({ state: directoryState([deepseek]) })
  await click(trigger(small.toolbar))
  await click(button('Model', small.overlaySeat))
  expect(searchBox(small.overlaySeat)).toBeNull()
  await unmountModelSelect()

  const large = await renderSelect({ state: catalog() })
  await click(trigger(large.toolbar))
  await click(button('Model', large.overlaySeat))
  const search = requireFound(searchBox(large.overlaySeat), 'the search box')
  expect(search.getAttribute('aria-label')).toBe('Search models…')
  expect(search.getAttribute('placeholder')).toBe('Search models…')
  const list = requireFound(
    menuSurface(large.overlaySeat).querySelector('[role="menu"]'),
    'the list',
  )
  expect(list.contains(search)).toBe(false)
})

it('does not focus search when a coarse pointer opens the model pane', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
  const { overlaySeat } = await openModelPane(catalog())
  expect(document.activeElement).not.toBe(requireFound(searchBox(overlaySeat), 'the search box'))
  expect(document.activeElement?.textContent).toBe('DeepSeek Flash')
})

it('filters by name, id, provider, and description while hiding empty groups', async () => {
  const { overlaySeat } = await openModelPane(catalog())
  const search = requireFound(searchBox(overlaySeat), 'the search box')
  expect(modelRows(overlaySeat)).toHaveLength(5)

  await typeInto(search, 'claude')
  expect(modelRows(overlaySeat).map((row) => row.textContent)).toEqual([
    'Claude Sonnet',
    'Claude Opus',
  ])
  expect(groupHeadings(overlaySeat)).toEqual(['Anthropic'])

  await typeInto(search, 'opus-preview')
  expect(modelRows(overlaySeat).map((row) => row.textContent)).toEqual(['Claude Opus'])
  expect(modelRows(overlaySeat)[0]?.getAttribute('aria-checked')).toBe('false')

  await typeInto(search, 'extended context')
  expect(modelRows(overlaySeat).map((row) => row.textContent)).toEqual(['Claude Opus'])
  expect(groupHeadings(overlaySeat)).toEqual(['Anthropic'])

  await typeInto(search, 'anthropic')
  expect(modelRows(overlaySeat)).toHaveLength(2)
  expect(groupHeadings(overlaySeat)).toEqual(['Anthropic'])

  await typeInto(search, 'zzzz')
  expect(modelRows(overlaySeat)).toHaveLength(0)
  expect(statusText(overlaySeat)).toBe('No matching models.')
  expect(searchBox(overlaySeat)).not.toBeNull()
})

it('moves the highlight with the arrow keys and submits it with Enter', async () => {
  const { toolbar, overlaySeat, select } = await openModelPane(catalog())
  const search = requireFound(searchBox(overlaySeat), 'the search box')
  await typeInto(search, 'deepseek')
  const rows = modelRows(overlaySeat)
  expect(rows.map((row, index) => row.id.endsWith(`-models-${String(index)}`))).toEqual([
    true,
    true,
    true,
  ])
  expect(rows[0]?.dataset.highlighted).toBe('')

  await pressKey(search, 'ArrowDown')
  const highlighted = modelRows(overlaySeat).filter((row) =>
    Object.hasOwn(row.dataset, 'highlighted'),
  )
  expect(highlighted).toHaveLength(1)
  expect(highlighted[0]?.textContent).toBe('DeepSeek Chat')
  expect(document.activeElement).toBe(search)
  expect(search.getAttribute('aria-activedescendant')).toBe(highlighted[0]?.id)

  await pressKey(search, 'Enter')
  expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek', model: 'chat' })
  expect(trigger(toolbar).getAttribute('aria-expanded')).toBe('false')
})

it('keeps the top of the list on open and scrolls only to the keyboard highlight', async () => {
  const scrolled: Element[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this)
  }
  try {
    const { overlaySeat } = await openModelPane(catalog(), {
      modelSections: recentSection([{ provider: 'deepseek', model: 'flash' }]),
    })
    await settle()
    expect(scrolled).toHaveLength(0)
    const search = requireFound(searchBox(overlaySeat), 'the search box')
    await pressKey(search, 'ArrowDown')
    expect(scrolled).toHaveLength(1)
    expect(scrolled[0]).toBe(modelRows(overlaySeat)[1])
  } finally {
    Element.prototype.scrollIntoView = () => {}
  }
})

it('keeps the keyboard target when a section loads above it', async () => {
  const history = deferred<readonly { provider: string; model: string }[]>()
  const modelSections = sectionsRegistry()
  modelSections.register({ id: 'recent', title: 'Recently used', load: () => history.promise })
  const { overlaySeat, select } = await openModelPane(catalog(), { modelSections })
  const search = requireFound(searchBox(overlaySeat), 'the search box')
  await pressKey(search, 'ArrowDown')
  const chatRow = button('DeepSeek Chat', overlaySeat)
  expect(search.getAttribute('aria-activedescendant')).toBe(chatRow.id)

  await act(async () => history.resolve([{ provider: 'anthropic', model: 'sonnet' }]))
  expect(search.getAttribute('aria-activedescendant')).toBe(chatRow.id)
  await pressKey(search, 'Enter')
  expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek', model: 'chat' })
})

it('opens the effort page when Enter submits a search result with adjustable efforts', async () => {
  const { toolbar, overlaySeat, select } = await openModelPane(catalog())
  const search = requireFound(searchBox(overlaySeat), 'the search box')
  await typeInto(search, 'flash')
  await pressKey(search, 'Enter')
  expect(select).toHaveBeenLastCalledWith({
    provider: 'deepseek',
    model: 'flash',
    reasoningEffort: 'high',
  })
  expect(trigger(toolbar).getAttribute('aria-expanded')).toBe('true')
  expect(button('High', overlaySeat).getAttribute('aria-checked')).toBe('true')
})

it('clears a non-empty query before returning to the root pane', async () => {
  const { toolbar, overlaySeat } = await openModelPane(catalog())
  const search = requireFound(searchBox(overlaySeat), 'the search box')
  await typeInto(search, 'claude')
  expect(modelRows(overlaySeat)).toHaveLength(2)

  await pressKey(search, 'Escape')
  expect(requireFound(searchBox(overlaySeat), 'the search box').value).toBe('')
  expect(modelRows(overlaySeat)).toHaveLength(5)
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('group')

  await pressKey(requireFound(searchBox(overlaySeat), 'the search box'), 'Escape')
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('menu')
  expect(trigger(toolbar).getAttribute('aria-expanded')).toBe('true')
  await pressKey(menuSurface(overlaySeat), 'Escape')
  expect(trigger(toolbar).getAttribute('aria-expanded')).toBe('false')
})

it('keeps an empty catalog on the root pane and reports it in the model pane', async () => {
  const team = memoryStore({ enabled: false })
  const { toolbar, overlaySeat } = await renderSelect({
    state: directoryState([], { current: null }),
    contributions: { options: teamToggle(team) },
  })
  const seat = trigger(toolbar)
  expect(seat.textContent).toContain('Select model')
  await click(seat)
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('menu')
  expect(optionsContribution(overlaySeat)).not.toBeNull()

  await click(button('Model', overlaySeat))
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('group')
  expect(button('Back · Model', overlaySeat).textContent).toBe('Back · Model')
  expect(searchBox(overlaySeat)).toBeNull()
  expect(statusText(overlaySeat)).toBe('No models available.')
})

const sharedA: ModelCatalogModel = { id: 'shared-model', name: 'Shared Model' }
const sharedB: ModelCatalogModel = { id: 'shared-model', name: 'Shared Model' }
const fixed: ModelCatalogModel = { id: 'fixed', name: 'Fixed Effort', reasoning: { efforts: [] } }
const providerA = providerGroup('provider-a', 'Provider A', [sharedA])
const providerB = providerGroup('provider-b', 'Provider B', [sharedB, fixed])

function recentSection(refs: readonly { provider: string; model: string }[]) {
  const modelSections = sectionsRegistry()
  modelSections.register({ id: 'recent', title: 'Recently used', load: async () => refs })
  return modelSections
}

it('renders contributed sections ahead of the provider groups with their own targets', async () => {
  const { toolbar, overlaySeat } = await renderSelect({
    state: directoryState([providerA, providerB], {
      current: { provider: 'provider-a', model: 'shared-model' },
    }),
    modelSections: recentSection([
      { provider: 'provider-b', model: 'shared-model' },
      { provider: 'provider-a', model: 'shared-model' },
    ]),
  })
  await click(trigger(toolbar))
  await click(button('Model', overlaySeat))
  await settle()

  expect(groupHeadings(overlaySeat)).toEqual(['Recently used', 'Provider A', 'Provider B'])
  const rows = modelRows(overlaySeat)
  expect(rows.map((row) => row.textContent)).toEqual([
    'Shared ModelProvider B',
    'Shared ModelProvider A',
    'Shared Model',
    'Shared Model',
    'Fixed Effort',
  ])
  expect(rows.map((row) => row.title)).toEqual([
    'provider-b/shared-model',
    'provider-a/shared-model',
    'Shared Model',
    'Shared Model',
    'Fixed Effort',
  ])
  expect(rows.map((row) => row.getAttribute('aria-checked'))).toEqual([
    'false',
    'true',
    'true',
    'false',
    'false',
  ])
})

it('drops section rows whose provider the session cannot select', async () => {
  const { overlaySeat } = await openModelPane(directoryState([providerA]), {
    modelSections: recentSection([
      { provider: 'provider-b', model: 'shared-model' },
      { provider: 'provider-a', model: 'shared-model' },
    ]),
  })
  await settle()
  expect(groupHeadings(overlaySeat)).toEqual(['Recently used', 'Provider A'])
  const rows = modelRows(overlaySeat)
  expect(rows.map((row) => row.textContent)).toEqual(['Shared Model', 'Shared Model'])
  expect(rows.map((row) => row.title)).toEqual(['provider-a/shared-model', 'Shared Model'])
})

it('keeps sections out of filtered results and searches the catalog once', async () => {
  const { overlaySeat } = await openModelPane(catalog(), {
    modelSections: recentSection([{ provider: 'deepseek', model: 'flash' }]),
  })
  await settle()
  expect(groupHeadings(overlaySeat)).toEqual(['Recently used', 'DeepSeek', 'Anthropic'])

  const search = requireFound(searchBox(overlaySeat), 'the search box')
  await typeInto(search, 'flash')
  expect(groupHeadings(overlaySeat)).toEqual(['DeepSeek'])
  expect(modelRows(overlaySeat).map((row) => row.textContent)).toEqual(['DeepSeek Flash'])
})

it('opens the effort page after a section row selects a model with adjustable efforts', async () => {
  const { toolbar, overlaySeat, select } = await openModelPane(
    directoryState([deepseek, anthropic], { current: { provider: 'deepseek', model: 'chat' } }),
    { modelSections: recentSection([{ provider: 'deepseek', model: 'flash' }]) },
  )
  await settle()
  await click(modelRows(overlaySeat)[0] as HTMLButtonElement)

  expect(select).toHaveBeenLastCalledWith({
    provider: 'deepseek',
    model: 'flash',
    reasoningEffort: 'high',
  })
  expect(trigger(toolbar).getAttribute('aria-expanded')).toBe('true')
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('menu')
  expect(button('High', overlaySeat).getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(button('High', overlaySeat))
})

it('closes the menu when the selected section row offers no adjustable effort', async () => {
  const { toolbar, overlaySeat, select } = await openModelPane(
    directoryState([providerA, providerB]),
    {
      modelSections: recentSection([{ provider: 'provider-b', model: 'fixed' }]),
    },
  )
  await settle()
  await click(modelRows(overlaySeat)[0] as HTMLButtonElement)
  expect(select).toHaveBeenLastCalledWith({ provider: 'provider-b', model: 'fixed' })
  expect(trigger(toolbar).getAttribute('aria-expanded')).toBe('false')
})

it('remounts the menu on a session switch so a pending selection cannot page it', async () => {
  const selection = deferred<ModelSelection | undefined>()
  const store = memoryStore(directoryState([deepseek]))
  const mounted = await renderSelect({
    directory: store,
    select: async () => {
      store.set({
        ...store.getSnapshot(),
        status: 'selecting',
        pending: { provider: 'deepseek', model: 'chat' },
      })
      return selection.promise
    },
  })
  const seat = trigger(mounted.toolbar)
  await click(seat)
  await click(button('Model', mounted.overlaySeat))
  await click(button('DeepSeek Chat', mounted.overlaySeat))
  expect(seat.getAttribute('aria-busy')).toBe('true')

  await rerenderModelSelect({ ...mounted.props, sessionId: 'session-2' })
  await act(async () => selection.resolve({ provider: 'deepseek', model: 'flash' }))
  await settle()
  expect(trigger(mounted.toolbar).getAttribute('aria-expanded')).toBe('true')
  expect(menuSurface(mounted.overlaySeat).getAttribute('role')).toBe('menu')
})
