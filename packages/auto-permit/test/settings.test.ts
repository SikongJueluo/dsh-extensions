import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config, registerSettings } from '../src/settings.js'

const read = (input: Record<string, unknown>) => registerSettings({} as Context, Config(input))()

describe('approval deadline', () => {
  it('uses 45 seconds for an existing row and ignores its former token setting', () => {
    const settings = read({ provider: 'p', model: 'm', maxOutputTokens: 4096 })
    expect(settings.timeoutMs).toBe(45_000)
    expect(settings).not.toHaveProperty('maxOutputTokens')
    expect(Config.dict).not.toHaveProperty('maxOutputTokens')
  })

  it('reads the configured duration in milliseconds', () => {
    expect(read({ timeoutMs: 90_000 }).timeoutMs).toBe(90_000)
  })

  it.each([0, -1, 1.5, 2 ** 31])('rejects unsupported timer duration %d', (timeoutMs) => {
    expect(() => Config({ timeoutMs })).toThrow()
  })
})

describe('trusted wrapper declarations', () => {
  it('defaults to an empty declaration map on a row that predates the field', () => {
    expect(read({ provider: 'p', model: 'm' }).trustedWrappers).toEqual({})
    expect(read({ provider: 'p', model: 'm', trustedWrappers: {} }).trustedWrappers).toEqual({})
  })

  it('reads descriptions and normalizes an omitted path list', () => {
    expect(
      read({
        trustedWrappers: {
          'vivado-run': { description: 'Runs a Vivado CLI command in the local distrobox.' },
        },
      }).trustedWrappers,
    ).toEqual({
      'vivado-run': {
        description: 'Runs a Vivado CLI command in the local distrobox.',
        paths: [],
      },
    })
  })

  it('keeps declared absolute entries', () => {
    expect(
      read({
        trustedWrappers: {
          'vivado-run': {
            description: 'Runs a Vivado CLI command in the local distrobox.',
            paths: ['/run/current-system/sw/bin/vivado-run'],
          },
        },
      }).trustedWrappers,
    ).toEqual({
      'vivado-run': {
        description: 'Runs a Vivado CLI command in the local distrobox.',
        paths: ['/run/current-system/sw/bin/vivado-run'],
      },
    })
  })

  it('rejects entries that could never be matched by a bare command name', () => {
    for (const key of ['./vivado-run', 'scripts/vivado-run', '/run/bin/vivado-run', '-x', 'a b']) {
      expect(() => Config({ trustedWrappers: { [key]: { description: 'd' } } }), key).toThrow()
    }
  })

  it('rejects declarations without semantics or with relative entries', () => {
    expect(() => Config({ trustedWrappers: { 'vivado-run': {} } })).toThrow()
    expect(() => Config({ trustedWrappers: { 'vivado-run': { description: '' } } })).toThrow()
    expect(() =>
      Config({ trustedWrappers: { 'vivado-run': 'runs vivado' } as unknown as never }),
    ).toThrow()
    expect(() =>
      Config({
        trustedWrappers: { 'vivado-run': { description: 'd', paths: ['bin/vivado-run'] } },
      }),
    ).toThrow()
  })
})
