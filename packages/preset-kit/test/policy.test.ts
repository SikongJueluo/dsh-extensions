import { describe, expect, it } from 'vitest'
import { checkModelPolicy, exclusiveProviderIndex, mergePolicies } from '../src/policy.js'

describe('preset policy resolution', () => {
  it('overlays configured features by key and model fields without discarding defaults', () => {
    const policy = mergePolicies(
      [
        {
          models: {
            allowProviders: ['acp-antigravity'],
            exclusive: true,
            default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
          },
          features: { writeAccessUi: false, handoffDefaultPreset: 'standard' },
        },
      ],
      {
        models: {
          default: { provider: 'acp-antigravity', model: 'gemini-4-neon-high' },
        },
        features: { handoffDefaultPreset: 'personal' },
      },
    )

    expect(policy).toEqual({
      models: {
        allowProviders: ['acp-antigravity'],
        exclusive: true,
        default: { provider: 'acp-antigravity', model: 'gemini-4-neon-high' },
      },
      features: { writeAccessUi: false, handoffDefaultPreset: 'personal' },
    })
  })

  it('allows a constrained route only in its exclusive preset', () => {
    const policies = {
      acp: mergePolicies([{ models: { allowProviders: ['acp-antigravity'], exclusive: true } }]),
      standard: mergePolicies([]),
    }
    const exclusive = exclusiveProviderIndex(policies)

    expect(
      checkModelPolicy(
        'acp',
        { provider: 'acp-antigravity', model: 'gemini-4-neon' },
        policies,
        exclusive,
      ),
    ).toEqual({ allowed: true })
    expect(
      checkModelPolicy(
        'acp',
        { provider: 'deepseek-official', model: 'deepseek-chat' },
        policies,
        exclusive,
      ),
    ).toEqual({
      allowed: false,
      reason: 'Preset "acp" only allows providers: acp-antigravity',
    })
    expect(
      checkModelPolicy(
        'standard',
        { provider: 'acp-antigravity', model: 'gemini-4-neon' },
        policies,
        exclusive,
      ).allowed,
    ).toBe(false)
  })

  it('combines provider allowlists with exclusive ownership', () => {
    const policies = {
      acp: mergePolicies([{ models: { allowProviders: ['private'], exclusive: true } }]),
      personal: mergePolicies([{ models: { allowProviders: ['private', 'public'] } }]),
    }
    const exclusive = exclusiveProviderIndex(policies)

    expect(
      checkModelPolicy('personal', { provider: 'private', model: 'chat' }, policies, exclusive),
    ).toEqual({
      allowed: false,
      reason: 'Provider "private" is exclusive to presets: acp',
    })
    expect(
      checkModelPolicy('personal', { provider: 'public', model: 'chat' }, policies, exclusive),
    ).toEqual({ allowed: true })
  })

  it('rejects non-scalar feature values', () => {
    expect(() => mergePolicies([{ features: { unsupported: ['value'] } }])).toThrow(
      'Preset feature "unsupported" must be a boolean, string, or number',
    )
  })
})
