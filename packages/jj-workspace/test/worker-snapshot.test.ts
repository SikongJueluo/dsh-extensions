/** @module dsh-jj-workspace/worker-snapshot.test */
import { execFile, spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ToolDefinition,
  ToolExecutionInput,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { describe, expect, it, vi } from 'vitest'
import { Config, default as JjWorktreeService } from '../src/index.js'
import {
  createPostExecute,
  findJjWorkspaceRoot,
  WorkerSnapshotter,
  type SnapshotHost,
} from '../src/worker-snapshot.js'

interface Fixture {
  root: string
  repo: string
  workspace: string
  otherWorkspace: string
  env: NodeJS.ProcessEnv
}

/** The `tools/post-execute` decision narrowed to what this suite inspects. */
interface DecisionLike {
  readonly kind: string
  readonly content?: readonly { readonly type: string; readonly text?: string }[]
}

/** A Context reduced to the dispatch this suite drives. */
interface Dispatcher {
  waterfall(event: string, ...rest: unknown[]): Promise<DecisionLike>
  serial(event: string, payload: unknown): Promise<unknown>
  emit(event: string, payload: unknown): void
}

/** One fake host's observations. */
interface HostCalls {
  readonly snapshots: string[]
  readonly resolutions: string[]
  readonly warns: unknown[]
}

/** Run jj in one directory with the fixture's isolated config. */
function run(env: NodeJS.ProcessEnv, cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'jj',
      ['--no-pager', '--color=never', ...args],
      { cwd, env, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(stderr.trim() || error.message))
          return
        }
        resolve(stdout)
      },
    )
  })
}

/** Create one jj repository plus the worker workspace both suites drive. */
async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'jj-snapshot-test-'))
  const home = join(root, 'home')
  const xdg = join(root, 'xdg')
  await mkdir(home)
  await mkdir(xdg)
  const config = join(root, 'jj-config.toml')
  await writeFile(
    config,
    'ui.color = "never"\nuser.name = "Test"\nuser.email = "test@example.com"\n',
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    JJ_CONFIG: config,
    JJ_USER: 'Test',
    JJ_EMAIL: 'test@example.com',
    NO_COLOR: '1',
  }
  const repo = join(root, 'repo')
  await mkdir(repo)
  await run(env, repo, ['git', 'init', '--no-colocate'])
  await writeFile(join(repo, 'lead.txt'), 'base\n')
  await run(env, repo, ['describe', '-m', 'base'])
  await run(env, repo, ['new'])
  const workspace = join(repo, '.agents', 'workspaces', 'w1')
  const otherWorkspace = join(repo, '.agents', 'workspaces', 'w2')
  await mkdir(join(repo, '.agents', 'workspaces'), { recursive: true })
  await run(env, repo, ['workspace', 'add', '--name', 'w1', '-r', '@', '--', workspace])
  await run(env, repo, ['workspace', 'add', '--name', 'w2', '-r', '@', '--', otherWorkspace])
  return { root, repo, workspace, otherWorkspace, env }
}

/** The `--summary` diff of one revision, read without snapshotting anything. */
async function summary(fixture: Fixture, revision: string): Promise<string[]> {
  const text = await run(fixture.env, fixture.repo, [
    '--ignore-working-copy',
    'diff',
    '-r',
    revision,
    '--summary',
  ])
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .toSorted()
}

/** Read the change id of one revision without touching the working copy. */
async function changeId(fixture: Fixture, revision: string): Promise<string> {
  return (
    await run(fixture.env, fixture.repo, [
      '--ignore-working-copy',
      'log',
      '-r',
      revision,
      '--no-graph',
      '-T',
      'change_id ++ "\\n"',
    ])
  ).trim()
}

/** One agent stub: only the session header the snapshotter classifies and keys on. */
function agentOf(id: string, cwd: string, origin?: 'subagent'): Agent {
  const sessionId = SessionId(id)
  return {
    id: sessionId,
    session: {
      id: sessionId,
      header: { id: sessionId, cwd, ...(origin === undefined ? {} : { origin }) },
    },
  } as unknown as Agent
}

/** Classify one path through the real filesystem for the workspace-root walk. */
async function probeType(path: string): Promise<{ type: string } | undefined> {
  try {
    return { type: (await lstat(path)).isDirectory() ? 'directory' : 'file' }
  } catch {
    return undefined
  }
}

/** A promise with its resolver, so a test can pause a host seam until it says so. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  const settlers: (() => void)[] = []
  const promise = new Promise<void>((settle) => {
    settlers.push(settle)
  })
  return {
    promise,
    resolve: () => {
      settlers.shift()?.()
    },
  }
}

/** Captured-bytes reader for one fake child stream. */
function readStream(chunks: Buffer[]) {
  return () => ({ text: Buffer.concat(chunks).toString('utf8'), lossy: false })
}

/** Build a host that really runs `jj util snapshot` in the located workspace root. */
function trueHost(fixture: Fixture): [SnapshotHost, HostCalls] {
  const calls: HostCalls = { snapshots: [], resolutions: [], warns: [] }
  const host: SnapshotHost = {
    logicalCwd: (agent) => agent.session.header.cwd ?? fixture.repo,
    workspaceRoot: async (cwd, signal) => {
      calls.resolutions.push(cwd)
      return findJjWorkspaceRoot(probeType, cwd, signal)
    },
    snapshot: async (_session, root) => {
      calls.snapshots.push(root)
      await run(fixture.env, root, ['util', 'snapshot'])
    },
    warn: (error) => {
      calls.warns.push(error)
    },
  }
  return [host, calls]
}

/** Wrap the real host with one replacement snapshot seam, keeping its other seams intact. */
function withSnapshot(realHost: SnapshotHost, snapshot: SnapshotHost['snapshot']): SnapshotHost {
  return {
    logicalCwd: (agent) => realHost.logicalCwd(agent),
    workspaceRoot: (cwd, signal) => realHost.workspaceRoot(cwd, signal),
    snapshot,
    warn: (error) => {
      realHost.warn(error)
    },
  }
}

/** The snapshotter's private record map, read by tests that assert ownership release. */
function recordsOf(snapshotter: WorkerSnapshotter): Map<string, unknown> {
  return (snapshotter as unknown as { records: Map<string, unknown> }).records
}

/** The snapshotter the service owns, read by wiring tests that assert ownership release. */
function snapshotsOf(service: JjWorktreeService): WorkerSnapshotter {
  return (service as unknown as { snapshots: WorkerSnapshotter }).snapshots
}

/** Mount one post-execute listener on a real Cordis context. */
function withListener(snapshotter: WorkerSnapshotter): Dispatcher {
  const ctx = new Context()
  ctx.on('tools/post-execute', createPostExecute(snapshotter))
  return ctx
}

/** Dispatch the waterfall the way the host executor does, running `body` as the tool body would. */
async function postExec(
  ctx: Dispatcher,
  name: string,
  agent: Agent,
  body: () => Promise<void> = async () => {},
  isError = false,
  signal: AbortSignal = new AbortController().signal,
): Promise<DecisionLike> {
  const exec = { name, agent, arguments: {}, signal }
  const result = { isError, content: [{ type: 'text', text: 'native' }], value: {} }
  return ctx.waterfall('tools/post-execute', exec, result, async () => {
    await body()
    return { kind: 'accept' }
  })
}

const EDIT_CONTENT = [{ type: 'text' as const, text: 'edited 1 file' }]

/** The fake write tool the real pipeline executes for the materialization cases. */
function editDefinition(): ToolDefinition {
  return {
    name: 'edit',
    description: 'fake edit tool',
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    output: {
      schema: { type: 'object' },
      render: () => EDIT_CONTENT.map((block) => ({ ...block })),
    },
    execute: async () => ({}),
  }
}

/** A Context carrying only the `tools` surface the shared pipeline reads. */
function pipelineContext(snapshotter?: WorkerSnapshotter): Context {
  const ctx = new Context()
  ctx.provide('tools', { executable: () => undefined, checkGuards: () => undefined } as never)
  if (snapshotter !== undefined) ctx.on('tools/post-execute', createPostExecute(snapshotter))
  return ctx
}

/** Run one `edit` call through the host's real pipeline, which materializes the post-execute decision. */
async function runEditPipeline(ctx: Context, agent: Agent): Promise<ToolExecutionResult> {
  const definition = editDefinition()
  const pipeline = new ToolExecutionPipeline(ctx, {
    get: (name) => (name === definition.name ? definition : undefined),
  })
  const input = {
    callId: 'call-1',
    name: 'edit',
    arguments: {},
    agent,
    signal: new AbortController().signal,
  } as unknown as ToolExecutionInput
  const prepared = await pipeline.prepare(input)
  const outcome = 'result' in prepared ? prepared : await pipeline.dispatch(prepared.exec)
  return pipeline.complete(prepared.exec, outcome)
}

describe('worker 自动快照（A4–A8）', () => {
  it('A4：worker 的 edit 结果返回前已快照，lead 立刻能 jj diff 到该文件', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [host, calls] = trueHost(fixture)
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      expect(await summary(fixture, 'w1@')).toStrictEqual([])

      const decision = await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'worker-a.txt'), 'a\n')
      })

      expect(decision).toStrictEqual({ kind: 'accept' })
      expect(calls.snapshots).toStrictEqual([fixture.workspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A worker-a.txt'])
      expect(await readFile(join(fixture.workspace, 'worker-a.txt'), 'utf8')).toBe('a\n')
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('A5：同 turn 第二次 edit 只置 dirty 不再跑快照，wait_agent 才补一次快照', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [host, calls] = trueHost(fixture)
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'worker-a.txt'), 'a\n')
      })
      await postExec(ctx, 'write', worker, async () => {
        await writeFile(join(fixture.workspace, 'worker-b.txt'), 'b\n')
      })
      expect(calls.snapshots).toHaveLength(1)
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A worker-a.txt'])

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.snapshots).toHaveLength(2)
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A worker-a.txt', 'A worker-b.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('A6：lead 的 wait_agent 返回前兜底快照 dirty worker，lead 自己的工作区不动', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const lead = agentOf('sess-lead', fixture.repo)
      const [host, calls] = trueHost(fixture)
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))
      const leadChange = await changeId(fixture, '@')

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'first.txt'), '1\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'last.txt'), '2\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt'])

      const decision = await postExec(ctx, 'wait_agent', lead)

      expect(decision).toStrictEqual({ kind: 'accept' })
      expect(calls.snapshots).toStrictEqual([fixture.workspace, fixture.workspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt', 'A last.txt'])
      expect(await changeId(fixture, '@')).toBe(leadChange)
      expect(await summary(fixture, '@')).toStrictEqual([])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('A7：非 jj 目录的 edit 原样返回，不跑快照也不冒错；同目录记 negative 不再尝试', async () => {
    const fixture = await makeFixture()
    try {
      const plain = join(fixture.root, 'plain')
      await mkdir(plain)
      const worker = agentOf('sess-worker', plain, 'subagent')
      const [host, calls] = trueHost(fixture)
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      const first = await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(plain, 'note.txt'), 'x\n')
      })
      expect(first).toStrictEqual({ kind: 'accept' })
      expect(calls.snapshots).toStrictEqual([])
      expect(calls.warns).toStrictEqual([])
      expect(calls.resolutions).toStrictEqual([plain])

      await postExec(ctx, 'wait_agent', worker)
      snapshotter.resetTurn(worker.id)
      await postExec(ctx, 'edit', worker)
      expect(calls.resolutions).toStrictEqual([plain])
      expect(calls.snapshots).toStrictEqual([])
      expect(calls.warns).toStrictEqual([])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('A8：快照命令失败只 warn，工具结果原样返回；flush 与下一 turn 都会重试（不永久缓存）', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const calls: HostCalls = { snapshots: [], resolutions: [], warns: [] }
      const failures = { left: 2 }
      const host: SnapshotHost = {
        logicalCwd: () => fixture.workspace,
        workspaceRoot: async (cwd, signal) => {
          calls.resolutions.push(cwd)
          return findJjWorkspaceRoot(probeType, cwd, signal)
        },
        snapshot: async () => {
          calls.snapshots.push('attempt')
          if (failures.left > 0) {
            failures.left -= 1
            throw new Error('jj: working copy is locked')
          }
        },
        warn: (error) => {
          calls.warns.push(error)
        },
      }
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      expect(await postExec(ctx, 'edit', worker)).toStrictEqual({ kind: 'accept' })
      expect(calls.snapshots).toHaveLength(1)
      expect(calls.warns).toHaveLength(1)
      expect(String(calls.warns[0])).toContain('working copy is locked')

      await postExec(ctx, 'edit', worker)
      expect(calls.snapshots).toHaveLength(1)

      expect(await postExec(ctx, 'wait_agent', worker)).toStrictEqual({ kind: 'accept' })
      expect(calls.snapshots).toHaveLength(2)
      expect(calls.warns).toHaveLength(2)

      snapshotter.resetTurn(worker.id)
      await postExec(ctx, 'edit', worker)
      expect(calls.snapshots).toHaveLength(3)
      expect(calls.warns).toHaveLength(2)
      expect(calls.resolutions).toStrictEqual([fixture.workspace])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('跨 workspace：同 turn 内 A 写两次再切到 B，flush 时两个 workspace 都补上快照', async () => {
    const fixture = await makeFixture()
    try {
      const atA = agentOf('sess-worker', fixture.workspace, 'subagent')
      const nested = join(fixture.workspace, 'src')
      await mkdir(nested)
      const atNested = agentOf('sess-worker', nested, 'subagent')
      const atB = agentOf('sess-worker', fixture.otherWorkspace, 'subagent')
      const lead = agentOf('sess-lead', fixture.repo)
      const [host, calls] = trueHost(fixture)
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      await postExec(ctx, 'edit', atA, async () => {
        await writeFile(join(fixture.workspace, 'a1.txt'), '1\n')
      })
      await postExec(ctx, 'edit', atNested, async () => {
        await writeFile(join(fixture.workspace, 'a2.txt'), '2\n')
      })
      expect(calls.snapshots).toStrictEqual([fixture.workspace])

      await postExec(ctx, 'edit', atB, async () => {
        await writeFile(join(fixture.otherWorkspace, 'b1.txt'), 'b\n')
      })
      expect(calls.snapshots).toStrictEqual([fixture.workspace, fixture.otherWorkspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A a1.txt'])
      expect(await summary(fixture, 'w2@')).toStrictEqual(['A b1.txt'])

      expect(await postExec(ctx, 'wait_agent', lead)).toStrictEqual({ kind: 'accept' })
      expect(calls.snapshots).toStrictEqual([
        fixture.workspace,
        fixture.otherWorkspace,
        fixture.workspace,
      ])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A a1.txt', 'A a2.txt'])
      expect(await summary(fixture, 'w2@')).toStrictEqual(['A b1.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('B1：快照进行期间同 agent 再写，不会被这次快照的收尾清掉，下一次 flush 补上', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      const gated = deferred()
      const release = deferred()
      let attempts = 0
      const host = withSnapshot(realHost, async (session, root, signal) => {
        attempts += 1
        if (attempts === 2) {
          gated.resolve()
          await release.promise
          return
        }
        await realHost.snapshot(session, root, signal)
      })
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'first.txt'), '1\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt'])

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'second.txt'), '2\n')
      })
      expect(calls.snapshots).toStrictEqual([fixture.workspace])

      const flushing = postExec(ctx, 'wait_agent', worker)
      await gated.promise
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'third.txt'), '3\n')
      })
      release.resolve()
      await flushing
      expect(calls.warns).toStrictEqual([])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt'])

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.snapshots).toStrictEqual([fixture.workspace, fixture.workspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A first.txt',
        'A second.txt',
        'A third.txt',
      ])

      const settled = attempts
      await postExec(ctx, 'wait_agent', worker)
      expect(attempts).toBe(settled)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('B2：已取消的写静默跳过；进行中的快照被取消不 warn，dirty 留给下一次正常 flush', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      const started = deferred()
      const controller = new AbortController()
      let hanging = false
      const host = withSnapshot(realHost, async (session, root, signal) => {
        if (!hanging) {
          hanging = true
          started.resolve()
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('snapshot aborted')), {
              once: true,
            })
          })
        }
        await realHost.snapshot(session, root, signal)
      })
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      await postExec(ctx, 'edit', worker, async () => {}, false, AbortSignal.abort())
      expect(calls.resolutions).toStrictEqual([])
      expect(calls.snapshots).toStrictEqual([])
      expect(calls.warns).toStrictEqual([])

      const writing = postExec(
        ctx,
        'edit',
        worker,
        async () => {
          await writeFile(join(fixture.workspace, 'cancelled.txt'), 'c\n')
        },
        false,
        controller.signal,
      )
      await started.promise
      controller.abort()
      await writing
      expect(calls.warns).toStrictEqual([])
      expect(calls.snapshots).toStrictEqual([])
      expect(await summary(fixture, 'w1@')).toStrictEqual([])

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.warns).toStrictEqual([])
      expect(calls.snapshots).toStrictEqual([fixture.workspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A cancelled.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('两个 worker 共用同一 workspace：各写两个文件，flush 后全部进入 jj diff', async () => {
    const fixture = await makeFixture()
    try {
      const firstWorker = agentOf('sess-worker-a', fixture.workspace, 'subagent')
      const secondWorker = agentOf('sess-worker-b', fixture.workspace, 'subagent')
      const lead = agentOf('sess-lead', fixture.repo)
      const [host, calls] = trueHost(fixture)
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      await postExec(ctx, 'edit', firstWorker, async () => {
        await writeFile(join(fixture.workspace, 'a1.txt'), 'a1\n')
      })
      await postExec(ctx, 'edit', secondWorker, async () => {
        await writeFile(join(fixture.workspace, 'b1.txt'), 'b1\n')
      })
      await postExec(ctx, 'edit', firstWorker, async () => {
        await writeFile(join(fixture.workspace, 'a2.txt'), 'a2\n')
      })
      await postExec(ctx, 'edit', secondWorker, async () => {
        await writeFile(join(fixture.workspace, 'b2.txt'), 'b2\n')
      })
      expect(calls.snapshots).toStrictEqual([fixture.workspace, fixture.workspace])

      await postExec(ctx, 'wait_agent', lead)
      expect(calls.warns).toStrictEqual([])
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A a1.txt',
        'A a2.txt',
        'A b1.txt',
        'A b2.txt',
      ])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('失败后下一次 flush 走真实快照，文件真的进入 jj diff', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      let failFirst = true
      const host = withSnapshot(realHost, async (session, root, signal) => {
        if (failFirst) {
          failFirst = false
          calls.snapshots.push(root)
          throw new Error('jj: working copy is locked')
        }
        await realHost.snapshot(session, root, signal)
      })
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'retry.txt'), 'retry\n')
      })
      expect(calls.snapshots).toStrictEqual([fixture.workspace])
      expect(calls.warns).toHaveLength(1)
      expect(await summary(fixture, 'w1@')).toStrictEqual([])

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.snapshots).toStrictEqual([fixture.workspace, fixture.workspace])
      expect(calls.warns).toHaveLength(1)
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A retry.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('在途快照失败不会被 reset 丢到已脱离 map 的旧记录上，下一次 flush 会重试', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      const gated = deferred()
      const release = deferred()
      let attempts = 0
      const host = withSnapshot(realHost, async (session, root, signal) => {
        attempts += 1
        if (attempts === 2) {
          gated.resolve()
          await release.promise
          throw new Error('jj: working copy is locked')
        }
        await realHost.snapshot(session, root, signal)
      })
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'first.txt'), '1\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'second.txt'), '2\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt'])

      const flushing = postExec(ctx, 'wait_agent', worker)
      await gated.promise
      snapshotter.resetTurn(worker.id)
      release.resolve()
      await flushing
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt'])
      expect(calls.warns).toHaveLength(1)
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)

      await postExec(ctx, 'wait_agent', worker)
      expect(attempts).toBe(3)
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt', 'A second.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('旧 flush 的收尾不会删掉同 agent 新 turn 的记录与待补', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      const gated = deferred()
      const release = deferred()
      let attempts = 0
      const host = withSnapshot(realHost, async (session, root, signal) => {
        attempts += 1
        if (attempts === 2) {
          gated.resolve()
          await release.promise
          return
        }
        if (attempts === 3) return
        await realHost.snapshot(session, root, signal)
      })
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'first.txt'), '1\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'second.txt'), '2\n')
      })
      expect(calls.snapshots).toStrictEqual([fixture.workspace])

      const flushing = postExec(ctx, 'wait_agent', worker)
      await gated.promise
      snapshotter.resetTurn(worker.id)
      const thirdWritten = deferred()
      const third = postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'third.txt'), '3\n')
        thirdWritten.resolve()
      })
      await thirdWritten.promise
      expect(attempts).toBe(2)
      release.resolve()
      await flushing
      await third
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'fourth.txt'), '4\n')
      })
      await postExec(ctx, 'wait_agent', worker)
      expect(attempts).toBe(4)
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A first.txt',
        'A fourth.txt',
        'A second.txt',
        'A third.txt',
      ])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('取消探根不丢已成功写的通知，随后一次正常 flush 把文件快照进 jj', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const calls: HostCalls = { snapshots: [], resolutions: [], warns: [] }
      const started = deferred()
      const controller = new AbortController()
      let probes = 0
      const host: SnapshotHost = {
        logicalCwd: (agent) => agent.session.header.cwd ?? fixture.repo,
        workspaceRoot: async (cwd, signal) => {
          probes += 1
          if (probes === 1) {
            started.resolve()
            await new Promise<never>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('probe aborted')), {
                once: true,
              })
            })
          }
          calls.resolutions.push(cwd)
          return findJjWorkspaceRoot(probeType, cwd, signal)
        },
        snapshot: async (_session, root) => {
          calls.snapshots.push(root)
          await run(fixture.env, root, ['util', 'snapshot'])
        },
        warn: (error) => {
          calls.warns.push(error)
        },
      }
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      const writing = postExec(
        ctx,
        'edit',
        worker,
        async () => {
          await writeFile(join(fixture.workspace, 'late.txt'), 'late\n')
        },
        false,
        controller.signal,
      )
      await started.promise
      controller.abort()
      await writing
      expect(calls.warns).toStrictEqual([])
      expect(calls.snapshots).toStrictEqual([])
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)
      expect(await summary(fixture, 'w1@')).toStrictEqual([])

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.warns).toStrictEqual([])
      expect(calls.snapshots).toStrictEqual([fixture.workspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A late.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('并发 flush 门闩：后到的 flush 等前一个快照结束，放行后立刻看到全部写', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      const gated = deferred()
      const release = deferred()
      let attempts = 0
      const host = withSnapshot(realHost, async (session, root, signal) => {
        attempts += 1
        if (attempts === 2) {
          gated.resolve()
          await release.promise
        }
        await realHost.snapshot(session, root, signal)
      })
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'first.txt'), '1\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'second.txt'), '2\n')
      })

      const first = snapshotter.flushDirty()
      await gated.promise
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'third.txt'), '3\n')
      })

      let settled = false
      const second = (async () => {
        await snapshotter.flushDirty()
        settled = true
      })()
      for (let tick = 0; tick < 8; tick += 1) await Promise.resolve()
      expect(settled).toBe(false)
      expect(attempts).toBe(2)

      release.resolve()
      await first
      await second
      expect(calls.warns).toStrictEqual([])
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A first.txt',
        'A second.txt',
        'A third.txt',
      ])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('pending 已空时 flush 仍等在途快照，lead 醒来即可见 worker 最后的写（A6）', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [realHost, calls] = trueHost(fixture)
      const gated = deferred()
      const release = deferred()
      let attempts = 0
      const host = withSnapshot(realHost, async (session, root, signal) => {
        attempts += 1
        if (attempts === 2) {
          gated.resolve()
          await release.promise
        }
        await realHost.snapshot(session, root, signal)
      })
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'first.txt'), '1\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'last.txt'), '2\n')
      })

      const workerFlush = snapshotter.flushDirty()
      await gated.promise

      let settled = false
      const leadFlush = (async () => {
        await snapshotter.flushDirty()
        settled = true
      })()
      for (let tick = 0; tick < 8; tick += 1) await Promise.resolve()
      expect(settled).toBe(false)
      expect(attempts).toBe(2)

      release.resolve()
      await workerFlush
      await leadFlush
      expect(attempts).toBe(2)
      expect(calls.warns).toStrictEqual([])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A first.txt', 'A last.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('unresolved 探根遇暂时性错误不丢，下一次 flush 重试后落进 jj', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const calls: HostCalls = { snapshots: [], resolutions: [], warns: [] }
      let probes = 0
      const host: SnapshotHost = {
        logicalCwd: (agent) => agent.session.header.cwd ?? fixture.repo,
        workspaceRoot: async (cwd, signal) => {
          probes += 1
          if (probes === 1) throw new Error('lstat EIO')
          calls.resolutions.push(cwd)
          return findJjWorkspaceRoot(probeType, cwd, signal)
        },
        snapshot: async (_session, root) => {
          calls.snapshots.push(root)
          await run(fixture.env, root, ['util', 'snapshot'])
        },
        warn: (error) => {
          calls.warns.push(error)
        },
      }
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      await postExec(
        ctx,
        'edit',
        worker,
        async () => {
          await writeFile(join(fixture.workspace, 'late.txt'), 'late\n')
        },
        false,
        AbortSignal.abort(),
      )
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)
      expect(await summary(fixture, 'w1@')).toStrictEqual([])

      await postExec(ctx, 'wait_agent', worker)
      expect(probes).toBe(1)
      expect(calls.warns).toHaveLength(1)
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)
      expect(calls.snapshots).toStrictEqual([])

      await postExec(ctx, 'wait_agent', worker)
      expect(probes).toBe(2)
      expect(calls.warns).toHaveLength(1)
      expect(calls.snapshots).toStrictEqual([fixture.workspace])
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A late.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('lifetime 已取消时 noteWrite 不探根、不建记录、不告警', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [host, calls] = trueHost(fixture)
      const lifetime = new AbortController()
      lifetime.abort()
      const snapshotter = new WorkerSnapshotter(host, lifetime.signal)
      const ctx = withListener(snapshotter)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'ignored.txt'), 'x\n')
      })
      expect(calls.resolutions).toStrictEqual([])
      expect(calls.snapshots).toStrictEqual([])
      expect(calls.warns).toStrictEqual([])
      expect(recordsOf(snapshotter).size).toBe(0)

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.snapshots).toStrictEqual([])
      expect(calls.warns).toStrictEqual([])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('retire 保留 dirty 直到 flush 成功，成功后才释放记录且不再调 host.snapshot', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const calls: HostCalls = { snapshots: [], resolutions: [], warns: [] }
      const failures = { left: 1 }
      const host: SnapshotHost = {
        logicalCwd: () => fixture.workspace,
        workspaceRoot: async (cwd, signal) => {
          calls.resolutions.push(cwd)
          return findJjWorkspaceRoot(probeType, cwd, signal)
        },
        snapshot: async () => {
          calls.snapshots.push('attempt')
          if (failures.left > 0) {
            failures.left -= 1
            throw new Error('jj: working copy is locked')
          }
        },
        warn: (error) => {
          calls.warns.push(error)
        },
      }
      const snapshotter = new WorkerSnapshotter(host, new AbortController().signal)
      const ctx = withListener(snapshotter)

      await postExec(ctx, 'edit', worker)
      expect(calls.snapshots).toHaveLength(1)
      expect(calls.warns).toHaveLength(1)
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)

      snapshotter.retire(worker.id)
      expect(recordsOf(snapshotter).has(worker.id)).toBe(true)

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.snapshots).toHaveLength(2)
      expect(recordsOf(snapshotter).has(worker.id)).toBe(false)

      await postExec(ctx, 'wait_agent', worker)
      expect(calls.snapshots).toHaveLength(2)
      expect(calls.warns).toHaveLength(1)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('root/lead 自己的写与失败的写都不触发快照', async () => {
    const fixture = await makeFixture()
    try {
      const lead = agentOf('sess-lead', fixture.repo)
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const [host, calls] = trueHost(fixture)
      const ctx = withListener(new WorkerSnapshotter(host, new AbortController().signal))

      expect(await postExec(ctx, 'edit', lead)).toStrictEqual({ kind: 'accept' })
      expect(await postExec(ctx, 'edit', worker, async () => {}, true)).toStrictEqual({
        kind: 'accept',
      })
      expect(calls.snapshots).toStrictEqual([])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})

/** Fake `ctx.subprocess.spawn` that really runs the argv under the fixture environment. */
function realSpawn(spec: {
  argv: readonly string[]
  cwd: string
  env: Record<string, string | undefined>
}): unknown {
  const [executable, ...rest] = spec.argv
  const child = spawn(executable ?? '', rest, {
    cwd: spec.cwd,
    env: Object.fromEntries(
      Object.entries({ ...process.env, ...spec.env }).filter(([, value]) => value !== undefined),
    ),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const out: Buffer[] = []
  const err: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => {
    out.push(chunk)
  })
  child.stderr.on('data', (chunk: Buffer) => {
    err.push(chunk)
  })
  const done = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
  })
  return {
    done,
    collected: { stdout: { readFrom: readStream(out) }, stderr: { readFrom: readStream(err) } },
    terminate: () => child.kill(),
    waitForExit: () => done.then(() => undefined),
  }
}

interface Booted {
  readonly ctx: Dispatcher
  readonly service: JjWorktreeService
  readonly warns: unknown[]
}

/** Boot the provider on stub host services and expose the context driving its listeners. */
function bootService(fixture: Fixture, overrides: Record<string, unknown> = {}): Booted {
  const ctx = new Context()
  ctx.provide('workingDirectory', {
    get: (session: { header: { cwd?: string } }) => session.header.cwd ?? fixture.repo,
    ensure: async () => fixture.repo,
    set: async () => fixture.repo,
  } as never)
  ctx.provide('fs', { lstat: probeType } as never)
  ctx.provide('subprocess', {
    resolveExecutable: async (command: string) => command,
    spawn: realSpawn,
  } as never)
  ctx.provide('sandbox', { confine: async (argv: readonly string[]) => ({ argv }) } as never)
  ctx.provide('sandboxPolicy', {
    resolve: () => ({ mode: 'danger-full-access', workspaceRoot: fixture.repo }),
  } as never)
  ctx.provide('sessions', { get: () => undefined } as never)
  const service = new JjWorktreeService(ctx, Config({ statusChannel: false, ...overrides }))
  const warns: unknown[] = []
  vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
    warns.push(args)
  })
  return { ctx, service, warns }
}

describe('JjWorktreeService 接线（tools/post-execute + agent/status）', () => {
  it('edit 后快照、agent/status=idle 清标记、下一 turn 首个写再次快照', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const { ctx } = bootService(fixture)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-a.txt'), 'a\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt'])

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-b.txt'), 'b\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt'])

      ctx.emit('agent/status', { agent: worker, status: 'idle' })
      ctx.emit('agent/status', { agent: worker, status: 'running' })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-c.txt'), 'c\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A turn-a.txt',
        'A turn-b.txt',
        'A turn-c.txt',
      ])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('steering 语义：turn-stopping 只 flush 不清标记，同 turn 的后续写不会重复快照', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const { ctx } = bootService(fixture)
      const stopTurn = (turn: number) =>
        ctx.serial('agent/turn-stopping', {
          agent: worker,
          turn,
          signal: new AbortController().signal,
        })

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-a.txt'), 'a\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-b.txt'), 'b\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt'])

      await stopTurn(1)
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt', 'A turn-b.txt'])

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-c.txt'), 'c\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt', 'A turn-b.txt'])

      await stopTurn(1)
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A turn-a.txt',
        'A turn-b.txt',
        'A turn-c.txt',
      ])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('turn-stopping 的取消信号中止 flush；agent/disposed 干净后释放记录', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const { ctx, service } = bootService(fixture)
      const snapshotter = snapshotsOf(service)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-a.txt'), 'a\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-b.txt'), 'b\n')
      })
      await ctx.serial('agent/turn-stopping', {
        agent: worker,
        turn: 1,
        signal: AbortSignal.abort(),
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt'])

      await ctx.serial('agent/turn-stopping', {
        agent: worker,
        turn: 2,
        signal: new AbortController().signal,
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A turn-a.txt', 'A turn-b.txt'])

      ctx.emit('agent/disposed', { agent: worker })
      await vi.waitFor(() => {
        expect(recordsOf(snapshotter).has(worker.id)).toBe(false)
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-c.txt'), 'c\n')
      })
      ctx.emit('agent/disposed', { agent: worker })
      await vi.waitFor(() => {
        expect(recordsOf(snapshotter).has(worker.id)).toBe(false)
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'turn-d.txt'), 'd\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A turn-a.txt',
        'A turn-b.txt',
        'A turn-c.txt',
        'A turn-d.txt',
      ])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('agent/disposed 带 dirty 时不丢改动：退休后 flush 落盘，干净后释放记录', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const { ctx, service } = bootService(fixture)
      const snapshotter = snapshotsOf(service)

      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'disposed-a.txt'), 'a\n')
      })
      await postExec(ctx, 'edit', worker, async () => {
        await writeFile(join(fixture.workspace, 'disposed-b.txt'), 'b\n')
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A disposed-a.txt'])

      ctx.emit('agent/disposed', { agent: worker })
      await vi.waitFor(() => {
        expect(recordsOf(snapshotter).has(worker.id)).toBe(false)
      })
      expect(await summary(fixture, 'w1@')).toStrictEqual(['A disposed-a.txt', 'A disposed-b.txt'])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('jjCommand 不存在时只 warn，工具结果原样返回', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const { ctx, service, warns } = bootService(fixture, { jjCommand: '/nonexistent/jj' })
      expect(service.config.jjCommand).toBe('/nonexistent/jj')

      const decision = await postExec(ctx, 'edit', worker)
      expect(decision).toStrictEqual({ kind: 'accept' })
      expect(warns.some((entry) => String(entry).includes('worker snapshot skipped'))).toBe(true)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})

describe('最终结果物化（真实 tools pipeline）', () => {
  it('A7-物化：非 jj 目录下最终 result 与不装插件时逐字节相同、isError=false、零 warn', async () => {
    const fixture = await makeFixture()
    try {
      const plain = join(fixture.root, 'plain')
      await mkdir(plain)
      const worker = agentOf('sess-worker', plain, 'subagent')
      const control = await runEditPipeline(pipelineContext(), worker)

      const [host, calls] = trueHost(fixture)
      const withPlugin = await runEditPipeline(
        pipelineContext(new WorkerSnapshotter(host, new AbortController().signal)),
        worker,
      )

      expect(withPlugin).toStrictEqual(control)
      expect(withPlugin.isError).toBe(false)
      expect(withPlugin.content).toStrictEqual(EDIT_CONTENT)
      expect(Object.isFrozen(withPlugin)).toBe(true)
      expect(Object.isFrozen(withPlugin.content)).toBe(true)
      expect(Object.isFrozen(withPlugin.content[0])).toBe(true)
      expect(calls.resolutions).toStrictEqual([plain])
      expect(calls.snapshots).toStrictEqual([])
      expect(calls.warns).toStrictEqual([])
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('A8-物化：快照命令失败时最终 result 仍与不装插件时逐字节相同，只多一条 warn', async () => {
    const fixture = await makeFixture()
    try {
      const worker = agentOf('sess-worker', fixture.workspace, 'subagent')
      const control = await runEditPipeline(pipelineContext(), worker)

      const warns: unknown[] = []
      const host: SnapshotHost = {
        logicalCwd: () => fixture.workspace,
        workspaceRoot: async (cwd, signal) => findJjWorkspaceRoot(probeType, cwd, signal),
        snapshot: async () => {
          throw new Error('jj: working copy is locked')
        },
        warn: (error) => {
          warns.push(error)
        },
      }
      const withPlugin = await runEditPipeline(
        pipelineContext(new WorkerSnapshotter(host, new AbortController().signal)),
        worker,
      )

      expect(withPlugin).toStrictEqual(control)
      expect(withPlugin.isError).toBe(false)
      expect(withPlugin.content).toStrictEqual(EDIT_CONTENT)
      expect(warns).toHaveLength(1)
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})

describe('findJjWorkspaceRoot', () => {
  it('walks up from a subdirectory to the workspace root and reports nothing outside jj', async () => {
    const fixture = await makeFixture()
    try {
      const nested = join(fixture.workspace, 'src', 'deep')
      await mkdir(nested, { recursive: true })
      const signal = new AbortController().signal
      expect(await findJjWorkspaceRoot(probeType, nested, signal)).toBe(fixture.workspace)
      expect(await findJjWorkspaceRoot(probeType, fixture.root, signal)).toBeUndefined()
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('nested Git worktree 不穿透到外层 jj；同层 .jj 与 .git 并存仍认出 jj', async () => {
    const root = await mkdtemp(join(tmpdir(), 'jj-snapshot-vcs-'))
    try {
      const lead = join(root, 'lead')
      const gitWorker = join(lead, '.agents', 'worktrees', 'git-worker')
      const fromWorker = join(gitWorker, 'src')
      await mkdir(join(lead, '.jj'), { recursive: true })
      await mkdir(fromWorker, { recursive: true })
      await writeFile(join(gitWorker, '.git'), 'gitdir: /elsewhere\n')
      const signal = new AbortController().signal
      expect(await findJjWorkspaceRoot(probeType, fromWorker, signal)).toBeUndefined()

      const colocated = join(root, 'colocated')
      await mkdir(join(colocated, '.jj'), { recursive: true })
      await mkdir(join(colocated, '.git'), { recursive: true })
      expect(await findJjWorkspaceRoot(probeType, colocated, signal)).toBe(colocated)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
