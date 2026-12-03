import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const React = (await import('react')).default
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const act = React.act
const { testHandles } = await import('../src/client/index.tsx')

let container
let root

function source(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function sessionsFor(agentPreset) {
  const sandboxMode = source('workspace-write')
  const preset = source(agentPreset)
  const events = source({ change: { kind: 'replace', entries: [] } })
  const session = {
    projections: {
      faceOf(key) {
        return key === 'sandboxMode' ? sandboxMode : preset
      },
    },
  }
  return {
    binding: () => ({ session, eventSource: events }),
  }
}

async function render(agentPreset, snapshotResponse) {
  const sessions = sessionsFor(agentPreset)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input) => {
      if (input === '/dsh-preset-kit/snapshot') {
        if (snapshotResponse instanceof Error) throw snapshotResponse
        return snapshotResponse
      }
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            value: {
              defaultMode: 'workspace-write',
              workspaceRoot: '/repo',
              revision: 0,
              deploymentRoots: [],
              grants: [],
              pending: [],
            },
          }
        },
      }
    }),
  )
  await act(async () => {
    root = createRoot(container)
    root.render(
      React.createElement(testHandles.WorkspaceMenu, {
        sessionId: 'session-1',
        sessions,
        t: (key) => (key === 'panel' ? 'Write scope' : key),
        logger: { warn: vi.fn() },
      }),
    )
    await Promise.resolve()
  })
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

it('hides Write scope only for a preset that disables its UI', async () => {
  await render('acp', {
    ok: true,
    async json() {
      return {
        revision: 1,
        presets: { acp: { features: { writeAccessUi: false } } },
        exclusiveProviders: {},
      }
    },
  })
  expect(container.querySelector('[aria-label="Write scope"]')).toBeNull()
})

it('keeps Write scope when preset-kit is unavailable', async () => {
  await render('acp', { ok: false, status: 404 })
  expect(container.querySelector('[aria-label="Write scope"]')).not.toBeNull()
})

it('keeps Write scope when the snapshot endpoint is unreachable', async () => {
  await render('acp', new TypeError('fetch failed'))
  expect(container.querySelector('[aria-label="Write scope"]')).not.toBeNull()
})

it('keeps Write scope when the active preset does not disable it', async () => {
  await render('personal', {
    ok: true,
    async json() {
      return {
        revision: 1,
        presets: { acp: { features: { writeAccessUi: false } } },
        exclusiveProviders: {},
      }
    },
  })
  expect(container.querySelector('[aria-label="Write scope"]')).not.toBeNull()
})
