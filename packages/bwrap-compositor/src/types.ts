/**
 * The contributor seam of the bwrap compositor: one sandbox provider row owns
 * argv assembly and the pinned stock-layout verification, while capabilities
 * declare the mount points they need.
 * @module dsh-bwrap-compositor/types
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy, SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * What one contribution is resolved against: the complete policy of this confined execution, the calling session
 * resolved from `policy.sessionId` (absent for agentless calls), and the selected runner (the confined argv's first
 * element; `bwrap` unless a runnerCommand wrapper is configured).
 */
export interface SandboxMountContext {
  policy: SandboxPolicy
  session: Session | undefined
  runner: string
}

/**
 * One read-write mount a contributor asks the compositor to splice in: an absolute host source and an absolute sandbox
 * target, which may differ (a shadow mount) and may replace a whole mount point (e.g. `/tmp`).
 */
export interface SandboxMount {
  source: string
  target: string
}

/**
 * What one preflight sees: the policy of the execution about to be wrapped and its calling session. No runner is
 * selected yet, because preflight runs before the wrap exists.
 */
export interface SandboxPreflightContext {
  policy: SandboxPolicy
  session: Session | undefined
}

/** A capability that contributes mounts to every confined execution, under a stable name and an explicit order. */
export interface SandboxMountContributor {
  name: string
  order: number
  /**
   * Refuse this execution before the wrap is built.
   * @param context - the policy and session of the execution about to be wrapped.
   * @throws {Error} The capability cannot be honored; the command must not run.
   */
  preflight?(context: SandboxPreflightContext): void
  /**
   * Resolve this execution's mounts.
   * @param context - the policy, session, and runner of this execution.
   * @returns this capability's mounts, spliced in array order after every lower-`order` contributor's mounts.
   * @throws {Error} The capability cannot be honored; the command must not run.
   */
  mounts(context: SandboxMountContext): readonly SandboxMount[]
}

/** The registry the compositor publishes on the `sandbox` service. */
export interface SandboxMountHost {
  /**
   * Register one contributor. The returned disposer removes only that
   * registration; mounting is effect-scoped to the caller's plugin fiber.
   * @param contributor - the capability to add.
   * @returns the disposer that unregisters the contribution.
   */
  contribute(contributor: SandboxMountContributor): () => void
}

/** Whether a sandbox provider publishes the compositor's mount registry. */
function hasMounts(
  provider: SandboxProvider,
): provider is SandboxProvider & { mounts: SandboxMountHost } {
  return 'mounts' in provider && provider.mounts !== undefined
}

/**
 * Read the mount registry of the live sandbox service.
 * @param ctx - any context; the `sandbox` service must be available.
 * @returns the mount host published by the compositor.
 * @throws when the active sandbox provider is not the compositor.
 */
export function mountsOf(ctx: Context): SandboxMountHost {
  const host = hasMounts(ctx.sandbox) ? ctx.sandbox.mounts : undefined
  if (host === undefined) {
    throw new Error(
      'dsh-bwrap-compositor: the active sandbox provider exposes no mount registry; ' +
        'mount the bwrap-compositor row instead of the stock sandbox row',
    )
  }
  return host
}
