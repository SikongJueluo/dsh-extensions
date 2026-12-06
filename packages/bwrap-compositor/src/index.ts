/**
 * dsh-bwrap-compositor: the single `sandbox` provider row for bwrap. It verifies the pinned stock bwrap layout once,
 * collects mounts from effect-scoped contributors, and splices them into one wrapped argv.
 * @module dsh-bwrap-compositor
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import type { Config as LocalSandboxConfig } from '@deepseek-ai/dsh-sandbox-local'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import { SandboxMountRegistry } from './registry.js'
import { insertMounts } from './splice.js'
import type { SandboxMount, SandboxMountContext } from './types.js'

export { expectedStockProfileArgs, GrantArgvError, MountSpecError, insertMounts } from './splice.js'
export { SandboxMountRegistry } from './registry.js'
export { mountsOf } from './types.js'
export type {
  SandboxMount,
  SandboxMountContext,
  SandboxMountContributor,
  SandboxMountHost,
  SandboxPreflightContext,
} from './types.js'

/**
 * Row config: exactly the stock `@deepseek-ai/dsh-sandbox-local` knobs, restated so the row stays self-describing.
 */
export type Config = LocalSandboxConfig

export const Config = Schema.object({
  runnerCommand: Schema.array(Schema.string())
    .default([])
    .description(
      'Override the runner argv (stock sandbox-local field; bwrap-compatible profile arguments are appended). A non-empty override asserts full enforcement and skips built-in selection and probing. A runner that starts but refuses its profile must be identifiable by runnerFailureSignatures. Mounts are spliced only into the pinned stock bwrap layout, so a wrapper whose resulting layout is not stock fails those commands closed.',
    ),
  runnerFailureSignatures: Schema.array(Schema.string())
    .default([])
    .description(
      "Case-insensitive stderr substrings emitted when a configured runnerCommand refuses its profile before executing the wrapped command (stock sandbox-local field). Required and non-empty with runnerCommand; rejected without it. Each entry is a non-empty, single-line, case-insensitive substring covering the executable runner's own failure dialect.",
    ),
  probeTimeoutMs: Schema.natural()
    .default(5000)
    .description(
      'Positive timeout in ms for each functional probe (stock sandbox-local field); zero would mean unbounded to Node.',
    ),
})

/** The stock provider plus the mount registry: capabilities contribute `{ source, target }` mounts instead of replacing this row. */
export class BwrapCompositorProvider extends LocalSandboxProvider {
  static Config = Config

  readonly mounts: SandboxMountRegistry

  /**
   * Create the provider and publish its registry.
   * @param ctx - Cordis context that owns the provider.
   * @param config - the stock sandbox-local config; every field comes from {@link Config}'s defaults.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    this.mounts = new SandboxMountRegistry(ctx)
  }

  /**
   * Resolve the live session for `policy.sessionId`; the agent service is optional, so an agentless host is not an error.
   * @param policy - the policy of this confined execution.
   * @returns the live session, or `undefined` for agentless calls and unregistered ids.
   */
  private sessionOf(policy: SandboxPolicy): Session | undefined {
    const { sessionId } = policy
    return sessionId === undefined ? undefined : this.ctx.get('agents')?.get(sessionId)?.session
  }

  /**
   * Wrap `argv` for `policy` and splice every contributed mount into the stock layout.
   * Contributor preflight runs first, so a refused command materializes no backend state.
   * @param argv - the exact argv the caller is about to spawn.
   * @param policy - the file-effect policy this execution runs under.
   * @param signal - cancellation while the provider resolves the runner.
   * @returns `super.confine()`'s result unchanged when no contributor asks for mounts, else that argv with the mounts spliced before the separator.
   * @throws {Error} A contributor refused this execution, or the wrap is not the pinned stock layout.
   */
  override async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    const contributors = this.mounts.list()
    const session = contributors.length === 0 ? undefined : this.sessionOf(policy)
    for (const contributor of contributors) contributor.preflight?.({ policy, session })
    const base = await super.confine(argv, policy, signal)
    if (contributors.length === 0) return base
    const context: SandboxMountContext = { policy, session, runner: base.argv[0] ?? '' }
    const mounts: SandboxMount[] = []
    for (const contributor of contributors) {
      mounts.push(...contributor.mounts(context))
    }
    if (mounts.length === 0) return base
    return { ...base, argv: insertMounts(base.argv, argv, policy, mounts) }
  }
}

export default BwrapCompositorProvider
