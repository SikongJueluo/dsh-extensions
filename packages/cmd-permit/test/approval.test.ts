/** @module dsh-cmd-permit/approval.test */
import { describe, expect, it } from 'vitest'
import type { Volatile, VolatileSnapshot } from '@deepseek-ai/cordis'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { CmdPermit } from '../src/index.js'
import type { Config } from '../src/index.js'

const vol = <T>(value: T): Volatile<T> => ({ get: () => value as VolatileSnapshot<T> })

interface Fixture {
  events: { type: string; data: unknown }[]
  injected: { source?: { kind?: string; summary?: string } }[]
  service: CmdPermit
  answer(
    callId: string | undefined,
    toolName?: string,
  ): Promise<{ outcome: ApprovalOutcome; fellThrough: boolean }>
}

function makeFixture(
  overrides: Partial<Record<keyof Config, unknown>> = {},
  acpProvider?: unknown,
): Fixture {
  const listeners: {
    type: string
    fn: (...args: unknown[]) => Promise<ApprovalOutcome>
    prepend: boolean
  }[] = []
  const events: { type: string; data: unknown }[] = []
  const injected: unknown[] = []
  const session = {
    id: 'sess-1',
    snapshotEvents: () => [...events],
    append: () => {
      throw new Error('notices must go through agent.inject(), not a surface append')
    },
  }
  const agent = { id: 'agent-1', session, inject: (message: unknown) => injected.push(message) }
  const ctx = {
    reflect: { provide: () => {} },
    logger: { info: () => {}, warn: () => {} },
    get: (name: string) => (name === 'acpProvider' ? acpProvider : undefined),
    on: (type: string, fn: (...args: unknown[]) => Promise<ApprovalOutcome>, prepend = false) => {
      listeners.push({ type, fn, prepend })
      return () => {}
    },
  }
  const config = {
    enabled: vol(true),
    allow: vol(['rtk', 'cargo']),
    allowPattern: vol([]),
    denyShape: vol([]),
    maxMode: vol('danger-full-access'),
    ...overrides,
  }
  const service = new CmdPermit(ctx as never, config as never)
  const answer = (callId: string | undefined, toolName = 'bash') => {
    const entry = listeners.find((item) => item.type === 'approval/request')
    if (entry === undefined) throw new Error('no approval/request listener registered')
    let fellThrough = false
    const outcome = entry.fn({ agent, toolName, callId, signal: undefined }, async () => {
      fellThrough = true
      return 'rejected' as const
    })
    return outcome.then((value) => ({ outcome: value, fellThrough }))
  }
  return { events, injected: injected as Fixture['injected'], service, answer }
}

function ptcBash(fixture: Fixture, subCallId: string, args: Record<string, unknown>): void {
  fixture.events.push({
    type: 'tool/ptc-dispatch-start',
    data: { rootCallId: 'root', parentCallId: 'root', subCallId, name: 'bash', arguments: args },
  })
}

describe('cmd-permit answerer over PTC evidence', () => {
  it('auto-allows an allowlisted PTC bash sub-call with a notice', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', { command: 'rtk sync', sandbox_permissions: 'workspace-write' })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(outcome).toBe('allowed-once')
    expect(fellThrough).toBe(false)
    expect(fixture.injected).toHaveLength(1)
    expect(fixture.injected[0]?.source?.kind).toBe('cmd-permit')
    expect(fixture.injected[0]?.source?.summary).toContain('rtk')
  })

  it('still auto-allows a directly dispatched allowlisted call', async () => {
    const fixture = makeFixture()
    fixture.events.push({
      type: 'tool/call',
      data: {
        callId: 'c1',
        name: 'bash',
        arguments: JSON.stringify({
          command: 'cargo build',
          sandbox_permissions: 'workspace-write',
        }),
      },
    })
    const { outcome, fellThrough } = await fixture.answer('c1')
    expect(outcome).toBe('allowed-once')
    expect(fellThrough).toBe(false)
  })

  it('does not let an allowlisted sibling cover its uncovered neighbor', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', {
      command: 'npm install',
      sandbox_permissions: 'workspace-write',
    })
    ptcBash(fixture, 'root:ptc:2', { command: 'rtk sync', sandbox_permissions: 'workspace-write' })
    const uncovered = await fixture.answer('root:ptc:1')
    expect(uncovered.fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
    const covered = await fixture.answer('root:ptc:2')
    expect(covered.outcome).toBe('allowed-once')
    expect(fixture.injected).toHaveLength(1)
  })

  it('defers a high-risk PTC sub-call even when its head is allowlisted', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', {
      command: 'cargo build && sudo rm -rf /tmp/x',
      sandbox_permissions: 'danger-full-access',
    })
    const { fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })

  it('defers a PTC sub-call that carries no escalation mode', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', { command: 'rtk sync' })
    const { fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })

  it('defers when the requested mode is wider than maxMode', async () => {
    const fixture = makeFixture({ maxMode: vol('workspace-write') })
    ptcBash(fixture, 'root:ptc:1', {
      command: 'rtk sync',
      sandbox_permissions: 'danger-full-access',
    })
    const { fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })

  it('defers when a non-bash record disputes the sub-call id', async () => {
    const fixture = makeFixture()
    fixture.events.push(
      {
        type: 'tool/ptc-dispatch-start',
        data: {
          rootCallId: 'root',
          parentCallId: 'root',
          subCallId: 'root:ptc:1',
          name: 'bash',
          arguments: { command: 'rtk sync', sandbox_permissions: 'workspace-write' },
        },
      },
      {
        type: 'tool/ptc-dispatch-start',
        data: {
          rootCallId: 'root',
          parentCallId: 'root',
          subCallId: 'root:ptc:1',
          name: 'read',
          arguments: { file_path: 'a.txt' },
        },
      },
    )
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(fixture.injected).toEqual([])
  })

  it('falls back to the chain when no evidence exists for the call id', async () => {
    const fixture = makeFixture()
    const { fellThrough } = await fixture.answer('root:ptc:9')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })
})

const externalCommand = (command: string) => ({
  kind: 'command',
  command,
  sandboxPermissions: 'workspace-write',
  suppressNotice: true,
})

describe('cmd-permit answerer over ACP evidence', () => {
  it('allowlists an external command without a tool call or injected notice', async () => {
    const fixture = makeFixture({}, { approvalEvidence: () => externalCommand('cargo build') })
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
    expect(fixture.events).toEqual([])
    expect(fixture.injected).toEqual([])
  })

  it.each(['sudo cargo build', 'uv sync'])(
    'defers the external command %s without a notice',
    async (command) => {
      const fixture = makeFixture({}, { approvalEvidence: () => externalCommand(command) })
      expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
        outcome: 'rejected',
        fellThrough: true,
      })
      expect(fixture.injected).toEqual([])
    },
  )

  it('honors configured high-risk shapes for external commands', async () => {
    const fixture = makeFixture(
      { denyShape: vol(['cargo build']) },
      { approvalEvidence: () => externalCommand('cargo build') },
    )
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })

  it('honors maxMode for external commands', async () => {
    const fixture = makeFixture(
      { maxMode: vol('read-only') },
      { approvalEvidence: () => externalCommand('cargo build') },
    )
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })

  it.each([undefined, { kind: 'file', command: 'cargo build' }])(
    'defers missing or non-command evidence: %j',
    async (evidence) => {
      const fixture = makeFixture({}, { approvalEvidence: () => evidence })
      expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
      expect(fixture.injected).toEqual([])
    },
  )

  it('defers ACP requests on hosts without the provider', async () => {
    const fixture = makeFixture()
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
  })

  it('keeps native Bash evidence and notices independent of an ACP provider', async () => {
    let queries = 0
    const fixture = makeFixture(
      {},
      {
        approvalEvidence: () => {
          queries += 1
          return externalCommand('sudo rm -rf /tmp/x')
        },
      },
    )
    ptcBash(fixture, 'native', { command: 'cargo build', sandbox_permissions: 'workspace-write' })
    expect((await fixture.answer('native')).outcome).toBe('allowed-once')
    expect(queries).toBe(0)
    expect(fixture.injected).toHaveLength(1)
  })
})

interface RecordedDecision {
  readonly req: unknown
  readonly decision: unknown
}

function recordingProvider(
  evidence: unknown,
  onRecord?: () => void,
): {
  decisions: RecordedDecision[]
  provider: unknown
} {
  const decisions: RecordedDecision[] = []
  return {
    decisions,
    provider: {
      approvalEvidence: () => evidence,
      recordApprovalDecision: (req: unknown, decision: unknown) => {
        onRecord?.()
        decisions.push({ req, decision })
      },
    },
  }
}

describe('cmd-permit external write-scope guard', () => {
  it('defers an external command that asks for unbounded write access', async () => {
    const { decisions, provider } = recordingProvider({
      kind: 'command',
      command: 'cargo build',
      sandboxPermissions: 'danger-full-access',
      suppressNotice: true,
    })
    const fixture = makeFixture({}, provider)
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'rejected',
      fellThrough: true,
    })
    expect(decisions).toEqual([])
    expect(fixture.injected).toEqual([])
  })

  it('keeps claiming native Bash escalations at the configured maxMode', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'native', {
      command: 'cargo build',
      sandbox_permissions: 'danger-full-access',
    })
    expect((await fixture.answer('native')).outcome).toBe('allowed-once')
    expect(fixture.injected).toHaveLength(1)
  })
})

describe('cmd-permit external decision reporting', () => {
  it('reports an allowlisted external command with its winning rule', async () => {
    const { decisions, provider } = recordingProvider(externalCommand('cargo build'))
    const fixture = makeFixture({}, provider)
    expect((await fixture.answer(undefined, 'acp:agy')).outcome).toBe('allowed-once')
    expect(decisions.map(({ decision }) => decision)).toEqual([
      { source: 'cmd-permit', outcome: 'allowed', via: 'cargo' },
    ])
    expect(fixture.injected).toEqual([])
  })

  it('reports a high-risk deferral for a built-in irreversibility shape', async () => {
    const { decisions, provider } = recordingProvider(externalCommand('sudo cargo build'))
    const fixture = makeFixture({}, provider)
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(decisions.map(({ decision }) => decision)).toEqual([
      { source: 'cmd-permit', outcome: 'high-risk' },
    ])
    expect(fixture.injected).toEqual([])
  })

  it('reports a high-risk deferral for a configured deny shape', async () => {
    const { decisions, provider } = recordingProvider(externalCommand('cargo build'))
    const fixture = makeFixture({ denyShape: vol(['cargo build']) }, provider)
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(decisions.map(({ decision }) => decision)).toEqual([
      { source: 'cmd-permit', outcome: 'high-risk' },
    ])
    expect(fixture.injected).toEqual([])
  })

  it('reports nothing when an uncovered external command falls through', async () => {
    const { decisions, provider } = recordingProvider(externalCommand('npm install'))
    const fixture = makeFixture({}, provider)
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(decisions).toEqual([])
  })

  it('reports nothing for native Bash approvals', async () => {
    const { decisions, provider } = recordingProvider(externalCommand('cargo build'))
    const fixture = makeFixture({}, provider)
    ptcBash(fixture, 'native', { command: 'cargo build', sandbox_permissions: 'workspace-write' })
    expect((await fixture.answer('native')).outcome).toBe('allowed-once')
    expect(decisions).toEqual([])
  })

  it('keeps the decision when the provider exposes only approval evidence', async () => {
    const fixture = makeFixture({}, { approvalEvidence: () => externalCommand('cargo build') })
    expect((await fixture.answer(undefined, 'acp:agy')).outcome).toBe('allowed-once')
    expect(fixture.injected).toEqual([])
  })

  it('keeps the decision when reporting throws', async () => {
    let reports = 0
    const { provider } = recordingProvider(externalCommand('cargo build'), () => {
      reports += 1
      throw new Error('provider log is unavailable')
    })
    const fixture = makeFixture({}, provider)
    expect((await fixture.answer(undefined, 'acp:agy')).outcome).toBe('allowed-once')
    expect(reports).toBe(1)
    expect(fixture.injected).toEqual([])
  })
})
