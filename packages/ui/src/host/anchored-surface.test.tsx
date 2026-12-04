// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createRef, type ReactElement, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { AnchoredSurface } from './anchored-surface'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const hostDir = import.meta.dirname

/** Read the surface stylesheet without a CSS engine to inspect declared placement. */
function surfaceCss(): string {
  return readFileSync(join(hostDir, 'anchored-surface.css'), 'utf8').replaceAll(
    /\/\*[\s\S]*?\*\//gu,
    '',
  )
}

/** Return the body of the first rule whose selector matches `pattern`. */
function ruleBody(pattern: RegExp): string {
  const body = pattern.exec(surfaceCss())?.[1]
  if (body === undefined) throw new Error(`missing rule ${String(pattern)}`)
  return body
}

function requireFound<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${what}`)
  return value
}

let container!: HTMLDivElement
let root!: ReturnType<typeof createRoot>

function setup(element: ReactElement) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(element))
}

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount())
    root = undefined as never
  }
  container?.remove()
})

function SurfaceDemo({
  anchor,
  open,
  align,
}: {
  anchor: RefObject<HTMLButtonElement>
  open: boolean
  align?: 'start' | 'end'
}) {
  return (
    <>
      <button ref={anchor} type="button">
        Model
      </button>
      {open ? (
        <AnchoredSurface anchor={anchor} align={align} role="menu" aria-label="models">
          <button type="button" role="menuitem">
            gpt-5
          </button>
        </AnchoredSurface>
      ) : null}
    </>
  )
}

function surface(): HTMLElement {
  return requireFound(document.querySelector<HTMLElement>('.dshx-anchored-surface'), 'surface')
}

describe('AnchoredSurface', () => {
  it('binds the surface to its anchor and passes other props through', () => {
    const anchor = createRef<HTMLButtonElement>()
    setup(<SurfaceDemo anchor={anchor} open />)
    const trigger = requireFound(anchor.current, 'trigger')
    const name = trigger.style.getPropertyValue('anchor-name')
    expect(name.startsWith('--dshx-anchored-')).toBe(true)

    const card = surface()
    expect(card.style.getPropertyValue('position-anchor')).toBe(name)
    expect(card.getAttribute('role')).toBe('menu')
    expect(card.getAttribute('aria-label')).toBe('models')
    expect(card.querySelector('[role="menuitem"]')).not.toBeNull()
  })

  it('opens above the trigger and flips below before clamping to the window', () => {
    const base = ruleBody(/(?:^|\n)\.dshx-anchored-surface \{([\s\S]*?)\n\}/u)
    expect(base).toMatch(/top:\s*auto/u)
    expect(base).toMatch(/bottom:\s*max\(12px, calc\(anchor\(top\)/u)
    expect(base).toMatch(
      /position-try-fallbacks:\s*--dshx-anchored-surface-below,\s*--dshx-anchored-surface-window;/u,
    )

    const below = ruleBody(/@position-try --dshx-anchored-surface-below \{([\s\S]*?)\n\}/u)
    expect(below).toMatch(/anchor\(bottom\)/u)
    expect(below).toMatch(/bottom:\s*auto/u)

    const window = ruleBody(/@position-try --dshx-anchored-surface-window \{([\s\S]*?)\n\}/u)
    expect(window).toMatch(/top:\s*var\(--dshx-anchored-surface-window-top\)/u)
    expect(window).toMatch(/bottom:\s*12px/u)
    expect(window).toMatch(/left:\s*12px/u)
    expect(window).toMatch(/right:\s*12px/u)
  })

  it('marks start and end alignment and follows the matching anchor edge', () => {
    const anchor = createRef<HTMLButtonElement>()
    setup(<SurfaceDemo anchor={anchor} open />)
    expect(surface().dataset.anchorAlign).toBe('start')

    expect(ruleBody(/(?:^|\n)\.dshx-anchored-surface \{([\s\S]*?)\n\}/u)).toMatch(
      /left:\s*max\(12px, anchor\(left\)\)/u,
    )
    const end = ruleBody(/\[data-anchor-align='end'\] \{([\s\S]*?)\n\}/u)
    expect(end).toMatch(/right:\s*max\(12px, anchor\(right\)\)/u)
    expect(end).toMatch(/justify-self:\s*safe end/u)

    act(() => root.render(<SurfaceDemo anchor={anchor} open align="end" />))
    expect(surface().dataset.anchorAlign).toBe('end')
  })

  it('restores a prior anchor name when the surface unmounts', async () => {
    const anchor = createRef<HTMLButtonElement>()
    setup(<SurfaceDemo anchor={anchor} open={false} />)
    const trigger = requireFound(anchor.current, 'trigger')
    trigger.style.setProperty('anchor-name', '--preexisting')
    await act(async () => root.render(<SurfaceDemo anchor={anchor} open />))
    expect(trigger.style.getPropertyValue('anchor-name')).not.toBe('--preexisting')
    await act(async () => root.render(<SurfaceDemo anchor={anchor} open={false} />))
    expect(trigger.style.getPropertyValue('anchor-name')).toBe('--preexisting')
  })
})
