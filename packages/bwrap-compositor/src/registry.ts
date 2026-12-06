/**
 * The mount-contributor registry published by the compositor: capability plugins register here, the compositor reads
 * an ordered snapshot on every confined execution.
 * @module dsh-bwrap-compositor/registry
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxMountContributor, SandboxMountHost } from './types.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sandboxMounts: SandboxMountRegistry
  }
}

/**
 * In-memory registry of mount contributors, provided as `ctx.sandboxMounts`; being a Service is what makes a `contribute`
 * call arriving through another plugin's `ctx.sandbox.mounts` scope its effect to that plugin's fiber.
 */
export class SandboxMountRegistry extends Service implements SandboxMountHost {
  private readonly contributors = new Map<string, SandboxMountContributor>()

  /**
   * Create and install the registry.
   * @param ctx - the context owning the registry's lifetime (the compositor's fiber).
   */
  constructor(ctx: Context) {
    super(ctx, 'sandboxMounts')
  }

  /**
   * Register one contributor, disposed with the calling plugin fiber.
   * @param contributor - the capability to add; its name must be non-empty and unique.
   * @returns the disposer that unregisters exactly this contribution.
   * @throws {Error} The name is blank or already registered.
   */
  contribute(contributor: SandboxMountContributor): () => void {
    const dispose = this.ctx.effect(
      function* (this: SandboxMountRegistry) {
        if (contributor.name.trim().length === 0) {
          throw new Error('bwrap-compositor: mount contributor name must be non-empty')
        }
        if (this.contributors.has(contributor.name)) {
          throw new Error(
            `bwrap-compositor: mount contributor "${contributor.name}" is already registered`,
          )
        }
        this.contributors.set(contributor.name, contributor)
        yield () => {
          this.contributors.delete(contributor.name)
        }
      }.bind(this),
      'sandboxMounts.contribute()',
    )
    return () => void dispose()
  }

  /**
   * The current contributors in mount order: ascending `order`, ties broken by name.
   * @returns a fresh array; mutating it does not affect the registry.
   */
  list(): readonly SandboxMountContributor[] {
    return [...this.contributors.values()].toSorted(
      (left, right) => left.order - right.order || left.name.localeCompare(right.name),
    )
  }
}
