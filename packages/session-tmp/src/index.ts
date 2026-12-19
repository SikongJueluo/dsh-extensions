/**
 * dsh-session-tmp: a dsh-bwrap-compositor contributor that binds one persistent, session-private
 * scratch directory over `/tmp`, shared by every subagent of the same root session.
 * @module dsh-session-tmp
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { mountsOf } from 'dsh-bwrap-compositor'
import type { SandboxMount, SandboxMountContributor } from 'dsh-bwrap-compositor'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { scratchWriteDenial } from './guard.js'
import {
  DEFAULT_SCRATCH_ROOT,
  ensureScratchRoot,
  sessionScratchDir,
  sweepScratch,
} from './scratch.js'
import { rootSessionOf } from './sessions.js'

export {
  DEFAULT_SCRATCH_ROOT,
  ensureScratchRoot,
  scratchDirName,
  sessionScratchDir,
  sweepScratch,
} from './scratch.js'
export { scratchWriteDenial } from './guard.js'
export type { ScratchCall, ScratchGuardContext } from './guard.js'
export { rootSessionOf } from './sessions.js'
export type { SessionLookup } from './sessions.js'

/** Row configuration: the scratch root, its retention window, and the on/off switch. */
export interface Config {
  enabled: boolean
  root: string
  retentionDays: number
}

export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(true)
    .description('Bind a per-session scratch directory over /tmp inside the bwrap sandbox.'),
  root: Schema.string()
    .default(DEFAULT_SCRATCH_ROOT)
    .description(
      'Absolute host directory holding one session-<hash> child per root session. It must be owner-controlled (mode 0700) and absolute, and it must stay outside /tmp: bash replaces /tmp with the session directory, so a root under /tmp is unreachable there and $DSH_SCRATCH stops resolving inside bash.',
    ),
  retentionDays: Schema.natural()
    .default(7)
    .description(
      'Startup sweep keeps session directories modified within this many days and removes the older ones. Only directories named exactly session-<12 lowercase hex> are considered.',
    ),
})

/** Host facts the contributor needs, injected so tests stay deterministic. */
export interface ContributorDeps {
  /** Resolve one live session by id. */
  session(id: SessionId): Session | undefined
  /** Report a degraded host or an unusable directory once. */
  warn(message: string): void
  /** Register one directory as an extra writable root for that session; returns its disposer. */
  register(session: Session, directory: string): () => void
  /** Whether this process already validated the configured root as its own directory. */
  rootTrusted(): boolean
}

/** The contributor plus the registration handle the plugin uses on session creation. */
export interface SessionTmpContributor extends SandboxMountContributor {
  /** Ensure this session's scratch directory exists and is registered as a writable root. */
  ensureSession(session: Session): void
  /** Release this session's writable-root registration, if any. */
  releaseSession(session: Session): void
  /** Whether the feature already degraded to the stock ephemeral /tmp. */
  isDegraded(): boolean
}

/** Resolve the scratch directory of a session's root ancestor, creating or repairing it. */
function scratchFor(deps: ContributorDeps, config: Config, session: Session): string {
  const root = rootSessionOf(session, (id) => deps.session(id))
  return sessionScratchDir(config.root, root.id, {
    repair: deps.rootTrusted(),
    onQuarantine: (from, to) => {
      deps.warn(
        `session-tmp: ${from} was occupied; moved it to ${to} and recreated the scratch directory`,
      )
    },
  })
}

const PROMPT_TEXT =
  "Session scratch (workspace-write only): bash's /tmp IS this session's persistent scratch directory — " +
  "it survives across commands and is shared by this session's subagents. File tools never write there: a " +
  "file-tool write to /tmp is refused, because it would land in the harness process's own /tmp that no shell " +
  'reads. Address the same directory as $DSH_SCRATCH instead — that absolute path resolves identically in ' +
  'bash and in file tools. Keep temporary artifacts there, not in the repository.'

/**
 * Build the mount contributor: one `{ source: <session dir>, target: '/tmp' }`, or nothing when the
 * feature cannot apply. A host without the stock bwrap runner degrades to the ephemeral /tmp instead of
 * failing the command, and every registered directory is materialized before the provider validates it.
 * @param deps - session lookup, the one-shot warning sink, and the writable-root registration.
 * @param config - the row configuration.
 * @param platform - the host platform; only the Linux bwrap backend carries the mount.
 * @returns the contributor the compositor collects mounts from.
 */
export function sessionTmpContributor(
  deps: ContributorDeps,
  config: Config,
  platform: NodeJS.Platform = process.platform,
): SessionTmpContributor {
  const registered = new WeakMap<Session, () => void>()
  let warned = false
  let degraded = false
  const degrade = (message: string): void => {
    degraded = true
    if (warned) return
    warned = true
    deps.warn(message)
  }
  const recovered = (): void => {
    degraded = false
  }
  const unregister = (session: Session): void => {
    const dispose = registered.get(session)
    if (dispose === undefined) return
    registered.delete(session)
    dispose()
  }
  const ensureSession = (session: Session): void => {
    try {
      const dir = scratchFor(deps, config, session)
      if (!registered.has(session)) registered.set(session, deps.register(session, dir))
    } catch (error) {
      unregister(session)
      degrade(`session-tmp: scratch directory unavailable, /tmp stays ephemeral: ${String(error)}`)
    }
  }
  return {
    name: 'session-tmp',
    order: 200,
    ensureSession,
    releaseSession: (session) => unregister(session),
    isDegraded: () => degraded,
    preflight: ({ policy, session }): void => {
      if (!config.enabled || session === undefined) return
      if (policy.mode !== 'workspace-write') {
        unregister(session)
        return
      }
      ensureSession(session)
    },
    mounts: ({ policy, session, runner }): readonly SandboxMount[] => {
      if (!config.enabled || policy.mode !== 'workspace-write' || session === undefined) return []
      if (platform !== 'linux') {
        degrade(
          'session-tmp: a per-session /tmp needs the Linux bwrap backend; /tmp stays ephemeral on this host',
        )
        return []
      }
      if (runner !== 'bwrap') {
        degrade(
          `session-tmp: the selected runner is ${JSON.stringify(runner)}, not the stock bwrap backend; /tmp stays ephemeral`,
        )
        return []
      }
      try {
        const source = scratchFor(deps, config, session)
        recovered()
        return [{ source, target: '/tmp' }]
      } catch (error) {
        unregister(session)
        degrade(
          `session-tmp: scratch directory unavailable, /tmp stays ephemeral: ${String(error)}`,
        )
        return []
      }
    },
  }
}

export const name = 'session-tmp'
export const inject = ['sandbox', 'agents', 'sandboxPolicy', 'shellEnv', 'systemPrompt', 'tools']

/**
 * Mount the contributor, refuse file-tool writes to /tmp, register each workspace-write session's writable
 * root, and publish `DSH_SCRATCH`.
 * @param ctx - the plugin context; the compositor must own the `sandbox` row.
 * @param config - the row configuration.
 */
export function apply(ctx: Context, config: Config): void {
  let rootTrusted = false
  if (config.enabled) {
    try {
      ensureScratchRoot(config.root)
      rootTrusted = true
      const removed = sweepScratch(config.root, config.retentionDays, Date.now())
      if (removed.length > 0) {
        ctx.logger.info('session-tmp: swept %d stale scratch director(ies)', removed.length)
      }
    } catch (error) {
      ctx.logger.warn('session-tmp: scratch root unusable: %s', String(error))
    }
  }

  const deps: ContributorDeps = {
    session: (id) => ctx.agents.get(id)?.session,
    warn: (message) => ctx.logger.warn('%s', message),
    register: (session, directory) => ctx.sandboxPolicy.registerWritableRoot(session, directory),
    rootTrusted: () => rootTrusted,
  }
  const platform = process.platform
  const contributor = sessionTmpContributor(deps, config, platform)

  ctx.effect(() => mountsOf(ctx).contribute(contributor))

  const hostTmp = canonicalPath('/tmp')
  const modeOf = (session: Session | undefined): string | undefined => {
    try {
      return ctx.sandboxPolicy.resolve(session === undefined ? {} : { session }).mode
    } catch {
      return undefined
    }
  }
  ctx.effect(() =>
    ctx.tools.guard((execution) =>
      scratchWriteDenial(
        { name: execution.name, arguments: execution.arguments, session: execution.agent?.session },
        {
          active: (session) =>
            config.enabled &&
            !contributor.isDegraded() &&
            platform === 'linux' &&
            session !== undefined &&
            modeOf(session) === 'workspace-write',
          hostTmp,
          scratchDir: (session) => {
            if (session === undefined) return undefined
            try {
              return scratchFor(deps, config, session)
            } catch {
              return undefined
            }
          },
          cwd: (session) => session?.header.cwd,
        },
      ),
    ),
  )

  ctx.on('agent/disposed', ({ agent }) => {
    contributor.releaseSession(agent.session)
  })

  ctx.on('agent/created', ({ agent }) => {
    if (!config.enabled) return
    if (ctx.sandboxPolicy.resolve({ session: agent.session }).mode !== 'workspace-write') return
    contributor.ensureSession(agent.session)
  })

  ctx.effect(() =>
    ctx.shellEnv.register({
      name: 'session-tmp',
      variables: {
        DSH_SCRATCH: {
          description:
            "Absolute host path of this session's persistent scratch directory (the same directory bash sees as /tmp).",
        },
      },
      resolve: (execution) => {
        const session = execution.agent?.session
        if (!config.enabled || session === undefined) return {}
        try {
          return { DSH_SCRATCH: scratchFor(deps, config, session) }
        } catch {
          return {}
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: 'session-tmp',
      order: ctx.systemPrompt.getContextOrder('SANDBOX_POLICY') + 1,
      text: () => (config.enabled && !contributor.isDegraded() ? PROMPT_TEXT : ''),
    }),
  )
}
