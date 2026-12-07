import type {
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalService,
} from '@deepseek-ai/dsh-user-approval'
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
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
  try {
    const outcome = await approval.request(req)
    return signal.aborted ? 'cancelled' : outcome
  } finally {
    evidence.delete(req)
  }
}
