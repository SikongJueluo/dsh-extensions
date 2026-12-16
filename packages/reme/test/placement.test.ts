/** @module reme/test/placement */

import { describe, expect, it } from 'vitest'
import { placePanel } from '../src/client/placement.js'

const viewport = { width: 1280, height: 800 }

const trigger = { left: 600, top: 400, right: 633, bottom: 428 }

describe('placePanel', () => {
  it('opens below the trigger when that side fits', () => {
    expect(placePanel(trigger, { width: 360, height: 168 }, viewport)).toEqual({
      left: 600,
      top: 432,
    })
  })

  it('flips above the trigger when only the upper side fits', () => {
    const low = { left: 600, top: 700, right: 633, bottom: 728 }
    expect(placePanel(low, { width: 360, height: 168 }, viewport)).toEqual({
      left: 600,
      top: 528,
    })
  })

  it('keeps the lower side and clamps to the window when neither side fits', () => {
    const middle = { left: 600, top: 340, right: 633, bottom: 368 }
    expect(placePanel(middle, { width: 360, height: 420 }, viewport)).toEqual({
      left: 600,
      top: 368,
    })
  })

  it('clamps horizontally inside the 12px window margin', () => {
    const right = { left: 1100, top: 400, right: 1133, bottom: 428 }
    expect(placePanel(right, { width: 360, height: 168 }, viewport).left).toBe(908)
    const left = { left: 2, top: 400, right: 35, bottom: 428 }
    expect(placePanel(left, { width: 360, height: 168 }, viewport).left).toBe(12)
  })

  it('stays finite for an unlaid-out panel', () => {
    const placement = placePanel(
      { left: 0, top: 0, right: 0, bottom: 0 },
      { width: 0, height: 0 },
      { width: 0, height: 0 },
    )
    expect(placement).toEqual({ left: 12, top: 12 })
  })
})
