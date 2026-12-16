/** @module .storybook/preview */
import { useEffect, useRef } from 'react'
import type { Preview } from '@storybook/react-vite'
import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives'
import './preview.css'

const SVG_NS = 'http://www.w3.org/2000/svg'

const DROPPED_ATTRIBUTES = new Set(['width', 'height', 'xmlns', 'class', 'aria-hidden'])

/** Stand-in for the host document icon sprite, which ui-theme injects in the app. */
function IconSprite() {
  const host = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const sprite = host.current
    if (sprite === null) return
    for (const [id, markup] of Object.entries(ICON_SYMBOLS)) {
      const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
      const symbol = document.createElementNS(SVG_NS, 'symbol')
      for (const { name, value } of root.attributes) {
        if (!DROPPED_ATTRIBUTES.has(name)) symbol.setAttribute(name, value)
      }
      symbol.id = id
      symbol.append(...[...root.childNodes].map((node) => document.importNode(node, true)))
      sprite.append(symbol)
    }
  }, [])
  return (
    <svg
      ref={host}
      aria-hidden="true"
      style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }}
    />
  )
}

const preview: Preview = {
  parameters: {
    layout: 'padded',
    controls: { expanded: false },
  },
  globalTypes: {
    theme: {
      description: 'DSH theme tokens',
      defaultValue: 'dark',
      toolbar: {
        icon: 'mirror',
        items: [
          { value: 'light', title: 'Light' },
          { value: 'dark', title: 'Dark' },
        ],
        dynamicTitle: true,
      },
    },
  },
  decorators: [
    (Story, context) => {
      const theme = typeof context.globals.theme === 'string' ? context.globals.theme : 'dark'
      return (
        <div className="storybook-canvas" data-theme={theme}>
          <IconSprite />
          <Story />
        </div>
      )
    },
  ],
}

export default preview
