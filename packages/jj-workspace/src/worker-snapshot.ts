/**
 * Automatic jj snapshots for delegated workers: their writes enter the worker's
 * own workspace working copy, so the parent reviews them with `jj diff -r '<ws>@'`.
 * @module dsh-jj-workspace/worker-snapshot
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { dirname, join } from 'node:path'

const WRITE_TOOLS: ReadonlySet<string> = new Set(['edit', 'write', 'apply_patch'])

const FLUSH_TOOLS: ReadonlySet<string> = new Set(['wait_agent', 'send_message'])

/** One delegated agent's snapshot state, keyed by workspace root because a worker may switch workspaces mid-turn. */
interface SnapshotRecord {
  agent: Agent
  snapped: Set<string>
  pending: Set<string>
}

/** Execution seams of the snapshotter; the plugin supplies jj and the host, tests supply fakes. */
export interface SnapshotHost {
  logicalCwd(agent: Agent): string
  workspaceRoot(cwd: string, signal: AbortSignal): Promise<string | undefined>
  snapshot(agent: Agent, root: string, signal: AbortSignal): Promise<void>
  warn(error: unknown): void
}

/** Whether one agent is a delegated child, whose writes live in a workspace the parent reviews. */
function isDelegatedAgent(agent: Agent): boolean {
  return agent.session.header.origin === 'subagent'
}

/** Locate the jj workspace root at or above one directory, without running jj. */
export async function findJjWorkspaceRoot(
  lstat: (path: string) => Promise<{ type: string } | undefined>,
  cwd: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  for (let directory = cwd; ; directory = dirname(directory)) {
    signal.throwIfAborted()
    if ((await lstat(join(directory, '.jj')))?.type === 'directory') return directory
    if (dirname(directory) === directory) return undefined
  }
}

/** Per-agent snapshot state for one loaded profile, driven by tool results and lifecycle status. */
export class WorkerSnapshotter {
  private readonly host: SnapshotHost
  private readonly lifetime: AbortSignal
  private readonly records = new Map<string, SnapshotRecord>()
  private readonly roots = new Map<string, string>()
  private readonly nonJj = new Set<string>()

  /**
   * @param host - jj, directory, and diagnostic seams.
   * @param lifetime - cancellation that ends every later snapshot attempt.
   */
  constructor(host: SnapshotHost, lifetime: AbortSignal) {
    this.host = host
    this.lifetime = lifetime
  }

  /** Snapshot the first write of a worker's turn per workspace and queue later writes for the flush. */
  async noteWrite(agent: Agent): Promise<void> {
    if (!isDelegatedAgent(agent)) return
    const root = await this.rootOf(this.host.logicalCwd(agent))
    if (root === undefined) return
    const record = this.recordFor(agent)
    if (record.snapped.has(root)) {
      record.pending.add(root)
      return
    }
    record.snapped.add(root)
    await this.snapshot(record, root)
  }

  /** Snapshot every workspace whose writes have not reached jj yet, before the caller's tool returns. */
  async flushDirty(): Promise<void> {
    for (const record of this.records.values()) {
      for (const root of Array.from(record.pending)) await this.snapshot(record, root)
    }
  }

  /** Forget the per-workspace turn flags so the next turn snapshots again; unsnapshotted workspaces stay queued. */
  resetTurn(agentId: string): void {
    const record = this.records.get(agentId)
    if (record === undefined) return
    if (record.pending.size > 0) record.snapped.clear()
    else this.records.delete(agentId)
  }

  /** Report a snapshot failure without letting it reach the tool result. */
  report(error: unknown): void {
    this.host.warn(error)
  }

  private recordFor(agent: Agent): SnapshotRecord {
    const existing = this.records.get(agent.id)
    if (existing !== undefined) return existing
    const record: SnapshotRecord = { agent, snapped: new Set(), pending: new Set() }
    this.records.set(agent.id, record)
    return record
  }

  private async rootOf(cwd: string): Promise<string | undefined> {
    const known = this.roots.get(cwd)
    if (known !== undefined) return known
    if (this.nonJj.has(cwd) || this.lifetime.aborted) return undefined
    let root: string | undefined
    try {
      root = await this.host.workspaceRoot(cwd, this.lifetime)
    } catch (error) {
      this.report(error)
      return undefined
    }
    if (root === undefined) {
      this.nonJj.add(cwd)
      return undefined
    }
    this.roots.set(cwd, root)
    return root
  }

  private async snapshot(record: SnapshotRecord, root: string): Promise<void> {
    if (this.lifetime.aborted) return
    try {
      await this.host.snapshot(record.agent, root, this.lifetime)
      record.pending.delete(root)
    } catch (error) {
      record.pending.add(root)
      this.report(error)
    }
  }
}

/** Build the `tools/post-execute` listener that snapshots worker writes without touching the result. */
export function createPostExecute(snapshotter: WorkerSnapshotter) {
  return async (
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    const { agent } = exec
    if (agent === undefined) return decision
    try {
      if (WRITE_TOOLS.has(exec.name)) {
        if (!result.isError) await snapshotter.noteWrite(agent)
      } else if (FLUSH_TOOLS.has(exec.name)) await snapshotter.flushDirty()
    } catch (error) {
      snapshotter.report(error)
    }
    return decision
  }
}
