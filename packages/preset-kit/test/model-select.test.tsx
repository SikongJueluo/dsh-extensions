// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelCatalog, ModelCatalogModel } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ModelDirectory } from '../src/client/model-directory.js'
import {
  button,
  callsFor,
  click,
  deferred,
  directoryState,
  memoryStore,
  menuSurface,
  mountModelSelect,
  requireFound,
  pressKey,
  providerGroup,
  renderSelect,
  sectionsRegistry,
  settle,
  trigger,
  unmountModelSelect,
  type LabelOwner,
  type OptionsOwner,
  type RenderOptions,
} from './model-menu-fixtures.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const labelSeat = (owner: LabelOwner) => (
  <span data-label-placement={owner.placement} data-label-selected={String(owner.selected)}>
    {owner.model.name}
  </span>
)

const flash: ModelCatalogModel = {
  id: 'flash',
  name: 'DeepSeek-V4.1-Flash with a very long model name',
  badge: { text: 'Preview' },
  reasoning: {
    defaultEffort: 'high',
    efforts: [
      { id: 'high', name: 'High' },
      { id: 'low', name: 'Low' },
    ],
  },
}
const chat: ModelCatalogModel = { id: 'chat', name: 'DeepSeek Chat' }
const deepseek = providerGroup('deepseek', 'DeepSeek', [flash, chat])
const catalogFailure = {
  id: 'chatgpt',
  name: 'ChatGPT (OpenAI)',
  message: 'ChatGPT backend unreachable at https://chatgpt.com/backend-api/codex: fetch failed',
}

const catalogToast = (within: ParentNode): HTMLElement | null =>
  within.querySelector<HTMLElement>('[data-model-toast-viewport] [role="dialog"]')

async function renderMenu(options: RenderOptions = {}) {
  return renderSelect({ state: directoryState([deepseek]), ...options })
}

afterEach(async () => {
  await unmountModelSelect()
  vi.unstubAllGlobals()
})

it('shows the full selection on the trigger and submits effort and model from the root menu', async () => {
  const { toolbar, overlaySeat, select } = await renderMenu()
  const seat = trigger(toolbar)
  expect(seat.getAttribute('aria-label')).toBe(
    'DeepSeek-V4.1-Flash with a very long model name · High',
  )
  expect(seat.getAttribute('aria-haspopup')).toBe('menu')
  expect(seat.getAttribute('aria-expanded')).toBe('false')

  await click(seat)
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  await click(button('Effort', overlaySeat))
  await click(button('Low', overlaySeat))
  expect(select).toHaveBeenLastCalledWith({
    provider: 'deepseek',
    model: 'flash',
    reasoningEffort: 'low',
  })
  expect(seat.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(seat)
  expect(seat.getAttribute('aria-label')).toContain(' · Low')

  await click(seat)
  await click(button('Model', overlaySeat))
  await click(button('DeepSeek Chat', overlaySeat))
  expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek', model: 'chat' })
  expect(seat.getAttribute('aria-label')).toBe('DeepSeek Chat')
  await click(seat)
  expect(overlaySeat.textContent).not.toContain('Effort')
})

it('returns from the effort pane to its opener, then closes with focus on the trigger', async () => {
  const { toolbar, overlaySeat } = await renderMenu()
  const seat = trigger(toolbar)
  await click(seat)
  await click(button('Effort', overlaySeat))
  expect(document.activeElement).toBe(button('High', overlaySeat))
  await pressKey(button('High', overlaySeat), 'Escape')
  expect(document.activeElement).toBe(button('Effort', overlaySeat))
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  await pressKey(button('Effort', overlaySeat), 'Escape')
  expect(seat.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(seat)
})

it('submits the current route again and opens the effort page for the effective model', async () => {
  const { toolbar, overlaySeat, select } = await renderMenu()
  const seat = trigger(toolbar)
  await click(seat)
  await click(button('Model', overlaySeat))
  await click(button('DeepSeek-V4.1', overlaySeat))
  expect(select).toHaveBeenCalledExactlyOnceWith({
    provider: 'deepseek',
    model: 'flash',
    reasoningEffort: 'high',
  })
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  expect(menuSurface(overlaySeat).getAttribute('role')).toBe('menu')
  expect(button('High', overlaySeat).getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(button('High', overlaySeat))
})

it('keeps a rejected selection in the open menu without widening the closed toolbar', async () => {
  const message = 'Session is locked by another writer'
  const store = memoryStore(directoryState([deepseek]))
  const { toolbar, overlaySeat } = await renderSelect({
    directory: store,
    select: async () => {
      store.set({ ...store.getSnapshot(), status: 'error', error: message, pending: null })
      throw new Error(message)
    },
  })
  const seat = trigger(toolbar)
  await click(seat)
  await click(button('Model', overlaySeat))
  await click(button('DeepSeek Chat', overlaySeat))
  expect(seat.getAttribute('aria-expanded')).toBe('true')
  expect(
    overlaySeat.querySelector('[data-model-toast-viewport][aria-live="polite"] [role="dialog"]')
      ?.textContent,
  ).toContain(message)
  await click(seat)
  expect(toolbar.querySelectorAll('button')).toHaveLength(1)
  expect(toolbar.querySelector('[role="alert"]')).toBeNull()
})

it.each([false, true])(
  'leaves a late model selection on its original menu visit (reopen: %s)',
  async (reopen) => {
    const selection = deferred<undefined>()
    const effective = { provider: 'deepseek', model: 'flash', reasoningEffort: 'high' }
    const store = memoryStore(directoryState([deepseek]))
    const { toolbar, overlaySeat } = await renderSelect({
      directory: store,
      select: async () => {
        store.set({ ...store.getSnapshot(), status: 'selecting', pending: effective })
        await selection.promise
        store.set({ ...store.getSnapshot(), status: 'ready', current: effective, pending: null })
        return effective
      },
    })
    const seat = trigger(toolbar)
    await click(seat)
    await click(button('Model', overlaySeat))
    await click(button(flash.name, overlaySeat))
    expect(seat.getAttribute('aria-busy')).toBe('true')
    await click(seat)
    expect(seat.getAttribute('aria-expanded')).toBe('false')
    if (reopen) await click(seat)
    await act(async () => selection.resolve(undefined))
    expect(seat.getAttribute('aria-expanded')).toBe(String(reopen))
    if (reopen) expect(button('Model', overlaySeat)).toBeTruthy()
  },
)

it.each(['refresh first', 'selection first', 'refresh fails'])(
  'keeps the selection locked and shows a writer-held error while the catalog refreshes (%s)',
  async (order) => {
    const sessionId = SessionId('session-1')
    const catalog: ModelCatalog = {
      default: { provider: 'deepseek', model: 'flash' },
      routableProviders: ['deepseek'],
      groups: [deepseek],
      failures: [],
    }
    const attempted = { provider: 'deepseek', model: 'chat' }
    const failure = {
      ok: false as const,
      error: new RemoteError('session/writer-held', 'Session is locked by another writer', {
        sessionId,
      }),
    }
    const selecting = deferred<typeof failure>()
    const refreshing = deferred<ModelCatalog>()
    const loadCatalog = vi.fn(async () => catalog)
    const remote = {
      modelCatalog: async () => ({ ok: true, value: catalog }),
      selectModel: vi.fn(() => selecting.promise),
    }
    const binding = {
      sessionId,
      session: {
        projections: {
          faceOf: (name: string) => ({
            getSnapshot: () =>
              name === 'agentPreset' ? 'standard' : { next: null, lastUsed: null },
            subscribe: () => () => {},
          }),
        },
      },
    } as SessionBinding
    const directory = new ModelDirectory(
      { remote: { session: remote } } as unknown as Context,
      binding,
      loadCatalog,
      async () => ({ revision: 1, presets: {}, exclusiveProviders: {} }),
    )
    await directory.load()
    try {
      const { toolbar, overlaySeat } = await mountModelSelect({
        locked: false,
        available: true,
        directory: directory.store,
        sessionId,
        modelSections: sectionsRegistry(),
        load: () => {},
        select: (selection) => directory.selectEffective(selection),
        resolveText: String,
        renderSlot: ((name: string, owner: OptionsOwner, options?: { fallback?: unknown }) =>
          name === 'conversation.input.model.options' ? (
            <button type="button" role="menuitem" disabled={owner.locked}>
              Recent models
            </button>
          ) : (
            (options?.fallback ?? null)
          )) as never,
      })
      const seat = trigger(toolbar)
      await click(seat)
      await settle()
      expect(button('Recent models', overlaySeat).disabled).toBe(false)
      await click(button('Model', overlaySeat))
      await click(button('DeepSeek Chat', overlaySeat))
      expect(remote.selectModel).toHaveBeenCalledExactlyOnceWith({ sessionId, ...attempted })
      await click(button('Back · Model', overlaySeat))
      await settle()
      expect(directory.store.getSnapshot()).toMatchObject({
        status: 'selecting',
        pending: attempted,
      })
      expect(seat.getAttribute('aria-busy')).toBe('true')
      expect(seat.querySelector('[data-state="ongoing"]')).not.toBeNull()

      loadCatalog.mockReturnValueOnce(refreshing.promise)
      let refresh = Promise.resolve(directory.store.getSnapshot())
      await act(async () => {
        refresh = directory.load()
      })
      refresh.catch(() => {})

      if (order === 'refresh first') {
        await act(async () => refreshing.resolve(catalog))
        await settle()
        expect(button('Recent models', overlaySeat).disabled).toBe(true)
        expect(directory.store.getSnapshot()).toMatchObject({
          status: 'selecting',
          pending: attempted,
        })
      }
      await act(async () => selecting.resolve(failure))
      if (order === 'selection first') await act(async () => refreshing.resolve(catalog))
      if (order === 'refresh fails') {
        await act(async () => refreshing.reject(new Error('Catalog refresh failed')))
      }
      await settle()
      expect(directory.store.getSnapshot()).toMatchObject({
        status: 'error',
        pending: null,
        error: failure.error.message,
      })
      expect(seat.getAttribute('aria-busy')).toBe('false')
      expect(seat.getAttribute('aria-expanded')).toBe('true')
      expect(
        overlaySeat.querySelector('[data-model-toast-viewport][aria-live="polite"] [role="dialog"]')
          ?.textContent,
      ).toContain(failure.error.message)
      expect(button('Recent models', overlaySeat).disabled).toBe(false)
    } finally {
      directory.dispose()
    }
  },
)

it('retries the catalog failure from its toast instead of leaving it on screen', async () => {
  const load = vi.fn(() => {})
  const store = memoryStore(directoryState([deepseek], { failures: [catalogFailure] }))
  const { toolbar, overlaySeat } = await renderSelect({ directory: store, load })
  const seat = trigger(toolbar)
  await click(seat)
  await settle()
  const toast = requireFound(catalogToast(overlaySeat), 'the catalog failure toast')
  expect(toast.textContent).toContain(catalogFailure.message)

  const attempts = load.mock.calls.length
  await click(button('Retry', toast))
  await settle()
  expect(load.mock.calls.length).toBe(attempts + 1)
  expect(catalogToast(overlaySeat)).toBeNull()

  await click(seat)
  await click(seat)
  await settle()
  expect(catalogToast(overlaySeat)).toBeNull()
})

it('reopens the catalog toast only for a changed failure after a dismissal', async () => {
  const store = memoryStore(directoryState([deepseek], { failures: [catalogFailure] }))
  const { toolbar, overlaySeat } = await renderSelect({ directory: store })
  const seat = trigger(toolbar)
  await click(seat)
  await settle()
  const toast = requireFound(catalogToast(overlaySeat), 'the catalog failure toast')
  await click(
    requireFound(
      toast.querySelector<HTMLElement>('[aria-label="Dismiss notification"]'),
      'the toast dismiss button',
    ),
  )
  await settle()
  expect(catalogToast(overlaySeat)).toBeNull()

  await click(seat)
  await click(seat)
  await settle()
  expect(catalogToast(overlaySeat)).toBeNull()

  await act(async () =>
    store.set({
      ...store.getSnapshot(),
      failures: [{ ...catalogFailure, message: 'OpenAI request timed out' }],
    }),
  )
  await settle()
  expect(catalogToast(overlaySeat)?.textContent).toContain('OpenAI request timed out')
})

it('returns to the root menu if the current model stops offering reasoning', async () => {
  const { toolbar, overlaySeat, select, store } = await renderMenu()
  await click(trigger(toolbar))
  await click(button('Effort', overlaySeat))
  await act(async () =>
    store.set({ ...store.getSnapshot(), current: { provider: 'deepseek', model: 'chat' } }),
  )
  expect(overlaySeat.textContent).not.toContain('Effort')
  expect(overlaySeat.textContent).not.toContain('Default')
  expect(overlaySeat.textContent).toContain('Model')
  expect(document.activeElement).toBe(button('Model', overlaySeat))
  expect(select).not.toHaveBeenCalled()
})

it('renders the label seat for the trigger, the root value, and every model row', async () => {
  const { toolbar, overlaySeat, calls } = await renderMenu({
    contributions: { label: labelSeat },
  })
  const triggerLabel = requireFound(
    toolbar.querySelector('[data-label-placement="trigger"]'),
    'the trigger label',
  )
  expect(triggerLabel.closest('.dshx-root')).toBeNull()
  const triggerCall = callsFor(calls, 'conversation.input.model.label').find(
    (call) => (call.owner as LabelOwner).placement === 'trigger',
  )
  expect(triggerCall?.owner).toMatchObject({
    placement: 'trigger',
    selected: true,
    provider: { id: 'deepseek', name: 'DeepSeek' },
    model: { id: 'flash' },
  })

  await click(trigger(toolbar))
  const menuLabel = requireFound(
    overlaySeat.querySelector('[data-label-placement="menu"]'),
    'the root-menu label',
  )
  expect(menuLabel.closest('.dshx-root')).toBeNull()
  await click(button('Model', overlaySeat))
  const optionCalls = callsFor(calls, 'conversation.input.model.label').filter(
    (call) => (call.owner as LabelOwner).placement === 'option',
  )
  expect(optionCalls).toHaveLength(2)
  expect(optionCalls.map((call) => (call.owner as LabelOwner).selected)).toEqual([true, false])
  expect(optionCalls[1]?.owner).toMatchObject({
    placement: 'option',
    provider: { id: 'deepseek', name: 'DeepSeek' },
    model: { id: 'chat', name: 'DeepSeek Chat' },
  })
})

it('falls back to the catalog label with the badge for an unregistered label seat', async () => {
  const { toolbar, overlaySeat } = await renderMenu()
  const seat = trigger(toolbar)
  expect(seat.textContent).toContain('DeepSeek-V4.1-Flash with a very long model name')
  expect(seat.textContent).toContain('Preview')
  expect(seat.textContent).toContain('High')
  await click(seat)
  expect(overlaySeat.textContent).toContain('Preview')
})
