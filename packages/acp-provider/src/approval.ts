import type {
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalService,
} from '@deepseek-ai/dsh-user-approval'
import type { ApprovalTarget } from './decision-records.js'
import { isRecord } from './transport.js'
import type { AcpDialect, ExternalCommandApprovalEvidence } from './types.js'

interface ApprovalContext {
  agent: ApprovalRequest['agent']
  signal: AbortSignal
  sandboxPermissions?: ExternalCommandApprovalEvidence['sandboxPermissions']
  extractApproval?: AcpDialect['extractApproval']
  approval?: Pick<ApprovalService, 'request'>
  evidence: WeakMap<ApprovalRequest, ExternalCommandApprovalEvidence>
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
  { agent, signal, sandboxPermissions, extractApproval, approval, evidence }: ApprovalContext,
): Promise<ApprovalOutcome> {
  if (signal.aborted) return 'cancelled'
  if (!approval || !isRecord(params.toolCall)) return 'unavailable'
  const toolCall = params.toolCall
  const extracted = extractApproval?.(params)
  const command = extractApproval ? extracted : commandInput(toolCall)
  const proof: ExternalCommandApprovalEvidence | undefined =
    extracted ??
    (command && sandboxPermissions
      ? { ...command, kind: 'command', sandboxPermissions, suppressNotice: true }
      : undefined)
  const name = nonEmptyString(toolCall.name) ?? nonEmptyString(toolCall.kind) ?? 'tool'
  const reason = command
    ? [command.description, command.command].filter(Boolean).join('\n')
    : (nonEmptyString(toolCall.title) ?? `ACP requests approval for ${name}`)
  const req: ApprovalRequest = { agent, toolName: `acp:${name}`, reason, signal }
  if (proof) evidence.set(req, proof)
  const toolCallId = rawIdentifier(toolCall.toolCallId)
  targets.set(req, {
    session: agent.session,
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(command === undefined ? {} : { command: command.command }),
  })
  try {
    const outcome = await approval.request(req)
    return signal.aborted ? 'cancelled' : outcome
  } finally {
    evidence.delete(req)
    targets.delete(req)
  }
}
