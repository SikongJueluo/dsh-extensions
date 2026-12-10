/**
 * The new-workspace option: whether a handoff may create one, and which baselines it may start from.
 * The default baseline is the last committed layer, so a new workspace never inherits uncommitted
 * work; a stock Git host can only promise HEAD.
 * @module dsh-handoff/workspace-create
 */
import type { Context } from '@deepseek-ai/cordis'
import { PACKAGE_NAME } from './identity.js'

/** One baseline the card may offer: the `jj -r` revision spelled in the same token the host accepts. */
export interface WorkspaceBaseline {
  readonly label: string
  readonly from?: string
}

/** What a handoff may do about a fresh workspace: nothing (absent) or a baseline roster. */
export interface WorkspaceCreateOffer {
  readonly baselines: readonly WorkspaceBaseline[]
  readonly git: boolean
}

const BASELINE_COMMITTED: WorkspaceBaseline = { label: '最近已提交层（@-）', from: '@-' }
const BASELINE_WORKING: WorkspaceBaseline = {
  label: '当前工作副本（@，含未提交）',
  from: '@',
}
const BASELINE_HEAD: WorkspaceBaseline = { label: '当前 HEAD' }

/**
 * Snapshot the creation offer for one session: absent when the composition has no worktree service,
 * when it cannot create at all, or when the directory is not a repository it can branch from.
 * @param ctx - host context owning the optional worktree service.
 * @param sessionId - live session whose repository and sandbox policy the service resolves.
 * @returns the baseline roster, or `undefined` when creation must stay hidden.
 */
export async function snapshotWorkspaceCreate(
  ctx: Context,
  sessionId: string,
): Promise<WorkspaceCreateOffer | undefined> {
  const worktrees = ctx.get('worktrees')
  if (worktrees === undefined) return undefined
  const canCreate =
    typeof worktrees.createDetached === 'function' || typeof worktrees.create === 'function'
  if (!canCreate) return undefined
  let baselines: WorkspaceBaseline[] = [BASELINE_COMMITTED, BASELINE_WORKING]
  let git = false
  if (typeof worktrees.status !== 'function') {
    baselines = [BASELINE_HEAD]
    git = true
  } else {
    try {
      const status = await worktrees.status(sessionId)
      if (status.kind === 'none') return undefined
      if (status.kind === 'git') {
        git = true
        baselines = [BASELINE_HEAD]
      } else {
        baselines = [
          BASELINE_COMMITTED,
          BASELINE_WORKING,
          ...(status.bookmarks ?? []).map((name) => ({ label: name, from: name })),
        ]
      }
    } catch (error) {
      ctx.logger(PACKAGE_NAME).warn('workspace status unavailable; keeping the generic baselines', {
        error: String(error),
      })
    }
  }
  return { baselines, git }
}

/** The baseline a request names, when the offer actually carries it. */
export function baselineFor(
  offer: WorkspaceCreateOffer | undefined,
  from: string | undefined,
): WorkspaceBaseline | undefined {
  if (offer === undefined) return undefined
  if (from === undefined) return offer.baselines[0]
  return offer.baselines.find((baseline) => baseline.from === from)
}

/** Whether a new workspace can be created without an existing session, i.e. the clean order applies. */
export function canCreateDetached(ctx: Context): boolean {
  return typeof ctx.get('worktrees')?.createDetached === 'function'
}
