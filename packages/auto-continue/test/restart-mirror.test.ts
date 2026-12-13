import { describe, expect, it } from 'vitest'
import { mirrorIsFromProcess } from '../src/restart.js'

const identity = { pid: 42, boot: 'boot-a' }

describe('restart mirror identity', () => {
  it('treats a mirror written by the running process as a reload, not a restart', () => {
    expect(
      mirrorIsFromProcess({ version: 2, pid: 42, boot: 'boot-a', entries: [] }, identity),
    ).toBe(true)
  })

  it('treats another pid, another boot, a legacy file, or garbage as an earlier process', () => {
    expect(
      mirrorIsFromProcess({ version: 2, pid: 43, boot: 'boot-a', entries: [] }, identity),
    ).toBe(false)
    expect(
      mirrorIsFromProcess({ version: 2, pid: 42, boot: 'boot-b', entries: [] }, identity),
    ).toBe(false)
    expect(mirrorIsFromProcess({ version: 1, entries: [] }, identity)).toBe(false)
    expect(mirrorIsFromProcess(null, identity)).toBe(false)
    expect(mirrorIsFromProcess('running', identity)).toBe(false)
  })
})
