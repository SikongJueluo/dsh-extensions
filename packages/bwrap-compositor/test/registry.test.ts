/**
 * Registry tests: duplicate names, effect-scoped disposal, and the mount order the compositor actually uses.
 * @module dsh-bwrap-compositor/registry.test
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { SandboxMountRegistry } from '../src/registry.js'
import type { SandboxMountContext, SandboxMountContributor } from '../src/types.js'

function contributor(
  name: string,
  order: number,
  targets: readonly string[] = [],
): SandboxMountContributor {
  return {
    name,
    order,
    mounts: () => targets.map((target) => ({ source: target, target })),
  }
}

const UNUSED_CONTEXT: SandboxMountContext = {
  policy: { mode: 'read-only', workspaceRoot: '/ws/proj' },
  session: undefined,
  runner: 'bwrap',
}

describe('SandboxMountRegistry.contribute', () => {
  it('registers a contributor reachable through list()', () => {
    const registry = new SandboxMountRegistry(new Context())
    registry.contribute(contributor('toolchain-access', 100))
    expect(registry.list().map((entry) => entry.name)).toEqual(['toolchain-access'])
  })

  it('rejects a duplicate name', () => {
    const registry = new SandboxMountRegistry(new Context())
    registry.contribute(contributor('toolchain-access', 100))
    expect(() => registry.contribute(contributor('toolchain-access', 200))).toThrow(
      /mount contributor "toolchain-access" is already registered/u,
    )
    expect(registry.list()).toHaveLength(1)
  })

  it('rejects a blank name', () => {
    const registry = new SandboxMountRegistry(new Context())
    expect(() => registry.contribute(contributor('   ', 100))).toThrow(/name must be non-empty/u)
    expect(registry.list()).toHaveLength(0)
  })

  it('the returned disposer removes exactly that contribution', () => {
    const registry = new SandboxMountRegistry(new Context())
    const dispose = registry.contribute(contributor('toolchain-access', 100))
    registry.contribute(contributor('session-tmp', 200))
    dispose()
    expect(registry.list().map((entry) => entry.name)).toEqual(['session-tmp'])
  })

  it('disposing twice is harmless', () => {
    const registry = new SandboxMountRegistry(new Context())
    const dispose = registry.contribute(contributor('toolchain-access', 100))
    dispose()
    expect(() => dispose()).not.toThrow()
    expect(registry.list()).toHaveLength(0)
  })

  it('a registration made through a plugin fiber is disposed with that fiber', async () => {
    const ctx = new Context()
    const provider = new SandboxMountRegistry(ctx)
    const fiber = ctx.plugin((pluginCtx) => {
      pluginCtx.sandboxMounts.contribute(contributor('toolchain-access', 100))
    })
    await fiber
    expect(provider.list().map((entry) => entry.name)).toEqual(['toolchain-access'])
    await fiber.dispose()
    expect(provider.list()).toEqual([])
  })
})

describe('SandboxMountRegistry.list order', () => {
  it('orders by ascending order regardless of registration sequence', () => {
    const registry = new SandboxMountRegistry(new Context())
    registry.contribute(contributor('session-tmp', 200))
    registry.contribute(contributor('toolchain-access', 100))
    expect(registry.list().map((entry) => entry.name)).toEqual(['toolchain-access', 'session-tmp'])
  })

  it('breaks ties on the same order by name', () => {
    const registry = new SandboxMountRegistry(new Context())
    registry.contribute(contributor('zebra', 100))
    registry.contribute(contributor('alpha', 100))
    registry.contribute(contributor('mike', 100))
    expect(registry.list().map((entry) => entry.name)).toEqual(['alpha', 'mike', 'zebra'])
  })

  it('returns a fresh array that does not mutate the registry', () => {
    const registry = new SandboxMountRegistry(new Context())
    registry.contribute(contributor('toolchain-access', 100))
    const listed = registry.list() as SandboxMountContributor[]
    listed.length = 0
    expect(registry.list()).toHaveLength(1)
  })

  it('never resolves a contribution itself; the caller supplies the context', () => {
    const registry = new SandboxMountRegistry(new Context())
    let seen: SandboxMountContext | undefined
    registry.contribute({
      name: 'probe',
      order: 100,
      mounts: (context) => {
        seen = context
        return []
      },
    })
    expect(registry.list()[0]?.mounts(UNUSED_CONTEXT)).toEqual([])
    expect(seen).toBe(UNUSED_CONTEXT)
  })
})
