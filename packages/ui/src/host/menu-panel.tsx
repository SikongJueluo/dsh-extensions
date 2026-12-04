/** @module host/menu-panel */

import { forwardRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
import type { MenuSurfaceProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { cn } from '../lib/cn'
import { AnchoredSurface } from './anchored-surface'
import './menu-panel.css'

export interface MenuPanelProps extends Omit<MenuSurfaceProps, 'children' | 'style'> {
  anchor: RefObject<HTMLElement | null>
  header?: ReactNode
  children: ReactNode
  footer?: ReactNode
  style?: CSSProperties
}

export const MenuPanel = forwardRef<HTMLDivElement, MenuPanelProps>(function MenuPanel(
  { anchor, header, children, footer, className, style, ...surface },
  ref,
) {
  return (
    <AnchoredSurface
      {...surface}
      anchor={anchor}
      ref={ref}
      className={cn('dshx-menu-panel', className)}
      style={style}
    >
      {header === undefined ? null : <div className="dshx-menu-panel-header">{header}</div>}
      <div className="dshx-menu-panel-viewport" role="presentation">
        {children}
      </div>
      {footer === undefined ? null : <div className="dshx-menu-panel-footer">{footer}</div>}
    </AnchoredSurface>
  )
})
