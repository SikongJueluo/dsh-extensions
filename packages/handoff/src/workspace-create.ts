/**
 * The new-workspace option per target directory: whether a handoff may create one there, and which
 * baselines that repository offers. The default baseline is the last committed layer, so a new
 * workspace never inherits uncommitted work; a stock Git host can only promise HEAD.
 * @module dsh-handoff/workspace-create
 */
import type { Context } from '@deepseek-ai/cordis'
import { PACKAGE_NAME } from './identity.js'

/** One baseline: the `jj -r` revision spelled in the token the host accepts. */
export interface WorkspaceBaseline {
  readonly label: string
  readonly from?: string
}

/** What one target directory supports for a fresh workspace. */
export interface TargetCreate {
  readonly baselines: readonly WorkspaceBaseline[]
  readonly git: boolean
  readonly blocked?: string
}

const BASELINE_COMMITTED: WorkspaceBaseline = { label: '最近已提交层（@-）', from: '@-' }
const BASELINE_WORKING: WorkspaceBaseline = { label: '当前工作副本（@，含未提交）', from: '@' }
const BASELINE_HEAD: WorkspaceBaseline = { label: '当前 HEAD' }

/** Whether this composition can make a fresh workspace at all: the card needs the answer to offer the option, each directory's own support arrives on demand. */
export function canCreateAnywhere(ctx: Context): boolean {
  const worktrees = ctx.get('worktrees')
  return typeof worktrees?.createDetached === 'function' || typeof worktrees?.create === 'function'
}

/**
 * Snapshot what one target directory supports: absent when the composition cannot create at all,
 * `blocked` when it can but this directory offers no usable repository.
 * @param ctx - host context owning the optional worktree service.
 * @param sessionId - live session whose sandbox policy runs the repository probes.
 * @param path - target directory to inspect.
 */
export async function snapshotTargetCreate(
  ctx: Context,
  sessionId: string,
  path: string,
): Promise<TargetCreate | undefined> {
  if (!canCreateAnywhere(ctx)) return undefined
  const worktrees = ctx.get('worktrees')
  if (worktrees === undefined) return undefined
  if (typeof worktrees.status !== 'function') {
    return { baselines: [BASELINE_HEAD], git: true }
  }
  try {
    const status = await worktrees.status(sessionId, path)
    if (status.kind === 'none') {
      return { baselines: [], git: true, blocked: '该目录不在 git / jj 仓库内' }
    }
    if (status.kind === 'git') return { baselines: [BASELINE_HEAD], git: true }
    return {
      baselines: [
        BASELINE_COMMITTED,
        BASELINE_WORKING,
        ...(status.bookmarks ?? []).map((name) => ({ label: name, from: name })),
      ],
      git: false,
    }
  } catch (error) {
    ctx
      .logger(PACKAGE_NAME)
      .warn('workspace status unavailable for %s', path, { error: String(error) })
    return {
      baselines: [],
      git: false,
      blocked: `读不到该仓库的信息：${String(error)}`,
    }
  }
}

/** The baseline a creation request names, when the target actually offers it. */
export function baselineFor(
  target: TargetCreate | undefined,
  from: string | undefined,
): WorkspaceBaseline | undefined {
  if (target === undefined || target.blocked !== undefined) return undefined
  if (from === undefined) return target.baselines[0]
  return target.baselines.find((baseline) => baseline.from === from)
}

/** Whether creation can run before a session exists: only when the target is the session's own directory. */
export function canCreateDetached(ctx: Context): boolean {
  return typeof ctx.get('worktrees')?.createDetached === 'function'
}
