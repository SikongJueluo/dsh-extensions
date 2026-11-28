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
    session: { header: { id: sessionId, cwd, ...(origin === undefined ? {} : { origin }) } },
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
    snapshot: async (_agent, root) => {
      calls.snapshots.push(root)
      await run(fixture.env, root, ['util', 'snapshot'])
    },
    warn: (error) => {
      calls.warns.push(error)
    },
  }
  return [host, calls]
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
): Promise<DecisionLike> {
  const exec = { name, agent, arguments: {}, signal: new AbortController().signal }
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

  it('turn 边界：agent/turn-stopping 在 turn 关闭前 flush，连续两个 turn 没有 idle 也能重新快照', async () => {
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
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A turn-a.txt',
        'A turn-b.txt',
        'A turn-c.txt',
      ])

      await stopTurn(2)
      expect(await summary(fixture, 'w1@')).toStrictEqual([
        'A turn-a.txt',
        'A turn-b.txt',
        'A turn-c.txt',
      ])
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
})
