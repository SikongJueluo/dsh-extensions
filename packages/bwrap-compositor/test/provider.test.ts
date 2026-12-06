/**
 * Provider tests: the compositor must reproduce the stock provider's wrap byte for byte when nothing contributes,
 * obey the contributor order, and let a contributor's refusal bubble unchanged.
 * @module dsh-bwrap-compositor/provider.test
 */
import { Context } from '@deepseek-ai/cordis'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { describe, expect, it, vi } from 'vitest'
import {
  BwrapCompositorProvider,
  Config,
  GrantArgvError,
  expectedStockProfileArgs,
  mountsOf,
} from '../src/index.js'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type {
  SandboxMountContext,
  SandboxMountContributor,
  SandboxMountHost,
} from '../src/types.js'

/** A contributor refusal that must reach the caller unchanged. */
class ContributorRefusal extends Error {
  readonly code = 'CONTRIBUTOR_REFUSED'

  constructor(detail: string) {
    super(`contributor refused: ${detail}`)
    this.name = 'ContributorRefusal'
  }
}

const COMMAND = ['cargo', 'build']
const WS_POLICY: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: '/ws/proj' }
const RO_POLICY: SandboxPolicy = { mode: 'read-only', workspaceRoot: '/ws/proj' }

function makeProvider(): BwrapCompositorProvider {
  const provider = new BwrapCompositorProvider(new Context(), Config({}))
  provider.internals.platform = 'linux'
  provider.internals.probeBwrap = () => true
  return provider
}

/** The stock provider the compositor wraps, configured identically: the byte-for-byte reference. */
function makeStock(): LocalSandboxProvider {
  const provider = new LocalSandboxProvider(new Context(), Config({}))
  provider.internals.platform = 'linux'
  provider.internals.probeBwrap = () => true
  return provider
}

/** A contributor plugin as a real capability mounts itself: only its own fiber is required. */
const contributorPlugin = (pluginCtx: Context): void => {
  mountsOf(pluginCtx).contribute({
    name: 'toolchain-access',
    order: 100,
    mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
  })
}
contributorPlugin.inject = ['sandbox']

function stockBwrap(): string[] {
  return ['bwrap', ...expectedStockProfileArgs(WS_POLICY)]
}

describe('BwrapCompositorProvider.confine without contributors', () => {
  it('returns the stock wrap byte for byte under workspace-write', async () => {
    const confined = await makeProvider().confine(COMMAND, WS_POLICY)
    expect(confined).toEqual(await makeStock().confine(COMMAND, WS_POLICY))
  })

  it('returns the stock wrap byte for byte under read-only', async () => {
    const confined = await makeProvider().confine(COMMAND, RO_POLICY)
    expect(confined).toEqual(await makeStock().confine(COMMAND, RO_POLICY))
  })

  it('keeps the stock wrap untouched when every contributor returns no mounts', async () => {
    const provider = makeProvider()
    provider.mounts.contribute({ name: 'no-op', order: 100, mounts: () => [] })
    expect(await provider.confine(COMMAND, WS_POLICY)).toEqual(
      await makeStock().confine(COMMAND, WS_POLICY),
    )
  })

  it('is unaffected by a contributor registered and then disposed', async () => {
    const provider = makeProvider()
    const dispose = provider.mounts.contribute({
      name: 'toolchain-access',
      order: 100,
      mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
    })
    await provider.confine(COMMAND, WS_POLICY)
    dispose()
    expect(await provider.confine(COMMAND, WS_POLICY)).toEqual(
      await makeStock().confine(COMMAND, WS_POLICY),
    )
  })
})

describe('BwrapCompositorProvider.confine with contributors', () => {
  it('splices contributed mounts into the stock wrap', async () => {
    const provider = makeProvider()
    provider.mounts.contribute({
      name: 'toolchain-access',
      order: 100,
      mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
    })
    const confined = await provider.confine(COMMAND, WS_POLICY)
    expect(confined.argv).toEqual([
      ...stockBwrap(),
      '--bind',
      '/home/u/.cache/uv',
      '/home/u/.cache/uv',
      '--',
      ...COMMAND,
    ])
  })

  it('applies contributions in ascending order, then by name', async () => {
    const provider = makeProvider()
    provider.mounts.contribute({
      name: 'session-tmp',
      order: 200,
      mounts: () => [{ source: '/tmp/dsh-scratch/session-0123456789ab', target: '/tmp' }],
    })
    provider.mounts.contribute({
      name: 'toolchain-access',
      order: 100,
      mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
    })
    const { argv } = await provider.confine(COMMAND, WS_POLICY)
    expect(argv.indexOf('/home/u/.cache/uv')).toBeLessThan(
      argv.indexOf('/tmp/dsh-scratch/session-0123456789ab'),
    )
  })

  it('orders same-order contributions by name', async () => {
    const provider = makeProvider()
    for (const name of ['zebra', 'alpha']) {
      provider.mounts.contribute({
        name,
        order: 100,
        mounts: () => [{ source: `/${name}`, target: `/${name}` }],
      })
    }
    const { argv } = await provider.confine(COMMAND, WS_POLICY)
    expect(argv.indexOf('/alpha')).toBeLessThan(argv.indexOf('/zebra'))
  })

  it('hands the contributor the policy, the resolved runner and no session for an agentless call', async () => {
    const provider = makeProvider()
    let seen: SandboxMountContext | undefined
    provider.mounts.contribute({
      name: 'probe',
      order: 100,
      mounts: (context) => {
        seen = context
        return []
      },
    })
    await provider.confine(COMMAND, WS_POLICY)
    expect(seen?.policy.mode).toBe('workspace-write')
    expect(seen?.policy.workspaceRoot).toBe('/ws/proj')
    expect(seen?.runner).toBe('bwrap')
    expect(seen?.session).toBeUndefined()
  })

  it('passes undefined session when the agents service is absent but a sessionId is set', async () => {
    const provider = makeProvider()
    let seen: SandboxMountContext | undefined
    provider.mounts.contribute({
      name: 'probe',
      order: 100,
      mounts: (context) => {
        seen = context
        return []
      },
    })
    await expect(
      provider.confine(COMMAND, { ...WS_POLICY, sessionId: 'sess-1' } as SandboxPolicy),
    ).resolves.toBeDefined()
    expect(seen?.session).toBeUndefined()
  })

  it('bubbles a contributor refusal unchanged', async () => {
    const provider = makeProvider()
    provider.mounts.contribute({
      name: 'refusing',
      order: 100,
      mounts: () => {
        throw new ContributorRefusal('preset enabled but its directory is missing')
      },
    })
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toThrow(ContributorRefusal)
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toThrow(
      /^contributor refused: preset enabled but its directory is missing$/u,
    )
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toMatchObject({
      name: 'ContributorRefusal',
      code: 'CONTRIBUTOR_REFUSED',
    })
  })

  it('does not consult later contributors once one refuses', async () => {
    const provider = makeProvider()
    const consulted: string[] = []
    provider.mounts.contribute({
      name: 'a-refusing',
      order: 100,
      mounts: () => {
        consulted.push('a-refusing')
        throw new ContributorRefusal('stop here')
      },
    })
    provider.mounts.contribute({
      name: 'b-later',
      order: 200,
      mounts: () => {
        consulted.push('b-later')
        return []
      },
    })
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toThrow(ContributorRefusal)
    expect(consulted).toEqual(['a-refusing'])
  })

  it('preserves the enforcement and denial metadata of the stock wrap', async () => {
    const provider = makeProvider()
    provider.mounts.contribute({
      name: 'toolchain-access',
      order: 100,
      mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
    })
    const spliced: ConfinedArgv = await provider.confine(COMMAND, WS_POLICY)
    const base: ConfinedArgv = await makeStock().confine(COMMAND, WS_POLICY)
    expect(spliced.enforcement).toEqual(base.enforcement)
    expect(spliced.denialSignatures).toEqual(base.denialSignatures)
    expect(spliced.runnerFailureRules).toEqual(base.runnerFailureRules)
  })

  it('lets a contributor own the non-bwrap refusal instead of the compositor', async () => {
    const provider = makeProvider()
    provider.internals.probeBwrap = () => false
    provider.internals.probeLandlock = () => 'full'
    provider.internals.landlockLauncher = '/usr/lib/landlock-run'
    provider.mounts.contribute({
      name: 'bwrap-only',
      order: 100,
      mounts: ({ runner }) => {
        if (runner !== 'bwrap') throw new ContributorRefusal(`runner is ${runner}, not bwrap`)
        return [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }]
      },
    })
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toThrow(
      /runner is \/usr\/lib\/landlock-run, not bwrap/u,
    )
  })

  it('a non-bwrap runner with a mount-returning contributor fails closed in the splice', async () => {
    const provider = makeProvider()
    provider.internals.probeBwrap = () => false
    provider.internals.probeLandlock = () => 'full'
    provider.internals.landlockLauncher = '/usr/lib/landlock-run'
    provider.mounts.contribute({
      name: 'unconditional',
      order: 100,
      mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
    })
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toThrow(GrantArgvError)
  })

  it('passes a configured wrapper runner through unchanged when no contributor wants mounts', async () => {
    const config = Config({
      runnerCommand: ['/opt/bwrap-shim'],
      runnerFailureSignatures: ['bwrap: '],
    })
    const confined = await new BwrapCompositorProvider(new Context(), config).confine(
      COMMAND,
      WS_POLICY,
    )
    expect(confined.argv.slice(0, 2)).toEqual(['/opt/bwrap-shim', '--ro-bind'])
    expect(confined.argv.at(-3)).toBe('--')
  })
})

describe('BwrapCompositorProvider config', () => {
  it('stays identical to the stock three fields and nothing else', () => {
    expect(Object.keys(Config.dict ?? {})).toEqual([
      'runnerCommand',
      'runnerFailureSignatures',
      'probeTimeoutMs',
    ])
  })

  it('defaults the stock fields', () => {
    expect(Config({})).toEqual({
      runnerCommand: [],
      runnerFailureSignatures: [],
      probeTimeoutMs: 5000,
    })
  })

  it('rejects the stock inconsistent runner combinations', () => {
    expect(
      () => new BwrapCompositorProvider(new Context(), Config({ runnerCommand: ['/opt/shim'] })),
    ).toThrow(/runnerCommand requires at least one runnerFailureSignatures entry/u)
    expect(() => new BwrapCompositorProvider(new Context(), Config({ probeTimeoutMs: 0 }))).toThrow(
      /probeTimeoutMs must be a positive finite number/u,
    )
  })
})

describe('BwrapCompositorProvider registry publication', () => {
  it('publishes the registry on the provider and behind mountsOf(ctx)', () => {
    const ctx = new Context()
    const provider = new BwrapCompositorProvider(ctx, Config({}))
    mountsOf(ctx).contribute({ name: 'probe', order: 100, mounts: () => [] })
    expect(provider.mounts.list().map((entry) => entry.name)).toEqual(['probe'])
    expect((ctx.sandbox as { mounts?: SandboxMountHost }).mounts).toBeDefined()
  })

  it('a contribution through ctx.sandbox.mounts reaches the provider', async () => {
    const ctx = new Context()
    const provider = new BwrapCompositorProvider(ctx, Config({}))
    provider.internals.platform = 'linux'
    provider.internals.probeBwrap = () => true
    const contributor: SandboxMountContributor = {
      name: 'probe',
      order: 100,
      mounts: () => [{ source: '/from-ctx', target: '/from-ctx' }],
    }
    expect(mountsOf(ctx).contribute(contributor)).toBeTypeOf('function')
    const { argv } = await provider.confine(COMMAND, WS_POLICY)
    expect(argv).toContain('/from-ctx')
  })

  it('scopes a contributor registered from its own plugin fiber to that fiber', async () => {
    const ctx = new Context()
    const provider = new BwrapCompositorProvider(ctx, Config({}))
    provider.internals.platform = 'linux'
    provider.internals.probeBwrap = () => true
    const contributorFiber = ctx.plugin(contributorPlugin)
    await contributorFiber
    expect((await provider.confine(COMMAND, WS_POLICY)).argv).toContain('/home/u/.cache/uv')
    await contributorFiber.dispose()
    expect((await provider.confine(COMMAND, WS_POLICY)).argv).not.toContain('/home/u/.cache/uv')
  })

  it('unmounts the provider, and with it the registry, when its fiber is disposed', async () => {
    const ctx = new Context()
    let provider: BwrapCompositorProvider | undefined
    const fiber = ctx.plugin((pluginCtx) => {
      provider = new BwrapCompositorProvider(pluginCtx, Config({}))
    })
    await fiber
    expect(provider).toBeDefined()
    expect(ctx.get('sandbox')).toBeDefined()
    await fiber.dispose()
    expect(ctx.get('sandbox')).toBeUndefined()
  })
})

describe('BwrapCompositorProvider preflight', () => {
  it('refuses before the base wrap is built, so no backend state is materialized', async () => {
    const provider = makeProvider()
    const baseConfine = vi.spyOn(LocalSandboxProvider.prototype, 'confine')
    provider.mounts.contribute({
      name: 'refuser',
      order: 100,
      preflight: () => {
        throw new ContributorRefusal('platform unsupported')
      },
      mounts: () => [],
    })
    await expect(provider.confine(COMMAND, WS_POLICY)).rejects.toThrow(ContributorRefusal)
    expect(baseConfine).not.toHaveBeenCalled()
    baseConfine.mockRestore()
  })

  it('runs preflight in contributor order', async () => {
    const provider = makeProvider()
    const seen: string[] = []
    provider.mounts.contribute({
      name: 'later',
      order: 200,
      preflight: () => {
        seen.push('later')
      },
      mounts: () => [],
    })
    provider.mounts.contribute({
      name: 'first',
      order: 100,
      preflight: () => {
        seen.push('first')
      },
      mounts: () => [],
    })
    await provider.confine(COMMAND, WS_POLICY)
    expect(seen).toEqual(['first', 'later'])
  })

  it('does not run preflight when no contributor is registered', async () => {
    const provider = makeProvider()
    const baseConfine = vi.spyOn(LocalSandboxProvider.prototype, 'confine')
    await provider.confine(COMMAND, WS_POLICY)
    expect(baseConfine).toHaveBeenCalledTimes(1)
    baseConfine.mockRestore()
  })
})
