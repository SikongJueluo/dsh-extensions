/** @module reme/client/placement */

/** Trigger border box in viewport coordinates. */
export interface AnchorBox {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** Measured panel size before placement. */
export interface PanelSize {
  readonly width: number
  readonly height: number
}

/** Viewport size in CSS pixels. */
export interface ViewportSize {
  readonly width: number
  readonly height: number
}

/** Fixed offsets for a panel positioned against the viewport. */
export interface PanelPlacement {
  readonly left: number
  readonly top: number
}

const GAP = 4

const MARGIN = 12

/**
 * Place the panel below the trigger, above it when only above fits, then clamp both edges.
 * CSS anchors resolve against the trigger's containing block, which is the chat scroller
 * here, so a scrolled trigger would collapse the card to the window fallback.
 * @param anchor - trigger border box in viewport coordinates.
 * @param panel - measured panel size.
 * @param viewport - viewport size in CSS pixels.
 * @returns Offsets for a fixed panel, relative to the viewport.
 */
export function placePanel(
  anchor: AnchorBox,
  panel: PanelSize,
  viewport: ViewportSize,
): PanelPlacement {
  const below = anchor.bottom + GAP
  const above = anchor.top - GAP - panel.height
  const fitsBelow = below + panel.height <= viewport.height - MARGIN
  const fitsAbove = above >= MARGIN
  const preferred = fitsBelow || !fitsAbove ? below : above
  const maxLeft = Math.max(MARGIN, viewport.width - MARGIN - panel.width)
  const maxTop = Math.max(MARGIN, viewport.height - MARGIN - panel.height)
  return {
    left: Math.min(Math.max(anchor.left, MARGIN), maxLeft),
    top: Math.min(Math.max(preferred, MARGIN), maxTop),
  }
}
