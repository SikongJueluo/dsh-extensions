/**
 * Automatic jj snapshots for delegated workers: their writes enter the worker's
 * own workspace working copy, so the parent reviews them with `jj diff -r '<ws>@'`.
 * @module dsh-jj-workspace/worker-snapshot
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { findVcsRoot } from './jj.js'

const WRITE_TOOLS: ReadonlySet<string> = new Set(['edit', 'write', 'apply_patch'])

const FLUSH_TOOLS: ReadonlySet<string> = new Set(['wait_agent', 'send_message'])

/** One delegated session's snapshot state: queued roots, turn flags, and the counts that keep a cross-await flush from releasing live work. */
interface SnapshotRecord {
  session: Agent['session']
  snapped: Set<string>
  pending: Set<string>
  unresolved: Set<string>
  active: boolean
  inFlight: number
}

/** One root lookup: a found workspace root, a definitive miss, or an unresolved failure. */
interface RootProbe {
  root?: string
  missing: boolean
}

/** Execution seams of the snapshotter; the plugin supplies jj and the host, tests supply fakes. */
export interface SnapshotHost {
  logicalCwd(agent: Agent): string
  workspaceRoot(cwd: string, signal: AbortSignal): Promise<string | undefined>
  snapshot(session: Agent['session'], root: string, signal: AbortSignal): Promise<void>
  warn(error: unknown): void
}

/** Whether one agent is a delegated child, whose writes live in a workspace the parent reviews. */
function isDelegatedAgent(agent: Agent): boolean {
  return agent.session.header.origin === 'subagent'
}

/** Locate the jj workspace root at or above one directory, without running jj. The shared VCS walk keeps a nearer Git checkout authoritative, so a worker parked in a nested Git worktree never snapshots an outer jj workspace. */
export async function findJjWorkspaceRoot(
  lstat: (path: string) => Promise<{ type: string } | undefined>,
  cwd: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const root = await findVcsRoot(
    cwd,
    {
      lstat: async (path) => {
        const info = await lstat(path)
        return info === undefined
          ? undefined
          : { type: info.type === 'directory' ? 'directory' : 'other' }
      },
    },
    signal,
  )
  return root?.jj === true ? root.root : undefined
}

/** Per-agent snapshot state for one loaded profile, driven by tool results and lifecycle status. */
export class WorkerSnapshotter {
  private readonly host: SnapshotHost
  private readonly lifetime: AbortSignal
  private readonly records = new Map<string, SnapshotRecord>()
  private readonly roots = new Map<string, string>()
  private readonly nonJj = new Set<string>()
  private readonly running = new Map<string, Promise<void>>()

  /**
   * @param host - jj, directory, and diagnostic seams.
   * @param lifetime - cancellation that ends every later snapshot attempt.
   */
  constructor(host: SnapshotHost, lifetime: AbortSignal) {
    this.host = host
    this.lifetime = lifetime
  }

  /**
   * Snapshot the first write of a worker's turn per workspace and queue later writes for the flush.
   * @param signal - The caller's cancellation, fused with the plugin lifetime.
   */
  async noteWrite(agent: Agent, signal?: AbortSignal): Promise<void> {
    if (!isDelegatedAgent(agent)) return
    if (this.lifetime.aborted) return
    const cwd = this.host.logicalCwd(agent)
    const { root, missing } = await this.rootOf(cwd, signal)
    if (root === undefined) {
      if (missing) return
      const record = this.recordFor(agent)
      record.active = true
      record.unresolved.add(cwd)
      return
    }
    const record = this.recordFor(agent)
    record.active = true
    if (record.snapped.has(root)) {
      record.pending.add(root)
      return
    }
    record.snapped.add(root)
    await this.snapshot(record, root, signal)
  }

  /**
   * Snapshot every workspace whose writes have not reached jj yet, before the caller's tool returns.
   * @param signal - Cancellation that stops the loop instead of draining unclaimed writes.
   */
  async flushDirty(signal?: AbortSignal): Promise<void> {
    const operation = this.operationSignal(signal)
    await this.joinRunning(operation)
    if (operation.aborted) return
    for (const record of Array.from(this.records.values())) {
      for (const cwd of Array.from(record.unresolved)) {
        if (operation.aborted) return
        const probe = await this.rootOf(cwd, signal)
        if (probe.root === undefined) {
          if (probe.missing) record.unresolved.delete(cwd)
          continue
        }
        record.unresolved.delete(cwd)
        record.pending.add(probe.root)
      }
      for (const root of Array.from(record.pending)) {
        if (operation.aborted) return
        await this.snapshot(record, root, signal)
      }
      this.releaseIfDone(record)
    }
  }

  /** Clear the turn flags so the next turn snapshots again; queued or in-flight work keeps the record alive. */
  resetTurn(agentId: string): void {
    const record = this.records.get(agentId)
    if (record === undefined) return
    record.active = false
    if (record.pending.size > 0 || record.inFlight > 0 || record.unresolved.size > 0) {
      record.snapped.clear()
      return
    }
    this.releaseIfDone(record)
  }

  /** Retire one disposed agent: stop counting it as active, but keep its queued work for the next flush. */
  retire(agentId: string): void {
    const record = this.records.get(agentId)
    if (record !== undefined) record.active = false
  }

  /** Report a snapshot failure without letting it reach the tool result. */
  report(error: unknown): void {
    this.host.warn(error)
  }

  private recordFor(agent: Agent): SnapshotRecord {
    const existing = this.records.get(agent.id)
    if (existing !== undefined) return existing
    const record: SnapshotRecord = {
      session: agent.session,
      snapped: new Set(),
      pending: new Set(),
      unresolved: new Set(),
      active: false,
      inFlight: 0,
    }
    this.records.set(agent.id, record)
    return record
  }

  /** Fuse the caller's cancellation with the plugin lifetime, which keeps applying after the call returns. */
  private operationSignal(signal?: AbortSignal): AbortSignal {
    return signal === undefined ? this.lifetime : AbortSignal.any([this.lifetime, signal])
  }

  /** Locate the workspace root; a cancelled or failed lookup is unresolved rather than a definitive miss, so a caller can retry it. */
  private async rootOf(cwd: string, signal?: AbortSignal): Promise<RootProbe> {
    const known = this.roots.get(cwd)
    if (known !== undefined) return { root: known, missing: false }
    if (this.nonJj.has(cwd)) return { missing: true }
    const operation = this.operationSignal(signal)
    if (operation.aborted) return { missing: false }
    let root: string | undefined
    try {
      root = await this.host.workspaceRoot(cwd, operation)
    } catch (error) {
      if (!operation.aborted) this.report(error)
      return { missing: false }
    }
    if (root === undefined) {
      this.nonJj.add(cwd)
      return { missing: true }
    }
    this.roots.set(cwd, root)
    return { root, missing: false }
  }

  /**
   * Release the record only when no queued, unresolved, or in-flight work remains and the map still owns
   * this exact record, so a stale flush cannot drop a newer turn's state.
   */
  private releaseIfDone(record: SnapshotRecord): void {
    if (record.active || record.inFlight > 0) return
    if (record.pending.size > 0 || record.unresolved.size > 0) return
    if (this.records.get(record.session.id) === record) this.records.delete(record.session.id)
  }

  /** Serialize snapshots per workspace root, so a later flush can wait for one already claimed. */
  private snapshot(record: SnapshotRecord, root: string, signal?: AbortSignal): Promise<void> {
    const previous = this.running.get(root) ?? Promise.resolve()
    const work = previous.then(() => this.runSnapshot(record, root, signal))
    this.running.set(root, work)
    void work.finally(() => {
      if (this.running.get(root) === work) this.running.delete(root)
    })
    return work
  }

  /**
   * Claim the pending root before starting the snapshot, because a write arriving during the run
   * re-enters `pending` and the success path must not drop it.
   * @param signal - Cancellation that keeps the root queued and reports nothing.
   */
  private async runSnapshot(
    record: SnapshotRecord,
    root: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const operation = this.operationSignal(signal)
    if (operation.aborted) {
      record.pending.add(root)
      return
    }
    record.pending.delete(root)
    record.inFlight += 1
    try {
      await this.host.snapshot(record.session, root, operation)
    } catch (error) {
      record.pending.add(root)
      if (!operation.aborted) this.report(error)
    } finally {
      record.inFlight -= 1
      this.releaseIfDone(record)
    }
  }

  /** Await every in-flight snapshot, unless the waiting flush itself is cancelled. */
  private async joinRunning(operation: AbortSignal): Promise<void> {
    const running = Array.from(this.running.values())
    if (running.length === 0 || operation.aborted) return
    await new Promise<void>((resolve) => {
      const onAbort = (): void => resolve()
      operation.addEventListener('abort', onAbort, { once: true })
      void Promise.allSettled(running).finally(() => {
        operation.removeEventListener('abort', onAbort)
        resolve()
      })
    })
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
        if (!result.isError) await snapshotter.noteWrite(agent, exec.signal)
      } else if (FLUSH_TOOLS.has(exec.name)) await snapshotter.flushDirty(exec.signal)
    } catch (error) {
      snapshotter.report(error)
    }
    return decision
  }
}
