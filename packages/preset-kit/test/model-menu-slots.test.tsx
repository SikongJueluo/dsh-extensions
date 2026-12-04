// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { ModelCatalogModel } from '@deepseek-ai/dsh-api-session-controller/types'
import {
  backings,
  button,
  callsFor,
  click,
  directoryState,
  groupHeadings,
  menuSurface,
  memoryStore,
  modelRows,
  optionsContribution,
  pressKey,
  providerGroup,
  renderSelect,
  requireFound,
  searchBox,
  statusText,
  teamPane,
  teamToggle,
  trigger,
  typeInto,
  unmountModelSelect,
  type OptionsOwner,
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

async function openModelPane(status: ReturnType<typeof directoryState>) {
  const mounted = await renderSelect({ state: status })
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
  expect(owner).toMatchObject({ locked: false })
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

it('dismisses before a secondary overlay and reports failures in the open menu', async () => {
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
  expect(overlaySeat.querySelector('[role="alert"]')?.textContent).toContain('Options unavailable')
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  expect(
    requireFound(overlaySeat.querySelector('[role="alert"]'), 'the alert').closest('.dshx-root'),
  ).not.toBeNull()
  expect(button('Report failure', overlaySeat).closest('.dshx-root')).toBeNull()

  await click(button('Recent models', overlaySeat))
  expect(openRecent).toHaveBeenCalledWith(seat)
  expect(seat.getAttribute('aria-expanded')).toBe('false')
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
