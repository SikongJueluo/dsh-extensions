// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ModelSectionRef } from '../src/model-sections-types.js'
import { ModelSectionsRegistry, useModelSections } from '../src/client/model-sections.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const refs: readonly ModelSectionRef[] = [
  { provider: 'provider-b', model: 'shared-model' },
  { provider: 'provider-a', model: 'shared-model' },
  { provider: 'provider-b', model: 'removed-model' },
]
const a = { id: 'provider-a', name: 'A', models: [{ id: 'shared-model', name: 'Model A' }] }
const b = { id: 'provider-b', name: 'B', models: [{ id: 'shared-model', name: 'Model B' }] }

let cleanup: (() => Promise<void>) | undefined

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
})

function sectionView() {
  const warn = vi.fn<(...args: unknown[]) => void>()
  const registry = new ModelSectionsRegistry({
    debug: () => {},
    info: () => {},
    warn,
    error: () => {},
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  function View({
    groups,
    sessionId,
  }: {
    groups: readonly ModelProviderGroup[]
    sessionId: string
  }) {
    return useModelSections(registry, sessionId, groups).map(({ id, title, rows }) => (
      <section key={id}>
        <h2>{title}</h2>
        {rows.map(({ group, model }) => (
          <div key={group.id}>{model.name}</div>
        ))}
      </section>
    ))
  }
  cleanup = () => act(async () => root.unmount())
  return {
    registry,
    container,
    warn,
    render: (groups: readonly ModelProviderGroup[], sessionId = 'original') =>
      act(async () => root.render(<View groups={groups} sessionId={sessionId} />)),
    rows: () => Array.from(container.querySelectorAll('section div'), (row) => row.textContent),
  }
}

it('keeps contributed order and exact routes in a mixed-provider section', async () => {
  const { registry, render, rows, container } = sectionView()
  const load = vi.fn(async () => refs)
  registry.register({ id: 'recent', title: () => 'Recently used', load })

  await render([a, b])
  expect(container.querySelector('h2')?.textContent).toBe('Recently used')
  expect(rows()).toEqual(['Model B', 'Model A'])
  await render([a])
  expect(rows()).toEqual(['Model A'])
  await render([])
  expect(container.querySelector('section')).toBeNull()
  expect(load).toHaveBeenCalledTimes(1)
})

it('clears on invalidation, ignores old results across sessions, and disposes on removal', async () => {
  const { registry, render, rows } = sectionView()
  let invalidate: (() => void) | undefined
  const unsubscribe = vi.fn<() => void>()
  const loads: {
    signal: AbortSignal
    sessionId: string
    resolve: (refs: readonly ModelSectionRef[]) => void
  }[] = []
  const unregister = registry.register({
    id: 'recent',
    title: 'Recently used',
    load: ({ sessionId, signal }) =>
      new Promise((resolve) => {
        loads.push({ signal, sessionId, resolve })
      }),
    subscribe: (_sessionId, onInvalidate) => {
      invalidate = onInvalidate
      return unsubscribe
    },
  })
  await render([a, b])
  await act(async () => loads[0]?.resolve(refs))
  expect(rows()).toEqual(['Model B', 'Model A'])
  await act(async () => invalidate?.())
  expect(rows()).toEqual([])
  expect(loads[0]?.signal.aborted).toBe(true)

  await render([a, b], 'switched')
  expect(loads.map((load) => load.sessionId)).toEqual(['original', 'original', 'switched'])
  expect(loads[1]?.signal.aborted).toBe(true)
  await act(async () => loads[1]?.resolve(refs))
  expect(rows()).toEqual([])
  await act(async () => loads[2]?.resolve(refs.slice(0, 1)))
  expect(rows()).toEqual(['Model B'])
  await act(async () => unregister())
  expect(rows()).toEqual([])
  expect(loads[2]?.signal.aborted).toBe(true)
  expect(unsubscribe).toHaveBeenCalledTimes(2)
})

it('rejects duplicate ids and reports a section load error without rendering an empty group', async () => {
  const { registry, render, rows, warn } = sectionView()
  const error = new Error('history request failed')
  const section = { id: 'recent', title: 'Recently used', load: () => Promise.reject(error) }
  registry.register(section)
  expect(() => registry.register(section)).toThrow('model section is already registered: recent')
  await render([a, b])
  expect(rows()).toEqual([])
  expect(warn).toHaveBeenCalledWith('model section load failed', { id: 'recent', error })
})
