import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import {
  apply,
  Config,
  CONTAINER_RISKS,
  EXTERNAL_SYSTEM_PROMPT,
  SYSTEM_PROMPT,
} from '../src/index.js'

const WRAPPERS = { 'vivado-run': { description: 'Local Vivado toolchain entry' } }

const PROJECTS = mkdtempSync(join(tmpdir(), 'dsh-auto-permit-approval-'))
const WORKSPACE = join(PROJECTS, 'projA')
const EXTRA_ROOT = join(PROJECTS, 'projB')
const LIBRARY = join(PROJECTS, 'projC')
for (const directory of [WORKSPACE, EXTRA_ROOT, LIBRARY]) mkdirSync(directory)

afterAll(() => {
  rmSync(PROJECTS, { recursive: true, force: true })
})

interface Fixture {
  events: { type: string; data: unknown }[]
  injected: {
    source?: { kind?: string; summary?: string }
    content?: { type: string; text?: string }[]
  }[]
  appended: unknown[]
  llmCalls: {
    system?: string
    messages: { content: { type: string; text?: string }[] }[]
  }[]
  answer(
    callId: string | undefined,
    toolName?: string,
    chainOutcome?: ApprovalOutcome,
  ): Promise<{ outcome: ApprovalOutcome; fellThrough: boolean }>

  judgeVerdicts(verdicts: string[]): void
}

function makeFixture(
  cmdPermit?: unknown,
  options: {
    verdicts?: string[]
    readFiles?: string[]
    trustedWrappers?: typeof WRAPPERS
    workspace?: string
    workingDirectory?: string
    timeoutMs?: number
    acpProvider?: unknown
    sandboxPolicy?: { resolve(request: { session: { id: string } }): unknown }
  } = {},
): Fixture {
  const listeners: {
    type: string
    fn: (...args: unknown[]) => Promise<ApprovalOutcome>
    prepend: boolean
  }[] = []
  const events: { type: string; data: unknown }[] = []
  const injected: unknown[] = []
  const appended: unknown[] = []
  const llmCalls: unknown[] = []
  const verdictQueue: string[] = [...(options.verdicts ?? [])]
  const session = {
    id: 'sess-1',
    snapshotEvents: () => [...events],
    ...(options.workspace === undefined ? {} : { header: { cwd: options.workspace } }),
    append: (type: string, data: unknown, opts: unknown) => {
      appended.push({ type, data, opts })
    },
  }
  const agent = { id: 'agent-1', session, inject: (message: unknown) => injected.push(message) }
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    get: (name: string) => {
      if (name === 'cmdPermit') return cmdPermit
      if (name === 'acpProvider') return options.acpProvider
      if (name === 'sandboxPolicy') return options.sandboxPolicy
      if (name === 'workingDirectory' && options.workingDirectory !== undefined) {
        return { get: () => options.workingDirectory }
      }
      return undefined
    },
    on: (type: string, fn: (...args: unknown[]) => Promise<ApprovalOutcome>, prepend = false) => {
      listeners.push({ type, fn, prepend })
      return () => {}
    },
    llm: {
      stream: (request: unknown) => {
        llmCalls.push(request)
        const path = options.readFiles?.[llmCalls.length - 1]
        return (async function* () {
          if (path !== undefined) {
            yield {
              type: 'tool-call-delta',
              index: 0,
              id: `read-${llmCalls.length}`,
              name: 'read_file',
              argumentsDelta: JSON.stringify({ path }),
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          const verdict = verdictQueue.shift()
          if (verdict !== undefined) yield { type: 'text-delta', index: 0, text: verdict }
        })()
      },
    },
  }
  apply(
    ctx as unknown as Context,
    Config({
      provider: 'test-provider',
      model: 'test-model',
      trustedWrappers: options.trustedWrappers,
      timeoutMs: options.timeoutMs,
    }),
  )
  const answer = (
    callId: string | undefined,
    toolName = 'bash',
    chainOutcome: ApprovalOutcome = 'rejected',
  ) => {
    const entry = listeners.find((item) => item.type === 'approval/request')
    if (entry === undefined) throw new Error('no approval/request listener registered')
    let fellThrough = false
    const outcome = entry.fn({ agent, toolName, callId, signal: undefined }, async () => {
      fellThrough = true
      return chainOutcome
    })
    return outcome.then((value) => ({ outcome: value, fellThrough }))
  }
  return {
    events,
    injected: injected as Fixture['injected'],
    appended,
    llmCalls: llmCalls as Fixture['llmCalls'],
    answer,
    judgeVerdicts: (verdicts: string[]) => {
      verdictQueue.push(...verdicts)
    },
  }
}

function ptcBash(fixture: Fixture, subCallId: string, args: Record<string, unknown>): void {
  fixture.events.push({
    type: 'tool/ptc-dispatch-start',
    data: { rootCallId: 'root', parentCallId: 'root', subCallId, name: 'bash', arguments: args },
  })
}

function directBash(fixture: Fixture, callId: string, args: Record<string, unknown>): void {
  fixture.events.push({
    type: 'tool/call',
    data: { callId, name: 'bash', arguments: JSON.stringify(args) },
  })
}

function priorDirectAllowed(
  fixture: Fixture,
  callId: string,
  args: Record<string, unknown>,
  id: string,
): void {
  fixture.events.push(
    { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify(args) } },
    { type: 'approval/asked', data: { id, toolName: 'bash', callId } },
    { type: 'approval/decided', data: { id, outcome: 'allowed-once' } },
  )
}

async function chainApprove(fixture: Fixture, callId: string, command: string): Promise<void> {
  ptcBash(fixture, callId, { command, sandbox_permissions: 'danger-full-access' })
  const first = await fixture.answer(callId, 'bash', 'allowed-once')
  expect(first.fellThrough).toBe(true)
  fixture.events.push(
    { type: 'approval/asked', data: { id: `ask-${callId}`, toolName: 'bash', callId } },
    { type: 'approval/decided', data: { id: `ask-${callId}`, outcome: 'allowed-once' } },
  )
}

describe('auto-permit answerer over PTC evidence', () => {
  it('claims an allowlisted PTC sub-call before the judge, with a notice and no model call', async () => {
    const fixture = makeFixture({ isHighRisk: () => false, claim: () => ({ via: 'rtk' }) })
    ptcBash(fixture, 'root:ptc:1', { command: 'rtk sync', sandbox_permissions: 'workspace-write' })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(outcome).toBe('allowed-once')
    expect(fellThrough).toBe(false)
    expect(fixture.llmCalls).toHaveLength(0)
    expect(fixture.injected).toHaveLength(1)
    expect(fixture.injected[0]?.source?.summary).toContain('cmd-permit')

    expect(fixture.appended).toEqual([])
  })

  it('sends a disposable podman probe to the judge instead of the rm hard rule', async () => {
    const fixture = makeFixture(undefined, {
      verdicts: ['VERDICT: defer\nREASON: needs the script'],
      workspace: WORKSPACE,
      workingDirectory: WORKSPACE,
    })
    const command =
      'podman run --rm --network none -v "$PWD/out:/app:ro" ' +
      'localhost/realsense-official:2.59.1 ldd /app/bin/camera'
    directBash(fixture, 'probe', { command, sandbox_permissions: 'danger-full-access' })
    const { outcome, fellThrough } = await fixture.answer('probe')
    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(fixture.llmCalls).toHaveLength(1)
    const notices = fixture.injected.map((message) => message.source?.summary ?? '')
    expect(notices.some((summary) => summary.includes('irreversible'))).toBe(false)
    expect(notices.some((summary) => summary.includes('deferred'))).toBe(true)
  })

  it('counts preparation against the configured deadline before dispatching the judge', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
    try {
      const fixture = makeFixture(undefined, {
        timeoutMs: 50,
        verdicts: ['VERDICT: allow'],
        sandboxPolicy: {
          resolve: () => {
            clock.mockReturnValue(1060)
            return { mode: 'workspace-write', workspaceRoot: WORKSPACE }
          },
        },
      })
      directBash(fixture, 'slow-preparation', { command: 'echo hello' })
      expect(await fixture.answer('slow-preparation')).toEqual({
        outcome: 'rejected',
        fellThrough: true,
      })
      expect(fixture.llmCalls).toHaveLength(0)
      expect(fixture.injected[0]?.content?.[0]?.text).toContain('judge (timeout)')
    } finally {
      clock.mockRestore()
    }
  })

  it('renders the judge category and evidence references in the deferred notice', async () => {
    const fixture = makeFixture(undefined, {
      verdicts: [
        'VERDICT: defer\nREASON: script calls an unread helper\nEVIDENCE: scripts/build.sh:10-20',
      ],
      workspace: WORKSPACE,
      workingDirectory: WORKSPACE,
    })
    directBash(fixture, 'evidence-note', {
      command: 'bash scripts/build.sh',
      sandbox_permissions: 'danger-full-access',
    })
    await fixture.answer('evidence-note')
    const body = fixture.injected[0]?.content?.map((block) => block.text ?? '').join('\n') ?? ''
    expect(body).toContain('judge (policy): script calls an unread helper')
    expect(body).toContain('evidence: scripts/build.sh:10-20')
  })

  it('defers a high-risk PTC sub-call to the human with a high-risk notice', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', {
      command: 'sudo rm -rf /tmp/x',
      sandbox_permissions: 'danger-full-access',
    })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(fixture.llmCalls).toHaveLength(0)
    expect(
      fixture.injected.some((message) => message.source?.summary?.includes('irreversible')),
    ).toBe(true)
  })

  it('does NOT replay a log-only prior approval: the judge must see it (v3 migration)', async () => {
    const fixture = makeFixture()
    priorDirectAllowed(
      fixture,
      'd1',
      { command: 'uv sync', sandbox_permissions: 'workspace-write' },
      'a1',
    )
    ptcBash(fixture, 'root:ptc:1', { command: 'uv sync', sandbox_permissions: 'workspace-write' })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(fixture.llmCalls).toHaveLength(1)
    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(
      fixture.injected.some((message) => message.source?.summary?.includes('seen this session')),
    ).toBe(false)
  })

  it('replays an exact repeat that this process saw the CHAIN approve', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', { command: 'uv sync', sandbox_permissions: 'workspace-write' })
    const first = await fixture.answer('root:ptc:1', 'bash', 'allowed-once')
    expect(first.outcome).toBe('allowed-once')
    expect(first.fellThrough).toBe(true)

    fixture.events.push(
      { type: 'approval/asked', data: { id: 'a1', toolName: 'bash', callId: 'root:ptc:1' } },
      { type: 'approval/decided', data: { id: 'a1', outcome: 'allowed-once' } },
    )
    ptcBash(fixture, 'root:ptc:2', { command: 'uv sync', sandbox_permissions: 'workspace-write' })
    const second = await fixture.answer('root:ptc:2')
    expect(second.outcome).toBe('allowed-once')
    expect(second.fellThrough).toBe(false)
    expect(fixture.llmCalls).toHaveLength(1)
    expect(
      fixture.injected.some((message) => message.source?.summary?.includes('seen this session')),
    ).toBe(true)
  })

  it('does NOT replay its own judge allowance: each ask stands on its own', async () => {
    const fixture = makeFixture(undefined, { verdicts: ['VERDICT: allow', 'VERDICT: defer'] })
    ptcBash(fixture, 'root:ptc:1', { command: 'uv sync', sandbox_permissions: 'workspace-write' })
    const first = await fixture.answer('root:ptc:1')
    expect(first.outcome).toBe('allowed-once')
    expect(first.fellThrough).toBe(false)
    fixture.events.push(
      { type: 'approval/asked', data: { id: 'a1', toolName: 'bash', callId: 'root:ptc:1' } },
      { type: 'approval/decided', data: { id: 'a1', outcome: 'allowed-once' } },
    )
    ptcBash(fixture, 'root:ptc:2', { command: 'uv sync', sandbox_permissions: 'workspace-write' })
    const second = await fixture.answer('root:ptc:2')
    expect(fixture.llmCalls).toHaveLength(2)
    expect(second.fellThrough).toBe(true)
    expect(second.outcome).toBe('rejected')
    expect(
      fixture.injected.filter((message) => message.source?.summary?.includes('seen this session')),
    ).toHaveLength(0)
  })

  it('hands the judge the full PTC evidence and defers when it defers', async () => {
    const fixture = makeFixture()
    fixture.events.push({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'please run the suite' }] },
    })
    ptcBash(fixture, 'root:ptc:1', {
      command: 'uv sync',
      description: 'Install project dependencies',
      sandbox_permissions: 'workspace-write',
      justification: 'uv needs its cache outside the workspace',
    })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')

    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(fixture.llmCalls).toHaveLength(1)
    const text =
      fixture.llmCalls[0]?.messages[0]?.content?.map((block) => block.text ?? '').join('\n') ?? ''
    expect(text).toContain('"uv sync"')
    expect(text).toContain('"workspace-write"')
    expect(text).toContain('Install project dependencies')
    expect(text).toContain('uv needs its cache outside the workspace')
    expect(text).toContain('please run the suite')
  })

  it('falls back to the chain untouched on hosts without a start event (old hosts)', async () => {
    const fixture = makeFixture()
    fixture.events.push({
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'root',
        subCallId: 'root:ptc:1',
        name: 'bash',
        arguments: { command: 'rtk sync', sandbox_permissions: 'workspace-write' },
      },
    })
    const { fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
    expect(fixture.llmCalls).toHaveLength(0)
  })

  it('hands the call workdir, effective cwd, and immutable workspace to the judge', async () => {
    const fixture = makeFixture(undefined, {
      workspace: WORKSPACE,
      workingDirectory: WORKSPACE,
    })
    ptcBash(fixture, 'root:ptc:1', {
      command: 'podman build -t local/app:test .',
      workdir: WORKSPACE,
      sandbox_permissions: 'danger-full-access',
    })
    await fixture.answer('root:ptc:1')
    const text =
      fixture.llmCalls[0]?.messages[0]?.content?.map((block) => block.text ?? '').join('\n') ?? ''
    expect(text).toContain(`call_workdir: "${WORKSPACE}"`)
    expect(text).toContain(`effective_cwd (recorded current working directory): "${WORKSPACE}"`)
    expect(text).toContain(`resolved_working_directory (host resolution): "${WORKSPACE}"`)
    expect(text).toContain(`session_workspace (immutable original project): "${WORKSPACE}"`)
    expect(text).toMatch(/authorized_writable_roots[^\n]*:\n\s*- /u)
    expect(text.split('authorized_writable_roots')[1]).toContain(JSON.stringify(WORKSPACE))
  })

  it('falls back without a notice on malformed PTC evidence', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', { description: 'no command here' })
    const { fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
    expect(fixture.llmCalls).toHaveLength(0)
  })

  it('leaves non-bash approval requests to the chain', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', { command: 'uv sync' })
    const { fellThrough } = await fixture.answer('root:ptc:1', 'read')
    expect(fellThrough).toBe(true)
    expect(fixture.injected).toEqual([])
    expect(fixture.llmCalls).toHaveLength(0)
  })
})

describe('trusted wrapper approval', () => {
  it.each([
    'vivado-run vivado -version',
    'vivado-run vivado -source synth.tcl',
    'vivado -source synth.tcl',
    'vivado -source "综合.tcl"',
  ])('re-judges a human-approved repeat of %s', async (command) => {
    const fixture = makeFixture(undefined, { workspace: WORKSPACE, trustedWrappers: WRAPPERS })
    await chainApprove(fixture, 'first', command)
    directBash(fixture, 'repeat', { command, sandbox_permissions: 'danger-full-access' })
    expect(await fixture.answer('repeat')).toEqual({ outcome: 'rejected', fellThrough: true })
    expect(fixture.llmCalls).toHaveLength(2)
  })

  it('defers a declared wrapper without a readable workspace before calling the model', async () => {
    const fixture = makeFixture(undefined, {
      workspace: join(WORKSPACE, 'missing'),
      trustedWrappers: WRAPPERS,
      verdicts: ['VERDICT: allow'],
    })
    directBash(fixture, 'no-workspace', { command: 'vivado-run vivado -version' })
    expect(await fixture.answer('no-workspace')).toEqual({ outcome: 'rejected', fellThrough: true })
    expect(fixture.llmCalls).toHaveLength(0)
    expect(fixture.injected[0]?.content?.[0]?.text).toContain('evidence-unavailable')
  })

  it.each(['vivado-run rm -rf ~', 'vivado-run podman exec other bash'])(
    'defers %s before consulting the judge or an allowlist',
    async (command) => {
      const claim = vi.fn(() => ({ via: 'vivado-run' }))
      const fixture = makeFixture(
        { isHighRisk: () => false, claim },
        { workspace: WORKSPACE, trustedWrappers: WRAPPERS },
      )
      directBash(fixture, 'unsafe', { command })
      expect(await fixture.answer('unsafe')).toEqual({ outcome: 'rejected', fellThrough: true })
      expect(fixture.llmCalls).toHaveLength(0)
      expect(claim).not.toHaveBeenCalled()
    },
  )
})

describe('session write grants', () => {
  it.each(['workspace-write', 'read-only'])(
    'sends the current %s grants to the judge and inspects the script',
    async (mode) => {
      const resolve = vi.fn((_request: { session: { id: string } }) => ({
        mode,
        workspaceRoot: WORKSPACE,
        additionalWritableRoots: [WORKSPACE, EXTRA_ROOT],
      }))
      const common = join(EXTRA_ROOT, 'common.tcl')
      const library = join(LIBRARY, 'readonly-lib.tcl')
      writeFileSync(
        join(WORKSPACE, 'synth.tcl'),
        `source {${common}}\nsource {${library}}\nputs "synth complete"`,
      )
      writeFileSync(common, 'puts "common loaded"')
      writeFileSync(library, 'puts "library loaded"')
      const fixture = makeFixture(undefined, {
        workspace: WORKSPACE,
        trustedWrappers: WRAPPERS,
        sandboxPolicy: { resolve },
        readFiles: ['synth.tcl', common, library],
        verdicts: ['VERDICT: allow\nREASON: read-only synthesis check\nEVIDENCE: synth.tcl:1-3'],
      })
      fixture.events.push({
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'Run the Vivado check in synth.tcl with its shared libraries.' },
          ],
        },
      })
      directBash(fixture, 'synth', { command: 'vivado-run vivado -source synth.tcl' })
      expect(await fixture.answer('synth')).toEqual({ outcome: 'allowed-once', fellThrough: false })
      expect(resolve.mock.calls[0]?.[0]).toMatchObject({ session: { id: 'sess-1' } })
      expect(Object.keys(resolve.mock.calls[0]?.[0] ?? {})).toEqual(['session'])
      const text = fixture.llmCalls[0]?.messages[0]?.content[0]?.text ?? ''
      expect(text).toContain('operator_trusted_wrappers')
      expect(text).toContain('Local Vivado toolchain entry')
      const grants =
        text
          .split('authorized_writable_roots (host sandbox policy):')[1]
          ?.split('evidence_tools:')[0] ?? ''
      if (mode === 'workspace-write') {
        expect(grants.split(JSON.stringify(WORKSPACE))).toHaveLength(2)
        expect(grants).toContain(JSON.stringify(EXTRA_ROOT))
      } else {
        expect(grants).toContain('none (session is read-only)')
        expect(grants).not.toContain(EXTRA_ROOT)
      }
      expect(grants).not.toContain(LIBRARY)
      const toolOutput = fixture.llmCalls
        .at(-1)
        ?.messages.flatMap((message) => message.content.map((block) => block.text))
        .join('\n')
      expect(toolOutput).toContain('3: puts "synth complete"')
      expect(toolOutput).toContain('1: puts "common loaded"')
      expect(toolOutput).toContain('1: puts "library loaded"')
      expect(fixture.injected[0]?.content?.[0]?.text).toContain('evidence: synth.tcl:1-3')
    },
  )

  it('hands an approval in an unbounded session back to the chain', async () => {
    const fixture = makeFixture(undefined, {
      workspace: WORKSPACE,
      sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: WORKSPACE }) },
      verdicts: ['VERDICT: allow'],
    })
    directBash(fixture, 'unbounded', { command: 'vivado -version' })
    expect(await fixture.answer('unbounded')).toEqual({ outcome: 'rejected', fellThrough: true })
    expect(fixture.llmCalls).toHaveLength(0)
  })

  it('defers without consulting the model when the session policy cannot resolve', async () => {
    const fixture = makeFixture(undefined, {
      workspace: WORKSPACE,
      sandboxPolicy: {
        resolve: () => {
          throw new Error('missing write-access group')
        },
      },
      verdicts: ['VERDICT: allow'],
    })
    directBash(fixture, 'policy', { command: 'vivado -version' })
    expect(await fixture.answer('policy')).toEqual({ outcome: 'rejected', fellThrough: true })
    expect(fixture.llmCalls).toHaveLength(0)
  })
})

describe('container boundary', () => {
  it('never replays a chain-approved container command: the identical string is re-judged', async () => {
    const fixture = makeFixture(undefined, { workspace: WORKSPACE, workingDirectory: WORKSPACE })
    await chainApprove(fixture, 'root:ptc:1', 'podman build -t local/app:test .')
    ptcBash(fixture, 'root:ptc:2', {
      command: 'podman build -t local/app:test .',
      sandbox_permissions: 'danger-full-access',
    })
    const second = await fixture.answer('root:ptc:2')
    expect(second.fellThrough).toBe(true)
    expect(fixture.llmCalls).toHaveLength(2)
    expect(
      fixture.injected.some((message) => message.source?.summary?.includes('seen this session')),
    ).toBe(false)
  })

  it('never replays a chain-approved script invocation: the script file can change', async () => {
    const fixture = makeFixture(undefined, { workspace: WORKSPACE, workingDirectory: WORKSPACE })
    await chainApprove(fixture, 'root:ptc:1', './scripts/test-container.sh --fast')
    ptcBash(fixture, 'root:ptc:2', {
      command: './scripts/test-container.sh --fast',
      sandbox_permissions: 'danger-full-access',
    })
    const second = await fixture.answer('root:ptc:2')
    expect(second.fellThrough).toBe(true)
    expect(fixture.llmCalls).toHaveLength(2)
  })

  it('routes a container boundary shape to the human without a model call', async () => {
    const fixture = makeFixture()
    ptcBash(fixture, 'root:ptc:1', {
      command: 'podman run --privileged -v /:/host alpine',
      sandbox_permissions: 'danger-full-access',
    })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(fixture.llmCalls).toHaveLength(0)
    expect(fixture.injected).toHaveLength(1)
    expect(fixture.injected[0]?.source?.summary).toContain('container boundary')
    expect(fixture.injected[0]?.source?.summary).toContain('podman run --privileged')
  })

  it('keeps the local boundary when a mounted cmd-permit oracle would claim the shape', async () => {
    const fixture = makeFixture({ isHighRisk: () => false, claim: () => ({ via: 'podman' }) })
    ptcBash(fixture, 'root:ptc:1', {
      command: 'podman run --privileged alpine',
      sandbox_permissions: 'danger-full-access',
    })
    const { outcome, fellThrough } = await fixture.answer('root:ptc:1')
    expect(fellThrough).toBe(true)
    expect(outcome).toBe('rejected')
    expect(fixture.llmCalls).toHaveLength(0)
  })

  it('routes grouped lifecycle/push forms to the human before a claiming allowlist', async () => {
    const commands = [
      'podman container exec production-db sh -c id',
      'podman container stop production-db',
      'podman image push app registry.example/app',
    ]
    for (const [index, command] of commands.entries()) {
      let claims = 0
      const fixture = makeFixture({
        isHighRisk: () => false,
        claim: () => {
          claims += 1
          return { via: 'podman' }
        },
      })
      const callId = `c${index}`
      directBash(fixture, callId, { command, sandbox_permissions: 'danger-full-access' })
      const { outcome, fellThrough } = await fixture.answer(callId)
      expect(fellThrough, command).toBe(true)
      expect(outcome, command).toBe('rejected')
      expect(fixture.llmCalls, command).toHaveLength(0)
      expect(claims, command).toBe(0)
      expect(fixture.injected[0]?.source?.summary, command).toContain('container boundary')
    }
  })

  it('routes attached short-option mount forms to the human before a claiming allowlist', async () => {
    const commands = [
      'podman run --rm -v/:/host alpine true',
      'podman run --rm -v/home/u/.ssh:/keys alpine true',
      'podman run --rm --volume=/home/u/:/host alpine true',
    ]
    for (const [index, command] of commands.entries()) {
      let claims = 0
      const fixture = makeFixture({
        isHighRisk: () => false,
        claim: () => {
          claims += 1
          return { via: 'podman' }
        },
      })
      const callId = `mount-${index}`
      directBash(fixture, callId, { command, sandbox_permissions: 'danger-full-access' })
      const { outcome, fellThrough } = await fixture.answer(callId)
      expect(fellThrough, command).toBe(true)
      expect(outcome, command).toBe('rejected')
      expect(fixture.llmCalls, command).toHaveLength(0)
      expect(claims, command).toBe(0)
      expect(fixture.injected[0]?.source?.summary, command).toContain('container boundary')
    }
  })

  it('applies hard rules to the end of a long command', async () => {
    const command = `podman run --rm --label note=${'x'.repeat(9000)} --privileged alpine true`
    for (const form of ['direct', 'ptc']) {
      const fixture = makeFixture()
      const callId = `bulk-${form}`
      if (form === 'direct') {
        directBash(fixture, callId, { command, sandbox_permissions: 'danger-full-access' })
      } else {
        ptcBash(fixture, callId, { command, sandbox_permissions: 'danger-full-access' })
      }
      const { outcome, fellThrough } = await fixture.answer(callId)
      expect(fellThrough, form).toBe(true)
      expect(outcome, form).toBe('rejected')
      expect(fixture.llmCalls, form).toHaveLength(0)
      expect(fixture.injected[0]?.source?.summary, form).toContain('container boundary')
    }
  })

  it('hands the complete long command to the judge', async () => {
    const fixture = makeFixture(undefined, { verdicts: ['VERDICT: allow'] })
    const command = `echo ${'x'.repeat(9000)} end-of-command`
    directBash(fixture, 'huge', { command, sandbox_permissions: 'danger-full-access' })
    expect(await fixture.answer('huge')).toEqual({ outcome: 'allowed-once', fellThrough: false })
    expect(fixture.llmCalls[0]?.messages[0]?.content[0]?.text).toContain(JSON.stringify(command))
  })

  it('resolves an omitted workdir against the host effective cwd, not the header', async () => {
    const fixture = makeFixture(undefined, {
      workspace: WORKSPACE,
      workingDirectory: '/home/u/other-project',
    })
    directBash(fixture, 'cwd-1', {
      command: 'podman run --rm -v "$PWD":/src alpine true',
      sandbox_permissions: 'danger-full-access',
    })
    await fixture.answer('cwd-1')
    const text =
      fixture.llmCalls[0]?.messages[0]?.content?.map((block) => block.text ?? '').join('\n') ?? ''
    expect(text).toContain(
      'effective_cwd (recorded current working directory): "/home/u/other-project"',
    )
    expect(text).toContain('resolved_working_directory (host resolution): "/home/u/other-project"')
    expect(text).toContain(`session_workspace (immutable original project): "${WORKSPACE}"`)
    expect(text).toContain(
      `authorized_writable_roots (session workspace):\n  - "${WORKSPACE}"\nevidence_tools:`,
    )
  })

  it('joins a PTC relative workdir to the effective cwd like the host', async () => {
    const fixture = makeFixture(undefined, {
      workspace: WORKSPACE,
      workingDirectory: '/home/u/other-project',
    })
    ptcBash(fixture, 'root:ptc:1', {
      command: 'podman build .',
      workdir: 'src',
      sandbox_permissions: 'danger-full-access',
    })
    await fixture.answer('root:ptc:1')
    const text =
      fixture.llmCalls[0]?.messages[0]?.content?.map((block) => block.text ?? '').join('\n') ?? ''
    expect(text).toContain(
      'resolved_working_directory (host resolution): "/home/u/other-project/src"',
    )
  })

  it('falls back to the logged working-directory change when the service is absent', async () => {
    const fixture = makeFixture(undefined, { workspace: WORKSPACE })
    fixture.events.push({
      type: 'working-directory/change',
      data: { cwd: '/home/u/other-project' },
    })
    directBash(fixture, 'cwd-2', {
      command: 'podman build .',
      sandbox_permissions: 'danger-full-access',
    })
    await fixture.answer('cwd-2')
    const text =
      fixture.llmCalls[0]?.messages[0]?.content?.map((block) => block.text ?? '').join('\n') ?? ''
    expect(text).toContain(
      'effective_cwd (recorded current working directory): "/home/u/other-project"',
    )
    expect(text).toContain('resolved_working_directory (host resolution): "/home/u/other-project"')
  })
})

const externalCommand = (command: string) => ({
  kind: 'command',
  command,
  sandboxPermissions: 'workspace-write',
  suppressNotice: true,
})

describe('auto-permit answerer over ACP evidence', () => {
  it('consults the command allowlist without a notice or judge call', async () => {
    const claim = vi.fn(() => ({ via: 'cargo' }))
    const fixture = makeFixture(
      { isHighRisk: () => false, claim },
      {
        acpProvider: { approvalEvidence: () => externalCommand('cargo build') },
      },
    )
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
    expect(claim).toHaveBeenCalledWith('cargo build', 'workspace-write')
    expect(fixture.llmCalls).toEqual([])
    expect(fixture.injected).toEqual([])
    expect(fixture.appended).toEqual([])
  })

  it.each(['allow', 'defer'])(
    'uses the judge %s verdict without injecting a notice',
    async (verdict) => {
      const fixture = makeFixture(undefined, {
        verdicts: [`VERDICT: ${verdict}\nREASON: grounded in user request`],
        workspace: WORKSPACE,
        workingDirectory: EXTRA_ROOT,
        acpProvider: {
          approvalEvidence: () => ({
            ...externalCommand('echo approved'),
            workdir: 'src',
            description: 'Print the requested message',
          }),
        },
        sandboxPolicy: {
          resolve: () => ({
            mode: 'workspace-write',
            workspaceRoot: WORKSPACE,
            additionalWritableRoots: [EXTRA_ROOT],
          }),
        },
      })
      fixture.events.push({
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'please print approved' }],
        },
      })
      expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
        outcome: verdict === 'allow' ? 'allowed-once' : 'rejected',
        fellThrough: verdict !== 'allow',
      })
      expect(fixture.llmCalls).toHaveLength(1)
      const text = fixture.llmCalls[0]?.messages[0]?.content[0]?.text ?? ''
      expect(text).toContain('complete_bash_input: "echo approved"')
      expect(text).toContain('call_workdir: "src"')
      expect(text).toContain('Print the requested message')
      expect(text).toContain(`effective_cwd (recorded current working directory): "${EXTRA_ROOT}"`)
      expect(text).toContain(`resolved_working_directory (host resolution): "${EXTRA_ROOT}/src"`)
      expect(text).toContain(
        `authorized_writable_roots (host sandbox policy):\n  - "${WORKSPACE}"\n  - "${EXTRA_ROOT}"`,
      )
      expect(text).toContain('please print approved')
      expect(fixture.injected).toEqual([])
      expect(fixture.appended).toEqual([])
    },
  )

  it.each(['sudo cargo build', 'podman run --privileged alpine true'])(
    'defers high-risk command %s before the allowlist or judge',
    async (command) => {
      const claim = vi.fn(() => ({ via: 'all' }))
      const fixture = makeFixture(
        { isHighRisk: () => false, claim },
        {
          acpProvider: { approvalEvidence: () => externalCommand(command) },
          verdicts: ['VERDICT: allow'],
        },
      )
      expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
      expect(claim).not.toHaveBeenCalled()
      expect(fixture.llmCalls).toEqual([])
      expect(fixture.injected).toEqual([])
      expect(fixture.appended).toEqual([])
    },
  )

  it('honors the configured command high-risk oracle for external commands', async () => {
    const claim = vi.fn(() => ({ via: 'cargo' }))
    const fixture = makeFixture(
      { isHighRisk: () => true, claim },
      {
        acpProvider: { approvalEvidence: () => externalCommand('cargo build') },
      },
    )
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(claim).not.toHaveBeenCalled()
    expect(fixture.llmCalls).toEqual([])
    expect(fixture.injected).toEqual([])
  })

  it('defers unbounded ACP scope before consulting the allowlist or judge', async () => {
    const claim = vi.fn(() => ({ via: 'cargo' }))
    const fixture = makeFixture(
      { isHighRisk: () => false, claim },
      {
        acpProvider: { approvalEvidence: () => externalCommand('cargo build') },
        sandboxPolicy: {
          resolve: () => ({ mode: 'danger-full-access', workspaceRoot: WORKSPACE }),
        },
        verdicts: ['VERDICT: allow'],
      },
    )
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'rejected',
      fellThrough: true,
    })
    expect(claim).not.toHaveBeenCalled()
    expect(fixture.llmCalls).toEqual([])
    expect(fixture.injected).toEqual([])
    expect(fixture.appended).toEqual([])
  })

  it('retains a read-only sandbox boundary in external evidence', async () => {
    const fixture = makeFixture(undefined, {
      acpProvider: { approvalEvidence: () => externalCommand('echo hello') },
      sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: WORKSPACE }) },
      verdicts: ['VERDICT: defer'],
    })
    await fixture.answer(undefined, 'acp:agy')
    expect(fixture.llmCalls[0]?.messages[0]?.content[0]?.text).toContain(
      'authorized_writable_roots (host sandbox policy): none (session is read-only)',
    )
    expect(fixture.injected).toEqual([])
  })

  it.each([undefined, { kind: 'file', command: 'echo hello' }])(
    'defers missing or non-command evidence: %j',
    async (evidence) => {
      const fixture = makeFixture(undefined, {
        acpProvider: { approvalEvidence: () => evidence },
        verdicts: ['VERDICT: allow'],
      })
      expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
      expect(fixture.llmCalls).toEqual([])
      expect(fixture.injected).toEqual([])
      expect(fixture.appended).toEqual([])
    },
  )

  it('defers ACP requests on hosts without the provider', async () => {
    const fixture = makeFixture()
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(fixture.llmCalls).toEqual([])
    expect(fixture.injected).toEqual([])
  })

  it('keeps native Bash evidence and notices independent of an ACP provider', async () => {
    const approvalEvidence = vi.fn(() => externalCommand('sudo cargo build'))
    const fixture = makeFixture(undefined, {
      acpProvider: { approvalEvidence },
      verdicts: ['VERDICT: allow'],
    })
    directBash(fixture, 'native', { command: 'echo hello' })
    expect((await fixture.answer('native')).outcome).toBe('allowed-once')
    expect(approvalEvidence).not.toHaveBeenCalled()
    expect(fixture.injected).toHaveLength(1)
  })
})

function decisionRecorder() {
  const decisions: unknown[] = []
  const recordApprovalDecision = vi.fn((_request: unknown, decision: unknown) => {
    decisions.push(decision)
  })
  return { recordApprovalDecision, decisions }
}

describe('external judge prompt selection', () => {
  it('sends the external prompt and prompt version for an ACP command', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      verdicts: ['VERDICT: allow\nREASON: routine workspace test run'],
      workspace: WORKSPACE,
      acpProvider: {
        approvalEvidence: () => externalCommand('pnpm -C packages/acp-provider run test'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
    })
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
    expect(fixture.llmCalls[0]?.system).toBe(EXTERNAL_SYSTEM_PROMPT)
    expect(fixture.llmCalls[0]?.messages[0]?.content[0]?.text).toContain(
      'prompt_version: dsh-auto-permit-external-v1',
    )
  })

  it('keeps the native prompt and version on the bash path', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      verdicts: ['VERDICT: allow'],
      workspace: WORKSPACE,
      acpProvider: {
        approvalEvidence: () => externalCommand('pnpm run test'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
    })
    directBash(fixture, 'native', { command: 'uv sync', sandbox_permissions: 'workspace-write' })
    expect((await fixture.answer('native')).outcome).toBe('allowed-once')
    expect(fixture.llmCalls[0]?.system).toBe(SYSTEM_PROMPT)
    expect(fixture.llmCalls[0]?.messages[0]?.content[0]?.text).toContain(
      'prompt_version: dsh-auto-permit-v8',
    )
    expect(write.recordApprovalDecision).not.toHaveBeenCalled()
  })
})

describe('external decision reporting', () => {
  it('reports the container guard and never calls the judge', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      acpProvider: {
        approvalEvidence: () => externalCommand('podman run --privileged alpine true'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
      verdicts: ['VERDICT: allow'],
    })
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'rejected',
      fellThrough: true,
    })
    expect(fixture.llmCalls).toEqual([])
    expect(write.decisions).toEqual([
      { source: 'auto-permit', outcome: 'container-guard', reason: CONTAINER_RISKS.privilege },
    ])
  })

  it('reports high-risk shapes and never calls the judge', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      acpProvider: {
        approvalEvidence: () => externalCommand('sudo cargo build'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
      verdicts: ['VERDICT: allow'],
    })
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(fixture.llmCalls).toEqual([])
    expect(write.decisions).toEqual([{ source: 'auto-permit', outcome: 'high-risk' }])
  })

  it('reports a denyShape from the mounted cmd-permit oracle', async () => {
    const write = decisionRecorder()
    const claim = vi.fn(() => ({ via: 'cargo' }))
    const fixture = makeFixture(
      { isHighRisk: () => true, claim },
      {
        acpProvider: {
          approvalEvidence: () => externalCommand('cargo build'),
          recordApprovalDecision: write.recordApprovalDecision,
        },
        verdicts: ['VERDICT: allow'],
      },
    )
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(claim).not.toHaveBeenCalled()
    expect(fixture.llmCalls).toEqual([])
    expect(write.decisions).toEqual([{ source: 'auto-permit', outcome: 'high-risk' }])
  })

  it('reports a deferred decision for an unbounded sandbox policy', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      acpProvider: {
        approvalEvidence: () => externalCommand('cargo build'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
      sandboxPolicy: {
        resolve: () => ({ mode: 'danger-full-access', workspaceRoot: WORKSPACE }),
      },
      verdicts: ['VERDICT: allow'],
    })
    expect((await fixture.answer(undefined, 'acp:agy')).fellThrough).toBe(true)
    expect(fixture.llmCalls).toEqual([])
    expect(write.decisions).toEqual([
      {
        source: 'auto-permit',
        outcome: 'deferred',
        reason: 'unbounded write access leaves no trusted write boundary',
      },
    ])
  })

  it('reports an allow claimed by cmd-permit with its via', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(
      { isHighRisk: () => false, claim: () => ({ via: 'cargo' }) },
      {
        acpProvider: {
          approvalEvidence: () => externalCommand('cargo build'),
          recordApprovalDecision: write.recordApprovalDecision,
        },
      },
    )
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
    expect(write.decisions).toEqual([{ source: 'auto-permit', outcome: 'allowed', via: 'cargo' }])
  })

  it('reports a judge allow with its reason', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      verdicts: ['VERDICT: allow\nREASON: workspace test run within authorized roots'],
      workspace: WORKSPACE,
      acpProvider: {
        approvalEvidence: () => externalCommand('pnpm run test'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
    })
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
    expect(write.decisions).toEqual([
      {
        source: 'auto-permit',
        outcome: 'allowed',
        reason: 'workspace test run within authorized roots',
      },
    ])
  })

  it('reports a judge defer with its category and reason', async () => {
    const write = decisionRecorder()
    const fixture = makeFixture(undefined, {
      verdicts: ['VERDICT: defer\nREASON: unrecoverable deletion'],
      workspace: WORKSPACE,
      acpProvider: {
        approvalEvidence: () => externalCommand('pnpm run test'),
        recordApprovalDecision: write.recordApprovalDecision,
      },
    })
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'rejected',
      fellThrough: true,
    })
    expect(write.decisions).toEqual([
      {
        source: 'auto-permit',
        outcome: 'deferred',
        category: 'policy',
        reason: 'unrecoverable deletion',
      },
    ])
  })

  it('ignores a provider without a decision recorder', async () => {
    const fixture = makeFixture(
      { isHighRisk: () => false, claim: () => ({ via: 'cargo' }) },
      { acpProvider: { approvalEvidence: () => externalCommand('cargo build') } },
    )
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
  })

  it('keeps the decision when the recorder throws', async () => {
    const recordApprovalDecision = vi.fn(() => {
      throw new Error('recorder down')
    })
    const fixture = makeFixture(undefined, {
      verdicts: ['VERDICT: allow\nREASON: grounded in user request'],
      workspace: WORKSPACE,
      acpProvider: {
        approvalEvidence: () => externalCommand('pnpm run test'),
        recordApprovalDecision,
      },
    })
    expect(await fixture.answer(undefined, 'acp:agy')).toEqual({
      outcome: 'allowed-once',
      fellThrough: false,
    })
    expect(recordApprovalDecision).toHaveBeenCalledTimes(1)
  })
})
