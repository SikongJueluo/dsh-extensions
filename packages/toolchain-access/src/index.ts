/**
 * dsh-toolchain-access - narrow writable-directory grants for toolchain caches inside the DSH file sandbox.
 * @module dsh-toolchain-access
 */
import { chmodSync, closeSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { workspaceWritableRoots } from '@deepseek-ai/dsh-sandbox'
import { mountsOf } from 'dsh-bwrap-compositor'
import type { SandboxMount, SandboxMountContributor } from 'dsh-bwrap-compositor'
import { PRESET_IDS, resolveGrants } from './grants.js'
import type {
  GrantEnv,
  GrantFs,
  GrantIssue,
  GrantOverrides,
  GrantPlan,
  PresetId,
} from './grants.js'

export { PRESET_IDS, defaultBaseTrees, pathCovers, resolveGrants } from './grants.js'
export type {
  GrantBind,
  GrantEnv,
  GrantFs,
  GrantIssue,
  GrantNote,
  GrantOverrides,
  GrantPlan,
  GrantStat,
  PresetId,
} from './grants.js'

export const TOOLCHAIN_GRANT_UNAVAILABLE = 'TOOLCHAIN_GRANT_UNAVAILABLE'

/** Fail-closed refusal: an enabled preset cannot be honored; the command never runs. */
export class ToolchainGrantError extends HarnessError {
  readonly issues: readonly GrantIssue[]

  constructor(issues: readonly GrantIssue[]) {
    const lines = issues.map((issue) => `toolchain-access: ${issue.message}`)
    super(lines.join('\n'), TOOLCHAIN_GRANT_UNAVAILABLE)
    this.name = 'ToolchainGrantError'
    this.issues = issues
  }
}

/** Fail-closed refusal: the selected platform or runner cannot carry this contributor's directory grants. */
export class GrantArgvError extends Error {
  constructor(detail: string) {
    super(
      `toolchain-access: refusing to add directory grants — the confined argv is not the pinned stock bwrap layout (${detail}); fail closed instead of editing an unfamiliar sandbox layout`,
    )
    this.name = 'GrantArgvError'
  }
}

/** Explicit per-anchor path overrides (`paths` in the row config). */
export interface PathsConfig {
  uvCache?: string
  nixCache?: string
  cargoHome?: string
  pnpmHome?: string
  pnpmStore?: string
  pnpmRuntimeLocks?: string
  gradleUserHome?: string
  mavenHome?: string
  semgrepState?: string
  semgrepVersionCache?: string
}

/** Row configuration: this contributor's own fields. The stock sandbox knobs live on the compositor row. */
export interface Config {
  presets: readonly PresetId[]
  paths: Readonly<PathsConfig>
}

export const DEFAULT_PRESETS = [
  'uv-cache',
  'typst-cache',
  'cargo-cache',
  'pnpm-store',
  'pnpm-runtime-locks',
  'just-runtime',
  'gradle-cache',
  'maven-cache',
  'semgrep-state',
  'nix-cache',
] as const satisfies readonly PresetId[]

export const configFields = {
  presets: Schema.array(Schema.union([...PRESET_IDS]))
    .default([...DEFAULT_PRESETS])
    .description(
      "Enabled writable-directory presets; the per-preset grant paths are in the package README. Omitted: the ten ordinary cache/state presets default on (uv-cache, typst-cache, cargo-cache, pnpm-store, pnpm-runtime-locks, just-runtime, gradle-cache, maven-cache, semgrep-state, nix-cache). presets: [] turns every preset off (stock sandbox); a non-empty list replaces the default exactly. pnpm-engine and gradle-jdks are whole toolchain installs and stay opt-in only, never default. Each enabled preset makes its exact directories writable for EVERY process in the sandbox under workspace-write, never a parent tree; semgrep-state instead mounts a private writable state directory over semgrep's data folder, so its credential-bearing settings.yml never becomes writable. A preset that cannot be honored (missing/invalid path, missing/invalid XDG_RUNTIME_DIR, non-stock backend) fails the confined command with a reason instead of being silently skipped.",
    ),
  paths: Schema.object({
    uvCache: Schema.string().description(
      'Explicit uv cache directory (default: paths from UV_CACHE_DIR, else <XDG_CACHE_HOME|~/.cache>/uv).',
    ),
    nixCache: Schema.string().description(
      'Explicit nix client cache-base anchor for nix-cache (default: $NIX_CACHE_HOME, else <XDG_CACHE_HOME|~/.cache>; the grant is the nix subdirectory inside it). nix only creates the nix subdirectory; pre-create the anchor itself when it does not exist yet.',
    ),
    cargoHome: Schema.string().description(
      'Explicit CARGO_HOME anchor for cargo-cache (default: $CARGO_HOME, else ~/.cargo).',
    ),
    pnpmHome: Schema.string().description(
      'Explicit pnpm home anchor for pnpm-store/pnpm-engine (default: $PNPM_HOME, else <XDG_DATA_HOME|~/.local/share>/pnpm).',
    ),
    pnpmStore: Schema.string().description(
      'Explicit package-store directory for pnpm-store (default: <pnpm home>/store).',
    ),
    pnpmRuntimeLocks: Schema.string().description(
      "Explicit spelling of pnpm's shared operation-lock directory (default: $XDG_RUNTIME_DIR/pnpm-store-operation-locks-<uid>). pnpm derives this from XDG_RUNTIME_DIR and cannot be redirected: an override may re-spell the same directory (e.g. via symlink) but is refused if it points anywhere else, and it never bypasses the runtime-root validation.",
    ),
    gradleUserHome: Schema.string().description(
      'Explicit GRADLE_USER_HOME anchor for gradle-cache/gradle-jdks (default: $GRADLE_USER_HOME or ~/.gradle). Only its cache/lock subdirectories become writable; gradle.properties and init scripts at the root stay read-only.',
    ),
    mavenHome: Schema.string().description(
      'Explicit Maven user-home anchor for maven-cache (default ~/.m2, covering repository/ + wrapper/). Maven has no standard env var for it; a settings.xml <localRepository> relocation must be configured here explicitly. settings.xml stays read-only.',
    ),
    semgrepState: Schema.string().description(
      "Explicit host directory mounted over semgrep's data folder (default: <XDG_CACHE_HOME|~/.cache>/semgrep-state). It holds the sandbox-private settings.yml/semgrep.log; the host data folder (default ~/.semgrep) is never made writable.",
    ),
    semgrepVersionCache: Schema.string().description(
      'Explicit semgrep version-check cache file (default: <XDG_CACHE_HOME|~/.cache>/semgrep_version; $SEMGREP_VERSION_CACHE_PATH is honored when set).',
    ),
  })
    .default({})
    .description(
      'Explicit grant paths. Every entry must be an absolute path to an existing, user-owned directory (or lock file) that is not group-writable; a preset whose path is missing or refuses validation fails closed.',
    ),
}

export const Config = Schema.object({ ...configFields })

/** Keep an absolute directory value; drop empty or relative ones. */
function absolute(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' && value.startsWith('/') ? value : undefined
}

/** Collect the ambient host facts grants derive from. The dsh host process inherits the operator's session environment - this is deliberately NOT the per-session direnv overlay (auto-env's), which is agent-workspace state and must never widen grants. */
export function grantEnvFrom(
  home: string,
  uid: number,
  env: Record<string, string | undefined>,
): GrantEnv {
  return {
    home,
    uid,
    xdgCacheHome: absolute(env.XDG_CACHE_HOME),
    xdgDataHome: absolute(env.XDG_DATA_HOME),
    xdgRuntimeDir: absolute(env.XDG_RUNTIME_DIR),
    xdgConfigHome: absolute(env.XDG_CONFIG_HOME),
    cargoHome: absolute(env.CARGO_HOME),
    pnpmHome: absolute(env.PNPM_HOME),
    uvCache: absolute(env.UV_CACHE_DIR),
    nixCacheHome: absolute(env.NIX_CACHE_HOME),
    gradleUserHome: absolute(env.GRADLE_USER_HOME),
    semgrepLogFile: absolute(env.SEMGREP_LOG_FILE),
    semgrepVersionCache: absolute(env.SEMGREP_VERSION_CACHE_PATH),
  }
}

/** The real host filesystem slice (injectable in tests). */
export function nodeGrantFs(): GrantFs {
  return {
    realpath: (path) => realpathSync(path),
    stat: (path) => {
      const stats = statSync(path)
      return {
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        uid: stats.uid,
        mode: stats.mode,
      }
    },
    ensure: (path, kind) => {
      if (kind === 'lock-file') {
        const fd = openSync(path, 'wx', 0o644)
        closeSync(fd)
        return
      }
      if (kind === 'state-file') {
        mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
        const fd = openSync(path, 'wx', 0o644)
        closeSync(fd)
        return
      }
      mkdirSync(path, { recursive: true, mode: kind === 'lock-dir' ? 0o700 : 0o755 })
      if (kind === 'lock-dir') {
        chmodSync(path, 0o700)
      }
    },
  }
}

/** Resolve the current plan for `workspaceRoots`. `prepare` allows the controlled creation of missing implicit-default paths (confine time only - plugin load passes false so mounting stays side-effect-free). */
function planFor(
  presets: readonly PresetId[],
  paths: Readonly<GrantOverrides>,
  env: GrantEnv,
  fs: GrantFs,
  workspaceRoots: readonly string[],
  prepare: boolean,
): GrantPlan {
  return resolveGrants({ presets, overrides: paths, env, workspaceRoots, fs, prepare })
}

/** Log one plan: issues as warnings, coverage notes as info, and the writable set when non-empty. */
function logPlan(ctx: Context, plan: GrantPlan): void {
  for (const issue of plan.issues) ctx.logger.warn('toolchain-access: %s', issue.message)
  for (const note of plan.notes) {
    ctx.logger.info(
      'toolchain-access: grant %s (%s) adds nothing — covered by %s',
      note.path,
      note.preset,
      note.covered,
    )
  }
  if (plan.binds.length > 0) {
    ctx.logger.info(
      'toolchain-access: workspace-write commands may write: %s',
      plan.binds.map((bind) => bind.source).join(', '),
    )
  }
}

/** Quote the selected runner for the refusal message; an empty argv element spells `<empty>` as the pinned layout contract does. */
function runnerLabel(runner: string): string {
  return JSON.stringify(runner === '' ? '<empty>' : runner)
}

/**
 * Build this plugin's contribution to the compositor registry.
 * @param config - the row configuration.
 * @param env - ambient host facts grants derive from.
 * @param fs - the filesystem slice grants validate against.
 * @param platform - the host platform; only the stock Linux bwrap backend can carry grants.
 * @returns the contributor the compositor collects mounts from.
 */
export function toolchainContributor(
  config: Config,
  env: GrantEnv,
  fs: GrantFs,
  platform: NodeJS.Platform = process.platform,
): SandboxMountContributor {
  const { presets, paths } = config
  return {
    name: 'toolchain-access',
    order: 100,
    preflight: ({ policy }): void => {
      if (presets.length === 0 || policy.mode !== 'workspace-write') return
      if (platform !== 'linux') {
        throw new GrantArgvError(
          `directory grants are only implemented for the stock Linux bwrap backend, not ${platform}`,
        )
      }
    },
    mounts: ({ policy, runner }): readonly SandboxMount[] => {
      if (presets.length === 0 || policy.mode !== 'workspace-write') return []
      const plan = planFor(presets, paths, env, fs, workspaceWritableRoots(policy), true)
      if (plan.issues.length > 0) throw new ToolchainGrantError(plan.issues)
      if (plan.binds.length === 0) return []
      if (runner !== 'bwrap') {
        throw new GrantArgvError(
          `runner is ${runnerLabel(runner)}, not the stock "bwrap" — a configured runnerCommand wrapper or a non-bwrap backend cannot carry directory grants`,
        )
      }
      return plan.binds.map((bind) => ({ source: bind.source, target: bind.destination }))
    },
  }
}

export const name = 'toolchain-access'
export const inject = ['sandbox']

/**
 * Mount the contributor on the compositor's registry.
 * @param ctx - the plugin context; `sandbox` must be the compositor provider.
 * @param config - the row configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const env = grantEnvFrom(homedir(), process.getuid?.() ?? -1, process.env)
  const fs = nodeGrantFs()
  logPlan(ctx, planFor(config.presets, config.paths, env, fs, [], false))
  ctx.effect(() => mountsOf(ctx).contribute(toolchainContributor(config, env, fs)))
}
