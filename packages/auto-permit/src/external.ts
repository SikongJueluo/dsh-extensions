/**
 * Reads command evidence the mounted ACP provider publishes in-process, without depending on its package.
 * @module dsh-auto-permit/external
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { collectEvidence, resolveWorkdir } from './evidence.js'
import type { BashCall, Evidence } from './evidence.js'
import { isRecord } from './record.js'

/** Structured command evidence an external approval source exposes for one request. */
export interface ExternalCommandApprovalEvidence {
  readonly kind: 'command'
  readonly command: string
  readonly workdir?: string
  readonly description?: string
  readonly sandboxPermissions: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly suppressNotice: true
}

const SANDBOX_MODES: ReadonlySet<string> = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
])

interface AcpProviderLike {
  approvalEvidence(request: ApprovalRequest): unknown
}

function isAcpProviderLike(value: unknown): value is AcpProviderLike {
  return isRecord(value) && typeof value.approvalEvidence === 'function'
}

function isExternalCommandEvidence(value: unknown): value is ExternalCommandApprovalEvidence {
  if (!isRecord(value)) return false
  if (value.kind !== 'command') return false
  if (typeof value.command !== 'string' || value.command === '') return false
  if (typeof value.sandboxPermissions !== 'string') return false
  if (!SANDBOX_MODES.has(value.sandboxPermissions)) return false
  if (value.workdir !== undefined && typeof value.workdir !== 'string') return false
  if (value.description !== undefined && typeof value.description !== 'string') return false
  return value.suppressNotice === true
}

/**
 * Query the mounted ACP provider for structured command evidence.
 * @param ctx - the context that may host the provider service.
 * @param req - the approval request to answer for.
 * @returns the validated evidence; undefined for native or non-command requests.
 */
export function externalCommandEvidence(
  ctx: Context,
  req: ApprovalRequest,
): ExternalCommandApprovalEvidence | undefined {
  const provider: unknown = ctx.get('acpProvider')
  if (!isAcpProviderLike(provider)) return undefined
  const value = provider.approvalEvidence(req)
  return isExternalCommandEvidence(value) ? value : undefined
}

/**
 * Build session evidence around an externally sourced command.
 * @param session - the session the approval belongs to.
 * @param evidence - the validated external command evidence.
 * @param effectiveCwd - the host-recorded working directory, when available.
 * @returns the folded session evidence with the external command in place of a tool call.
 */
export function collectExternalEvidence(
  session: Session,
  evidence: ExternalCommandApprovalEvidence,
  effectiveCwd?: string,
): Evidence {
  const base = collectEvidence(session, '', effectiveCwd)
  const call: BashCall = {
    command: evidence.command,
    sandboxPermissions: evidence.sandboxPermissions,
    ...(evidence.description === undefined ? {} : { description: evidence.description }),
    ...(evidence.workdir === undefined ? {} : { workdir: evidence.workdir }),
  }
  return {
    ...base,
    call,
    external: true,
    resolvedWorkdir: resolveWorkdir(evidence.workdir, base.effectiveCwd),
    exactRepeat: false,
    exactRepeatSources: [],
  }
}
