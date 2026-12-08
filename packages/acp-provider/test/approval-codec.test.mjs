import { describe, expect, it, vi } from 'vitest'
import { requestPermission } from '../src/approval.ts'

function setup() {
  const controller = new AbortController()
  const agent = {}
  const evidence = new WeakMap()
  const request = vi.fn(async () => 'allowed-once')
  const sandboxPolicy = { mode: 'workspace-write', workspaceRoot: '/workspace' }
  const ctx = {
    agent,
    signal: controller.signal,
    cwd: '/workspace',
    sandboxPolicy,
    approval: { request },
    evidence,
  }
  return { controller, ctx, evidence, request }
}

const execute = {
  toolCall: {
    kind: 'execute',
    name: 'run_command',
    rawInput: { CommandLine: 'printf hello', Cwd: '/workspace' },
    args: { command: 'printf goodbye', workdir: '/elsewhere', toolSummary: 'Print a greeting' },
  },
}

function firstRequest(request) {
  const [arg] = request.mock.calls[0] ?? []
  expect(arg).toBeDefined()
  return arg
}

describe('ACP permission evidence', () => {
  it('prefers rawInput and gives the answerer command evidence only during the request', async () => {
    const { ctx, evidence, request } = setup()
    request.mockImplementation(async (req) => {
      expect(req).toEqual({
        agent: ctx.agent,
        signal: ctx.signal,
        toolName: 'acp:run_command',
        reason: 'Print a greeting\nprintf hello',
      })
      expect(evidence.get(req)).toEqual({
        kind: 'command',
        command: 'printf hello',
        workdir: '/workspace',
        description: 'Print a greeting',
        sandboxPermissions: 'workspace-write',
        suppressNotice: true,
      })
      return 'allowed-once'
    })
    expect(await requestPermission(execute, ctx)).toBe('allowed-once')
    expect(evidence.has(firstRequest(request))).toBe(false)
  })

  it('uses args aliases when rawInput has no valid command', async () => {
    const { ctx, evidence, request } = setup()
    request.mockImplementation(async (req) => {
      expect(evidence.get(req)).toEqual({
        kind: 'command',
        command: 'printf goodbye',
        workdir: '/elsewhere',
        description: 'Print a greeting',
        sandboxPermissions: 'read-only',
        suppressNotice: true,
      })
      return 'rejected'
    })
    const toolCall = { ...execute.toolCall, rawInput: { CommandLine: [] } }
    expect(
      await requestPermission(
        { toolCall },
        { ...ctx, sandboxPolicy: { ...ctx.sandboxPolicy, mode: 'read-only' } },
      ),
    ).toBe('rejected')
  })

  it('sends non-command operations and dialect extraction misses to native approval', async () => {
    const { ctx, evidence, request } = setup()
    request.mockImplementation(async (req) => {
      expect(evidence.has(req)).toBe(false)
      return 'rejected'
    })
    const read = {
      toolCall: { ...execute.toolCall, kind: 'read', name: 'read_file', title: 'Read a file' },
    }
    expect(await requestPermission(read, ctx)).toBe('rejected')
    expect(firstRequest(request)).toMatchObject({
      toolName: 'acp:read_file',
      reason: 'Read a file',
    })
    const extractApproval = vi.fn(() => undefined)
    expect(await requestPermission(execute, { ...ctx, extractApproval })).toBe('rejected')
    expect(extractApproval).toHaveBeenCalledWith(execute)
  })

  it('cleans custom evidence when native approval rejects', async () => {
    const { ctx, evidence, request } = setup()
    const dialectEvidence = {
      kind: 'command',
      command: 'printf dialect',
      sandboxPermissions: 'workspace-write',
      suppressNotice: true,
    }
    request.mockImplementation(async (req) => {
      expect(evidence.get(req)).toBe(dialectEvidence)
      throw new Error('audit write failed')
    })
    await expect(
      requestPermission(execute, { ...ctx, extractApproval: () => dialectEvidence }),
    ).rejects.toThrow('audit write failed')
    expect(evidence.has(firstRequest(request))).toBe(false)
  })

  it('fails closed without approval and preserves a turn abort over a late grant', async () => {
    const { controller, ctx, evidence, request } = setup()
    expect(await requestPermission(execute, { ...ctx, approval: undefined })).toBe('unavailable')
    expect(request).not.toHaveBeenCalled()
    request.mockImplementation(async () => {
      controller.abort()
      return 'allowed-once'
    })
    expect(await requestPermission(execute, ctx)).toBe('cancelled')
    expect(evidence.has(firstRequest(request))).toBe(false)
    expect(await requestPermission(execute, ctx)).toBe('cancelled')
    expect(request).toHaveBeenCalledTimes(1)
  })
})
