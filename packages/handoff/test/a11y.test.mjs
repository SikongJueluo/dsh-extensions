// @vitest-environment jsdom
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false })

const React = (await import('react')).default
const act = React.act
const axe = (await import('axe-core')).default
const { testHandles: T } = await import('../src/client/index.tsx')

const RULES = ['button-name', 'aria-allowed-attr']

/** Each visible text run a control carries, used to prove its accessible name keeps them (WCAG 2.5.3). */
function visibleWords(element) {
  const runs = []
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? '').trim()
    if (text.length > 0) runs.push(text)
  }
  return runs
}

const SESSIONS = [
  { id: 's-live', title: 'Live one', updatedAt: 2, running: false, live: true, blank: false },
  { id: 's-cold', title: 'Cold one', updatedAt: 1, running: true, live: false, blank: false },
]

function request(overrides = {}) {
  return {
    id: 'req-a11y',
    task: 'check the card for assistive technology',
    inherited: { provider: 'deepseek', model: 'chat' },
    fallback: { provider: 'deepseek', model: 'chat' },
    defaultChoice: { kind: 'inherit' },
    preset: { options: [{ id: 'preset-a', name: 'Preset A' }], default: { kind: 'inherit' } },
    review: { defaultRounds: 5 },
    agency: { team: true, goal: true },
    deliveryAvailable: true,
    origin: { id: 'origin', title: 'origin', path: '/repo' },
    switchWorkspace: false,
    createWorkspace: false,
    ...overrides,
  }
}

function operations() {
  return {
    pending: () => Promise.resolve({ requests: [] }),
    choose: () => Promise.resolve({ ok: true }),
    cancel: () => Promise.resolve({ ok: true }),
    workspaces: () => Promise.resolve({ ok: true, workspaces: [] }),
    createWorkspace: () => Promise.resolve({ ok: true }),
    sessions: () => Promise.resolve({ ok: true, sessions: SESSIONS }),
    models: () => Promise.resolve({ ok: true, groups: [] }),
  }
}

let container
let root

async function renderPicker(req) {
  await act(async () => {
    root = createRoot(container)
    root.render(
      React.createElement(T.Picker, { request: req, operations: operations(), onSettled() {} }),
    )
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** axe covers the name-exists half; the name-keeps-visible-words half is a local rule because jsdom cannot check layout. */
async function problems() {
  const report = await axe.run(container, { runOnly: { type: 'rule', values: RULES } })
  const found = report.violations.map((entry) => `${entry.id}: ${entry.nodes.length} node(s)`)
  for (const element of container.querySelectorAll('[aria-label]')) {
    const label = element.getAttribute('aria-label') ?? ''
    for (const run of visibleWords(element)) {
      if (!label.includes(run)) found.push(`label-in-name: "${label}" hides "${run}"`)
    }
  }
  return found
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
})

describe('card accessibility', () => {
  it('names every control in a new-session card', async () => {
    await renderPicker(request())
    expect(await problems()).toEqual([])
  })

  it('names the mode toggle and keeps its visible words', async () => {
    await renderPicker(request())
    const toggle = container.querySelector('[aria-label="目标：新建或投递"]')
    expect(toggle).not.toBeNull()
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(await problems()).toEqual([])
  })
})
