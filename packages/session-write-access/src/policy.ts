/**
 * Pure combination of the stock resolved policy with one authorization group. Kept separate from the service so the exact rule the filesystem fence and confined shell consume can be tested without composing a Host.
 * @module dsh-session-write-access/policy
 */
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { GroupRecord } from './domain.js'
import { mergeWritableRoots } from './paths.js'

/**
 * Apply one call's effective workspace and the family's extra directories. Under `read-only` and
 * `danger-full-access` the stock policy is untouched: grants never turn read-only into a write mode.
 * @param base - the stock policy for this call (mode, workspace, deployment roots).
 * @param group - the session family's committed authorization group.
 * @param workspaceRoot - this call's effective workspace; the group value is the family ceiling.
 * @returns the policy every enforcing family will read for this call.
 */
export function applyGroupPolicy(
  base: SandboxExecutionPolicy,
  group: Pick<GroupRecord, 'workspaceRoot' | 'grants'>,
  workspaceRoot: string = group.workspaceRoot,
): SandboxExecutionPolicy {
  if (base.mode !== 'workspace-write') return base
  const merged = mergeWritableRoots(
    base.additionalWritableRoots,
    group.grants.map((grant) => grant.path),
  )
  return {
    ...base,
    workspaceRoot,
    ...(merged === undefined ? {} : { additionalWritableRoots: merged }),
  }
}
