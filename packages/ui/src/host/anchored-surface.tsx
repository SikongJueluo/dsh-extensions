/** @module host/anchored-surface */

import { forwardRef, useId, useLayoutEffect, type CSSProperties, type RefObject } from 'react'
import { MenuSurface, type MenuSurfaceProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { cn } from '../lib/cn'
import './anchored-surface.css'

/**
 * Host menu material anchored to a trigger: above it first, a same-edge flip
 * below when it does not fit, then a window clamp. Other props pass through to
 * `MenuSurface`; the card owns its width, height, gap, and stacking level.
 */
export interface AnchoredSurfaceProps extends Omit<MenuSurfaceProps, 'style'> {
  anchor: RefObject<HTMLElement | null>
  align?: 'start' | 'end'
  style?: CSSProperties
}

export const AnchoredSurface = forwardRef<HTMLDivElement, AnchoredSurfaceProps>(
  function AnchoredSurface({ anchor, align = 'start', className, style, ...surface }, ref) {
    const anchorName = `--dshx-anchored-${useId().replaceAll(':', '')}`
    useLayoutEffect(() => {
      const element = anchor.current
      if (element === null) return undefined
      const previous = element.style.getPropertyValue('anchor-name')
      const priority = element.style.getPropertyPriority('anchor-name')
      element.style.setProperty('anchor-name', anchorName)
      return () => {
        element.style.setProperty('anchor-name', previous, priority)
      }
    }, [anchor, anchorName])

    return (
      <MenuSurface
        {...surface}
        ref={ref}
        className={cn('dshx-anchored-surface', className)}
        data-anchor-align={align}
        style={{ ...style, positionAnchor: anchorName }}
      />
    )
  },
)
