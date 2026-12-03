// @vitest-environment jsdom
import * as React from 'react'
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { en } from '../src/client/locales.js'
import { ModelSelect } from '../src/client/model-select.js'
import type { ModelDirectoryState } from '../src/client/model-directory.js'
import { createOverlayTarget } from '../src/client/overlay-target.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })

const group = {
  id: 'deepseek',
  name: 'DeepSeek',
  models: [
    {
      id: 'flash',
      name: 'DeepSeek-V4.1-Flash with a very long model name',
      reasoning: {
        defaultEffort: 'high',
        efforts: [
          { id: 'high', name: 'High' },
          { id: 'low', name: 'Low' },
        ],
      },
    },
    { id: 'chat', name: 'DeepSeek Chat' },
  ],
}
const ready: ModelDirectoryState = {
  current: { provider: 'deepseek', model: 'flash' },
  groups: [group],
  failures: [],
  status: 'ready',
  pending: null,
  error: null,
}

let root: ReturnType<typeof createRoot> | undefined
let container: HTMLDivElement | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  container?.remove()
  container = undefined
})

type SelectProps = ComponentProps<typeof ModelSelect>
type OptionsOwner = Pick<
  PropsRuntime<'conversation.input.model.options'>,
  'dismiss' | 'reportFailure'
>

async function renderModelSelect(initial = ready, selectionError?: string) {
  const host = document.createElement('div')
  document.body.append(host)
  container = host
  const overlay = createOverlayTarget()
  const mounted = createRoot(host)
  root = mounted
  let state = initial
  const listeners = new Set<() => void>()
  const setState = (next: ModelDirectoryState) => {
    state = next
    for (const listener of listeners) listener()
  }
  const select = vi.fn(async (current: ModelSelection) => {
    if (selectionError !== undefined) {
      setState({ ...state, status: 'error', error: selectionError })
      throw new Error(selectionError)
    }
    setState({ ...state, current, status: 'ready', error: null })
  })
  const teamwork = vi.fn(() => {})
  const openRecent = vi.fn()
  const props: SelectProps = {
    locked: false,
    available: true,
    overlayTarget: overlay.store,
    directory: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    load: () => {},
    select,
    resolveText: String,
    t: (key, params) =>
      en[key].replaceAll(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name])),
    renderSlot: (name, owner, options) => {
      if (name !== 'conversation.input.model.options') return options?.fallback ?? null
      const { dismiss, reportFailure } = owner as OptionsOwner
      return (
        <>
          <button type="button" role="switch" aria-checked="false" onClick={teamwork}>
            Enable agent teamwork
          </button>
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
          <button
            type="button"
            role="menuitem"
            onClick={() => reportFailure('Options unavailable')}
          >
            Report failure
          </button>
        </>
      )
    },
  }
  await act(async () =>
    mounted.render(
      <>
        <div data-seat="toolbar">
          <ModelSelect {...props} />
        </div>
        <div data-seat="overlay">
          <overlay.OverlayTargetSlot />
        </div>
      </>,
    ),
  )
  const toolbar = host.querySelector('[data-seat="toolbar"]')
  const target = host.querySelector('[data-seat="overlay"]')
  if (toolbar === null || target === null) throw new Error('Expected both slot seats')
  return { toolbar, target, select, teamwork, openRecent, setState }
}

function button(label: string, within: ParentNode = document) {
  const matching = Array.from(within.querySelectorAll('button')).find((item) =>
    item.textContent?.trim().startsWith(label),
  )
  if (matching === undefined) throw new Error(`Expected button starting with ${label}`)
  return matching
}

async function click(element: HTMLElement) {
  await act(async () => element.click())
}

async function pressKey(element: Element, name: string) {
  await act(async () => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
    )
  })
}

it('keeps both session options out of the toolbar and mounts them only in the open menu', async () => {
  const { toolbar, target } = await renderModelSelect()
  expect(toolbar.textContent).not.toContain('Enable agent teamwork')
  expect(toolbar.textContent).not.toContain('Recent models')
  expect(toolbar.querySelectorAll('button')).toHaveLength(1)
  const trigger = toolbar.querySelector('button')
  expect(trigger?.getAttribute('aria-expanded')).toBe('false')

  await act(async () => trigger?.click())
  expect(trigger?.getAttribute('aria-expanded')).toBe('true')
  const menu = target.querySelector('[role="menu"]')
  expect(toolbar.querySelector('[role="menu"]')).toBeNull()
  expect(menu?.textContent).toContain('Enable agent teamwork')
  expect(menu?.textContent).toContain('Recent models')

  await act(async () => trigger?.click())
  expect(trigger?.getAttribute('aria-expanded')).toBe('false')
  expect(document.body.textContent).not.toContain('Enable agent teamwork')
  expect(document.body.textContent).not.toContain('Recent models')
})

it('keeps the full selection in the trigger and submits model and effort from the root menu', async () => {
  const { toolbar, select } = await renderModelSelect()
  const trigger = button('DeepSeek-V4.1', toolbar)
  expect(trigger.getAttribute('aria-label')).toBe(
    'DeepSeek-V4.1-Flash with a very long model name · High',
  )
  await click(trigger)
  await click(button('Effort'))
  expect(document.body.textContent).not.toContain('Recent models')
  await click(button('Low'))
  expect(select).toHaveBeenLastCalledWith({
    provider: 'deepseek',
    model: 'flash',
    reasoningEffort: 'low',
  })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger)
  expect(trigger.getAttribute('aria-label')).toContain(' · Low')

  await click(trigger)
  await click(button('Model'))
  await click(button('DeepSeek Chat'))
  expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek', model: 'chat' })
  expect(trigger.getAttribute('aria-label')).toBe('DeepSeek Chat')
  await click(trigger)
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('Effort')
})

it('returns from the effort pane to its opener, then closes with focus on the trigger', async () => {
  const { toolbar } = await renderModelSelect()
  const trigger = button('DeepSeek-V4.1', toolbar)
  await click(trigger)
  await click(button('Effort'))
  expect(document.activeElement).toBe(button('High'))
  await pressKey(button('High'), 'Escape')
  expect(document.activeElement).toBe(button('Effort'))
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  await pressKey(button('Effort'), 'Escape')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger)
})

it('lets contributions act in place, report failures, and dismiss before a secondary overlay', async () => {
  const { toolbar, teamwork, openRecent } = await renderModelSelect()
  const trigger = button('DeepSeek-V4.1', toolbar)
  await click(trigger)
  await click(button('Enable agent teamwork'))
  expect(teamwork).toHaveBeenCalledOnce()
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  await click(button('Report failure'))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Options unavailable')
  await click(button('Recent models'))
  expect(openRecent).toHaveBeenCalledWith(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})

it('keeps a rejected model selection visible without widening the closed toolbar', async () => {
  const { toolbar } = await renderModelSelect(ready, 'Session is locked by another writer')
  const trigger = button('DeepSeek-V4.1', toolbar)
  await click(trigger)
  await click(button('Model'))
  await click(button('DeepSeek Chat'))
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'Session is locked by another writer',
  )
  await click(trigger)
  expect(toolbar.querySelectorAll('button')).toHaveLength(1)
  expect(toolbar.querySelector('[role="alert"]')).toBeNull()
})

it('does not let an earlier selection close a newly opened menu', async () => {
  const { toolbar, select, setState } = await renderModelSelect()
  let finish: (() => void) | undefined
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  select.mockImplementationOnce((selection) => {
    setState({ ...ready, pending: selection, status: 'selecting' })
    return pending
  })
  const trigger = button('DeepSeek-V4.1', toolbar)
  await click(trigger)
  await click(button('Model'))
  await click(button('DeepSeek Chat'))
  await click(trigger)
  await click(trigger)
  await act(async () => {
    setState({ ...ready, current: { provider: 'deepseek', model: 'chat' } })
    finish?.()
  })
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('[role="menu"]')?.textContent).toContain('Recent models')
})

it('returns to the root menu if the current model stops offering reasoning', async () => {
  const { toolbar, select, setState } = await renderModelSelect()
  await click(button('DeepSeek-V4.1', toolbar))
  await click(button('Effort'))
  await act(async () => setState({ ...ready, current: { provider: 'deepseek', model: 'chat' } }))
  const menu = document.querySelector('[role="menu"]')
  expect(menu?.textContent).not.toContain('Effort')
  expect(menu?.textContent).not.toContain('Default')
  expect(menu?.textContent).toContain('Recent models')
  expect(document.activeElement).toBe(button('Model'))
  expect(select).not.toHaveBeenCalled()
})

it('reports an empty catalog without adding another toolbar control', async () => {
  const { toolbar, target } = await renderModelSelect({ ...ready, current: null, groups: [] })
  const trigger = button('Select model', toolbar)
  expect(toolbar.querySelectorAll('button')).toHaveLength(1)
  await click(trigger)
  await click(button('Model', target))
  expect(target.querySelector('output')?.textContent).toBe('No models available.')
})
