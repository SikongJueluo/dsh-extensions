// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecentDialogController } from '../src/client/recent-models.js'
import { MenuRecentModels } from '../src/client/recent.js'
import { deferred, recentAccessFixture } from './recent-fixtures.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })

const choice = {
  provider: 'provider-a',
  model: 'model-a',
  providerName: 'Provider A',
  modelName: 'Model A',
  usedAt: 1,
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const disposers: (() => void)[] = []

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount())
    root = undefined as never
  }
  container?.remove()
  for (const dispose of disposers.splice(0)) dispose()
})

function setup(load = vi.fn(async (_sessionId: string, _signal: AbortSignal) => [choice])) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const fixture = recentAccessFixture()
  disposers.push(fixture.access.dispose)
  const props = {
    sessionId: 'session-1',
    locked: false,
    dismiss: vi.fn(),
    reportFailure: vi.fn(),
    controller: createRecentDialogController(),
    services: { load, select: vi.fn() },
    access: fixture.access,
    t: (key: string) => key,
  }
  return { fixture, props, load }
}

function entry(): HTMLButtonElement {
  const button = container.querySelector('button')
  if (button === null) throw new Error('expected Recent entry')
  return button
}

describe('Recent model access', () => {
  it('does not load or show the entry until catalog and session selection access are granted', async () => {
    const { fixture, props, load } = setup()
    fixture.selection.set(true)
    await act(async () => root.render(<MenuRecentModels {...props} />))
    expect(load).not.toHaveBeenCalled()
    expect(container.textContent).toBe('')
    await act(async () => fixture.catalog.set(true))
    expect(load).toHaveBeenCalledTimes(1)
    expect(entry().textContent).toBe('entry')
  })

  it('suppresses the standalone entry when the menu lists model sections inline', async () => {
    const { fixture, props, load } = setup()
    fixture.grant()
    await act(async () => root.render(<MenuRecentModels {...props} inlineModelSections />))
    expect(load).not.toHaveBeenCalled()
    expect(container.textContent).toBe('')
  })

  it.each(['catalog', 'selection'] as const)(
    'can reopen after %s access is revoked during opening and later restored',
    async (permission) => {
      const opening = deferred<(typeof choice)[]>()
      const load = vi
        .fn(async (_sessionId: string, _signal: AbortSignal) => [choice])
        .mockImplementationOnce(async () => [choice])
        .mockImplementationOnce(() => opening.promise)
      const { fixture, props } = setup(load)
      fixture.grant()
      await act(async () => root.render(<MenuRecentModels {...props} />))
      act(() => entry().click())
      expect(entry().disabled).toBe(true)
      const oldSignal = load.mock.calls[1]?.[1]
      act(() => fixture[permission].set(false))
      expect(oldSignal?.aborted).toBe(true)
      expect(container.textContent).toBe('')
      await act(async () => fixture[permission].set(true))
      expect(entry().disabled).toBe(false)
      await act(async () => opening.resolve([]))
      expect(entry().textContent).toBe('entry')
      await act(async () => entry().click())
      expect(props.controller.getSnapshot()?.sessionId).toBe('session-1')
      expect(props.dismiss).toHaveBeenCalledTimes(1)
    },
  )

  it('aborts an old generation load and repulls after reconnect without accepting its late result', async () => {
    const pending = deferred<(typeof choice)[]>()
    const load = vi
      .fn(async (_sessionId: string, _signal: AbortSignal) => [choice])
      .mockImplementationOnce(() => pending.promise)
    const { fixture, props } = setup(load)
    fixture.grant()
    await act(async () => root.render(<MenuRecentModels {...props} />))
    const oldSignal = load.mock.calls[0]?.[1]
    act(() => fixture.connect(undefined))
    expect(oldSignal?.aborted).toBe(true)
    await act(async () => fixture.connect(2))
    expect(load).toHaveBeenCalledTimes(2)
    expect(entry().textContent).toBe('entry')
    await act(async () => pending.resolve([]))
    expect(entry().textContent).toBe('entry')
    expect(props.reportFailure).not.toHaveBeenCalled()
  })

  it('does not accept an old Session response after the menu switches Sessions', async () => {
    const pending = deferred<(typeof choice)[]>()
    const load = vi
      .fn(async (_sessionId: string, _signal: AbortSignal) => [choice])
      .mockImplementationOnce(() => pending.promise)
    const { fixture, props } = setup(load)
    fixture.grant()
    await act(async () => root.render(<MenuRecentModels {...props} />))
    await act(async () => root.render(<MenuRecentModels {...props} sessionId="session-2" />))
    await act(async () => pending.resolve([]))
    expect(entry().textContent).toBe('entry')
    await act(async () => entry().click())
    expect(props.controller.getSnapshot()?.sessionId).toBe('session-2')
  })
})
