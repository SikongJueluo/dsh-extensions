import type { Logger } from '@deepseek-ai/cordis'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalService,
} from '@deepseek-ai/dsh-user-approval'
import { appendApprovalDecision, type ApprovalTarget } from './decision-records.js'
import { allowsSafeReadOrSearch } from './safe-read.js'
import { isRecord } from './transport.js'
import type { AcpDialect, ExternalCommandApprovalEvidence } from './types.js'
import { allowsWorkspaceWriteFileEdit } from './workspace-write.js'

interface ApprovalContext {
  agent: ApprovalRequest['agent']
  signal: AbortSignal
  cwd: string
  backendCwd?: string
  sandboxPolicy?: SandboxExecutionPolicy
  extractApproval?: AcpDialect['extractApproval']
  approval?: Pick<ApprovalService, 'request'>
  evidence: WeakMap<ApprovalRequest, ExternalCommandApprovalEvidence>
  logger?: Pick<Logger, 'warn'>
}

const targets = new WeakMap<ApprovalRequest, ApprovalTarget>()

/**
 * Read the command facts captured for one live approval request.
 * @param req - the approval request an external answerer is deciding.
 * @returns the captured target while the request is pending, else undefined.
 */
export function approvalTargetOf(req: ApprovalRequest): ApprovalTarget | undefined {
  return targets.get(req)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** Keep one opaque identifier verbatim: trimming it would split it from the row it joins. */
function rawIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function commandInput(
  toolCall: Record<string, unknown>,
): Pick<ExternalCommandApprovalEvidence, 'command' | 'workdir' | 'description'> | undefined {
  if (toolCall.kind !== 'execute') return undefined
  const inputs = [toolCall.rawInput, toolCall.args].filter((input) => isRecord(input))
  const firstField = (primary: string, alternate: string) => {
    for (const input of inputs) {
      const value = nonEmptyString(input[primary]) ?? nonEmptyString(input[alternate])
      if (value !== undefined) return value
    }
    return undefined
  }
  const command = firstField('CommandLine', 'command')
  if (command === undefined) return undefined
  return {
    command,
    workdir: firstField('Cwd', 'workdir'),
    description: firstField('toolSummary', 'description'),
  }
}

export async function requestPermission(
  params: Record<string, unknown>,
  {
    agent,
    signal,
    cwd,
    backendCwd,
    sandboxPolicy,
    extractApproval,
    approval,
    evidence,
    logger,
  }: ApprovalContext,
): Promise<ApprovalOutcome> {
  if (signal.aborted) return 'cancelled'
  if (!approval || !isRecord(params.toolCall)) return 'unavailable'
  const toolCall = params.toolCall
  const extracted = extractApproval?.(params)
  const command = extractApproval ? extracted : commandInput(toolCall)
  const proof: ExternalCommandApprovalEvidence | undefined =
    extracted ??
    (command && sandboxPolicy
      ? {
          ...command,
          kind: 'command',
          sandboxPermissions: sandboxPolicy.mode,
          suppressNotice: true,
        }
      : undefined)
  const name = nonEmptyString(toolCall.name) ?? nonEmptyString(toolCall.kind) ?? 'tool'
  const reason = command
    ? [command.description, command.command].filter(Boolean).join('\n')
    : (nonEmptyString(toolCall.title) ?? `ACP requests approval for ${name}`)
  const toolCallId = rawIdentifier(toolCall.toolCallId)
  const target: ApprovalTarget = {
    session: agent.session,
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(command === undefined ? {} : { command: command.command }),
  }
  if (workspaceWriteVerdict(toolCall, sandboxPolicy, cwd, backendCwd, logger)) {
    appendApprovalDecision(target, { source: 'workspace-write', outcome: 'allowed' }, logger)
    return 'allowed-once'
  }
  if (safeReadVerdict(toolCall, sandboxPolicy, cwd, backendCwd, logger)) {
    appendApprovalDecision(target, { source: 'safe-read', outcome: 'allowed' }, logger)
    return 'allowed-once'
  }
  const req: ApprovalRequest = { agent, toolName: `acp:${name}`, reason, signal }
  if (proof) evidence.set(req, proof)
  targets.set(req, target)
  try {
    const outcome = await approval.request(req)
    return signal.aborted ? 'cancelled' : outcome
  } finally {
    evidence.delete(req)
    targets.delete(req)
  }
}

/** Treat an unusable policy or root derivation as a refusal, never as an allow. */
function workspaceWriteVerdict(
  toolCall: Record<string, unknown>,
  policy: SandboxExecutionPolicy | undefined,
  cwd: string,
  backendCwd: string | undefined,
  logger?: Pick<Logger, 'warn'>,
): boolean {
  if (policy === undefined) return false
  try {
    return allowsWorkspaceWriteFileEdit(toolCall, policy, cwd, backendCwd)
  } catch (error) {
    logger?.warn('acp-provider: workspace-write roots unusable: %s', String(error))
    return false
  }
}

/** Refuse when the policy or its roots cannot be resolved, as the write verdict does. */
function safeReadVerdict(
  toolCall: Record<string, unknown>,
  policy: SandboxExecutionPolicy | undefined,
  cwd: string,
  backendCwd: string | undefined,
  logger?: Pick<Logger, 'warn'>,
): boolean {
  if (policy === undefined) return false
  try {
    return allowsSafeReadOrSearch(toolCall, policy, cwd, backendCwd)
  } catch (error) {
    logger?.warn('acp-provider: safe read roots unusable: %s', String(error))
    return false
  }
}
