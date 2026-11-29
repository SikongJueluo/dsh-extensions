import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config, JUDGE_OUTPUT_TOKENS, registerSettings } from '../src/settings.js'

const read = (input: Record<string, unknown>) => registerSettings({} as Context, Config(input))()

describe('judge output-token budget', () => {
  it('defaults to 8192 for a row written before the field existed', () => {
    expect(JUDGE_OUTPUT_TOKENS.default).toBe(8192)
    expect(read({ provider: 'p', model: 'm' }).maxOutputTokens).toBe(8192)
  })

  it('passes a configured in-range budget through to the judge settings', () => {
    expect(read({ maxOutputTokens: 4096 }).maxOutputTokens).toBe(4096)
  })

  it('rejects out-of-range and non-integer budgets instead of clamping them', () => {
    expect(() => Config({ maxOutputTokens: JUDGE_OUTPUT_TOKENS.min - 1 })).toThrow()
    expect(() => Config({ maxOutputTokens: JUDGE_OUTPUT_TOKENS.max + 1 })).toThrow()
    expect(() => Config({ maxOutputTokens: 4096.5 })).toThrow()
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
