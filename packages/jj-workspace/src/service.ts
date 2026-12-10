/**
 * The `worktrees` provider that routes jj workspaces and keeps the stock Git runtime for everything else.
 * @module dsh-jj-workspace/service
 */
import { Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import {
  generatedWorktreeName,
  WorktreeService,
  type CreatedWorktree,
  type CreateWorktreePhase,
  type CreateWorktreeRequest,
  type RestoredWorktree,
  type RestoreWorktreeRequest,
} from '@deepseek-ai/dsh-experimental-worktree'
import { FsError } from '@deepseek-ai/dsh-fs'
import { workspaceWritableRoots, type SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { registerChannel, type JjStatus } from './channel.js'
import { forgeRequestProjection, type ForgeRequestState } from './forge-request.js'
import {
  createJjWorkspace,
  findVcsRoot,
  isWithin,
  jjTaskRecord,
  listBookmarks,
  listWorkspaces,
  parseTaskRecords,
  projectRootOf,
  serializeTaskRecord,
  TASK_RECORD_FILE,
  taskRecordPath,
  validateWorkspaceName,
  type BookmarkInfo,
  type CreatedJjWorkspace,
  type JjTaskOrigin,
  type JjTaskRecord,
  type JjTaskState,
  type JjWorkspaceHost,
  type VcsProbe,
} from './jj.js'
import { appendTaskRecord, prepareJjDirectory, runJj, validateProcessConfig } from './process.js'
import {
  createPostExecute,
  findJjWorkspaceRoot,
  WorkerSnapshotter,
  type SnapshotHost,
} from './worker-snapshot.js'

/** Worktree row configuration: the stock Git fields plus the jj arm's two choices. */
export interface Config {
  retainOnArchive: Volatile<boolean>
  directory: string
  namePrefix: string
  gitCommand: string
  nodeCommand: string
  timeoutMs: number
  graceMs: number
  maxOutputBytes: number
  workspaceDirectory: string
  jjCommand: string
  statusChannel: boolean
}

export const Config = z.object({
  retainOnArchive: z
    .boolean()
    .default(false)
    .volatile()
    .description(
      'Keep Git-fallback checkouts when their Session is archived; jj workspaces are always retained because their task records are not the Git checkout projection.',
    ),
  directory: z
    .string()
    .default('.agents/worktrees')
    .description('Relative Git checkout pool inside the source repository.'),
  namePrefix: z
    .string()
    .default('dsh-')
    .description('Prefix for automatically generated branch, bookmark, and checkout names.'),
  gitCommand: z
    .string()
    .default('git')
    .description('Executable name or absolute execution-world path of Git.'),
  nodeCommand: z
    .string()
    .default('node')
    .description('Node executable used for sandboxed directory allocation.'),
  timeoutMs: z.number().default(60_000).description('Deadline in milliseconds for one command.'),
  graceMs: z.number().default(3_000).description('Subprocess termination grace in milliseconds.'),
  maxOutputBytes: z
    .number()
    .default(65_536)
    .description('Maximum captured bytes per subprocess output stream.'),
  workspaceDirectory: z
    .string()
    .default('.agents/workspaces')
    .description('Relative jj workspace pool inside the source project.'),
  jjCommand: z
    .string()
    .default('jj')
    .description('Executable name or absolute execution-world path of jj 0.46 or newer.'),
  statusChannel: z
    .boolean()
    .default(true)
    .description('Mount the browser status channel; only the root provider must do this.'),
})

/** What the jj arm adds to the stock creation result. */
export interface JjCreatedFields {
  vcs: 'jj'
  workspace: string
  bookmark: string
  baseChange: string
  changeId: string
}

/** The creation result the tool and the Forge record consume. */
export type CreatedWorkspace =
  | (CreatedWorktree & { vcs: 'git' })
  | (CreatedWorktree & JjCreatedFields)

/** A creation request that also says which entry point started it. */
export type CreateWorkspaceRequest = CreateWorktreeRequest & { origin?: JjTaskOrigin }

/**
 * Create a jj workspace for a live Session without switching its directory.
 * `sessionId` only decides the repository and the sandbox policy; a non-jj repository has no Git fallback here.
 */
export interface CreateDetachedWorkspaceRequest {
  readonly sessionId: string
  readonly cwd?: string
  readonly name?: string
  readonly from?: string
  readonly origin?: JjTaskOrigin
}

/** The jj-workspace provider: one `worktrees` service with a Git delegate on an isolated realm. */
export default class JjWorktreeService extends Service {
  static inject = [
    'workingDirectory',
    'fs',
    'subprocess',
    'sandbox',
    'sandboxPolicy',
    'sessions',
    'sessionProjections',
  ]
  static Config = Config

  readonly config: Config
  private readonly git: WorktreeService
  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly snapshots: WorkerSnapshotter
  private forgeRequests!: ProjectionHandle<ForgeRequestState>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'worktrees')
    validateProcessConfig(config)
    this.config = config
    this.snapshots = new WorkerSnapshotter(this.snapshotHost(), this.lifetime.signal)
    this.git = new WorktreeService(ctx.isolate('worktrees'), config)
    ctx.effect(
      () => async () => {
        this.lifetime.abort(new Error('jj workspace service disposed'))
        await Promise.allSettled(this.pending)
      },
      'jj-workspace: stop operations',
    )
    if (config.statusChannel) registerChannel(ctx, this)
    this.watchWorkerWrites()
  }

  protected async [Service.init](): Promise<void> {
    this.forgeRequests = await this.ctx.sessionProjections.register(forgeRequestProjection)
  }

  /** Create a workspace and enter it: a jj workspace plus a same-name task bookmark when the Session is in a jj repository, otherwise the stock Git worktree. Existing names or paths fail; a failed jj attempt retains what it already created and reports the paths. */
  async create(
    agent: Agent,
    request: CreateWorkspaceRequest = {},
    signal?: AbortSignal,
    onPhase?: (phase: CreateWorktreePhase) => void,
  ): Promise<CreatedWorkspace> {
    const cwd = await this.ctx.workingDirectory.ensure(agent, signal)
    const root = await findVcsRoot(cwd, this.probe(signal), signal)
    if (root === undefined || !root.jj) {
      return { ...(await this.git.create(agent, request, signal, onPhase)), vcs: 'git' }
    }

    const operationSignal =
      signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    operationSignal.throwIfAborted()
    const operation = this.createJj(agent, cwd, request, operationSignal, onPhase)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  /** Create one jj workspace for a session WITHOUT switching any session directory. */
  async createDetached(
    request: CreateDetachedWorkspaceRequest,
    signal?: AbortSignal,
    onPhase?: (phase: CreateWorktreePhase) => void,
  ): Promise<CreatedWorkspace> {
    const session = this.ctx.sessions.get(SessionId(request.sessionId))
    if (session === undefined) throw new Error(`no live session ${request.sessionId}`)
    const directory = request.cwd ?? this.ctx.workingDirectory.get(session)
    const operationSignal =
      signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    const root = await findVcsRoot(directory, this.probe(operationSignal), operationSignal)
    if (root === undefined || !root.jj) {
      throw Object.assign(
        new Error(
          'detached jj workspace creation needs a jj repository; the stock Git runtime cannot create one without switching the session',
        ),
        { code: 'DETACHED_WORKSPACE_NEEDS_JJ' },
      )
    }
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    const host = this.hostFor(policy)
    const name = request.name ?? generatedWorktreeName(this.config.namePrefix, session.id)
    const created = await createJjWorkspace(host, {
      cwd: directory,
      name,
      ...(request.from === undefined ? {} : { from: request.from }),
      poolDirectory: this.config.workspaceDirectory,
      signal: operationSignal,
      ...(onPhase === undefined ? {} : { onPhase }),
    })
    const record = jjTaskRecord(created, session.id, request.origin ?? 'ui')
    try {
      await this.appendRecord(created, record, policy, operationSignal)
    } catch (error) {
      throw new Error(
        `jj workspace ${created.workspace} and bookmark ${created.bookmark} were created at ${created.path}, but their task record could not be written. ${messageOf(error)}`,
        { cause: error },
      )
    }
    return {
      path: created.path,
      branch: created.bookmark,
      baseCommit: created.baseCommit,
      repositoryRoot: created.repositoryRoot,
      vcs: 'jj',
      workspace: created.workspace,
      bookmark: created.bookmark,
      baseChange: created.baseChange,
      changeId: created.changeId,
    }
  }

  /** Restore a removed worktree through the stock Git runtime. A recorded jj workspace is reported as unsupported instead of being handed to Git. */
  async restore(
    agent: Agent,
    request: RestoreWorktreeRequest,
    signal?: AbortSignal,
    onPhase?: (phase: CreateWorktreePhase) => void,
  ): Promise<RestoredWorktree> {
    if (
      (await this.isJjRoot(request.repositoryRoot, signal)) ||
      (await this.isJjRoot(request.path, signal))
    ) {
      throw new Error(
        `jj workspace restore is not supported: ${request.path}. The workspace directory and its task bookmark are retained; recreate or delete them with jj.`,
      )
    }
    return this.git.restore(agent, request, signal, onPhase)
  }

  /** Classify a directory for the new-session option: the Session's own, or an explicit path its sandbox may read. */
  async status(sessionId: string, path?: string): Promise<JjStatus> {
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) return { kind: 'none' }
    const directory = path ?? this.ctx.workingDirectory.get(session)
    const root = await findVcsRoot(
      directory,
      this.probe(this.lifetime.signal),
      this.lifetime.signal,
    )
    if (root === undefined) return { kind: 'none' }
    if (!root.jj) return { kind: 'git', root: root.root }
    const git = await this.ctx.fs.lstat(join(root.root, '.git'), undefined, this.lifetime.signal)
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    const host = this.hostFor(policy)
    try {
      const projectRoot = await projectRootOf(host, root.root, this.lifetime.signal)
      const bookmarks = await listBookmarks(host, root.root, this.lifetime.signal)
      return {
        kind: 'jj',
        root: root.root,
        hasGit: git !== undefined,
        blocker: jjBlocker(policy, projectRoot),
        bookmarks: [...bookmarks.keys()].toSorted(),
      }
    } catch {
      return {
        kind: 'jj',
        root: root.root,
        hasGit: git !== undefined,
        blocker: 'jj-unavailable',
        bookmarks: [],
      }
    }
  }

  /** Read the durable task associations of one project pool, without live jj state. */
  async tasks(projectRoot: string): Promise<JjTaskRecord[]> {
    return this.readRecords(projectRoot)
  }

  /** Read the Session's jj tasks and observe their workspace and exact bookmark names without moving or recreating anything. A moved, missing, or conflicted bookmark is reported as such; a task whose workspace is gone is reported, never restored. */
  async taskStates(sessionId: string): Promise<JjTaskState[]> {
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) return []
    const directory = this.ctx.workingDirectory.get(session)
    const root = await findVcsRoot(
      directory,
      this.probe(this.lifetime.signal),
      this.lifetime.signal,
    )
    if (root?.jj !== true) return []
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    const host = this.hostFor(policy)
    let projectRoot: string
    let records: JjTaskRecord[]
    try {
      projectRoot = await projectRootOf(host, root.root, this.lifetime.signal)
      records = (await this.readRecords(projectRoot)).filter(
        (record) => record.sessionId === sessionId,
      )
    } catch {
      return []
    }
    if (records.length === 0) return []
    let workspaces: Map<string, string>
    let bookmarks: Map<string, BookmarkInfo>
    try {
      workspaces = await listWorkspaces(host, projectRoot, this.lifetime.signal)
      bookmarks = await listBookmarks(host, projectRoot, this.lifetime.signal)
    } catch (error) {
      return records.map((record) => ({
        ...record,
        state: 'unavailable',
        message: messageOf(error),
      }))
    }
    const states: JjTaskState[] = []
    for (const record of records) {
      let matches: boolean
      try {
        matches = await this.workspaceMatches(record, workspaces, this.lifetime.signal)
      } catch (error) {
        states.push({ ...record, state: 'unavailable', message: messageOf(error) })
        continue
      }
      if (!matches) {
        states.push({ ...record, state: 'workspace-missing' })
        continue
      }
      const bookmark = bookmarks.get(record.bookmark)
      if (bookmark === undefined) {
        states.push({ ...record, state: 'bookmark-missing' })
        continue
      }
      if (bookmark.conflict) {
        states.push({ ...record, state: 'conflict' })
        continue
      }
      if (bookmark.changeId !== record.changeId) {
        states.push({ ...record, state: 'moved', currentChangeId: bookmark.changeId })
        continue
      }
      states.push({ ...record, state: 'ok' })
    }
    return states
  }

  /** Verify that a recorded workspace directory exists, is a jj workspace, and is the root jj registered. */
  private async workspaceMatches(
    record: JjTaskRecord,
    workspaces: Map<string, string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const registeredRoot = workspaces.get(record.workspace)
    if (registeredRoot === undefined) return false
    const directory = await this.ctx.fs.lstat(record.path, undefined, signal)
    if (directory?.type !== 'directory') return false
    const jj = await this.ctx.fs.lstat(join(record.path, '.jj'), undefined, signal)
    if (jj?.type !== 'directory') return false
    try {
      const recorded = await this.ctx.fs.resolve(record.path, { signal })
      const registered = await this.ctx.fs.resolve(registeredRoot, { signal })
      return recorded.targetKey === registered.targetKey
    } catch {
      return false
    }
  }

  private async readRecords(projectRoot: string, signal?: AbortSignal): Promise<JjTaskRecord[]> {
    const target = await this.ctx.fs.resolve(
      taskRecordPath(projectRoot, this.config.workspaceDirectory),
      { cwd: projectRoot, signal },
    )
    try {
      return parseTaskRecords(await this.ctx.fs.readText(target, signal))
    } catch (error) {
      if (error instanceof FsError && error.code === 'FS_NOT_FOUND') return []
      throw error
    }
  }

  private async findForgeTask(
    host: JjWorkspaceHost,
    cwd: string,
    sessionId: SessionId,
    requestSeq: number,
    signal: AbortSignal,
  ): Promise<JjTaskRecord | undefined> {
    const directory = this.ctx.fs.processPath(await this.ctx.fs.resolve(cwd, { signal }))
    const projectRoot = await projectRootOf(host, directory, signal)
    const records = await this.readRecords(projectRoot, signal)
    const record = records.find(
      (task) => task.sessionId === sessionId && task.forgeRequestSeq === requestSeq,
    )
    if (!record) return undefined
    const workspaces = await listWorkspaces(host, projectRoot, signal)
    if (
      record.projectRoot !== projectRoot ||
      validateWorkspaceName(record.workspace) !== undefined ||
      record.path !== join(projectRoot, this.config.workspaceDirectory, record.workspace) ||
      !(await this.workspaceMatches(record, workspaces, signal))
    ) {
      throw new Error(
        `Recorded jj workspace ${record.workspace} is missing or no longer matches ${record.path}`,
      )
    }
    return record
  }

  private async createJj(
    agent: Agent,
    cwd: string,
    request: CreateWorkspaceRequest,
    signal: AbortSignal,
    onPhase?: (phase: CreateWorktreePhase) => void,
  ): Promise<CreatedWorktree & JjCreatedFields> {
    const pending =
      request.origin === 'tool' ? null : this.forgeRequests.stateOf(agent.session).request
    const seq =
      pending !== null && pending.from === (request.from ?? null) ? pending.seq : undefined
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    const host = this.hostFor(policy)
    if (seq !== undefined) {
      const existing = await this.findForgeTask(host, cwd, agent.session.id, seq, signal)
      if (existing !== undefined) return this.enterTask(agent, existing, signal)
    }
    const name = request.name ?? generatedWorktreeName(this.config.namePrefix, agent.session.id)
    const created = await createJjWorkspace(host, {
      cwd,
      name,
      ...(request.from === undefined ? {} : { from: request.from }),
      poolDirectory: this.config.workspaceDirectory,
      signal,
      ...(onPhase === undefined ? {} : { onPhase }),
    })
    const record = jjTaskRecord(created, agent.session.id, request.origin ?? 'ui', seq)
    try {
      await this.appendRecord(created, record, policy, signal)
    } catch (error) {
      throw new Error(
        `jj workspace ${created.workspace} and bookmark ${created.bookmark} were created at ${created.path}, but their task record could not be written. ${messageOf(error)}`,
        { cause: error },
      )
    }
    return this.enterTask(agent, record, signal)
  }

  private async enterTask(
    agent: Agent,
    record: JjTaskRecord,
    signal: AbortSignal,
  ): Promise<CreatedWorktree & JjCreatedFields> {
    signal.throwIfAborted()
    let path = this.ctx.workingDirectory.get(agent.session)
    if (path !== record.path) {
      try {
        path = await this.ctx.workingDirectory.set(agent, record.path, signal)
      } catch (error) {
        throw new Error(
          `jj workspace ${record.workspace} and bookmark ${record.bookmark} were created at ${record.path}, but the session directory could not be changed. ${messageOf(error)}`,
          { cause: error },
        )
      }
    }
    return {
      path,
      branch: record.bookmark,
      baseCommit: record.baseCommit,
      repositoryRoot: record.projectRoot,
      vcs: 'jj',
      workspace: record.workspace,
      bookmark: record.bookmark,
      baseChange: record.baseChange,
      changeId: record.changeId,
    }
  }

  private async appendRecord(
    created: CreatedJjWorkspace,
    record: JjTaskRecord,
    policy: SandboxExecutionPolicy,
    signal: AbortSignal,
  ): Promise<void> {
    await appendTaskRecord(
      this.ctx,
      this.config,
      policy,
      created.repositoryRoot,
      join(created.poolPath, TASK_RECORD_FILE),
      serializeTaskRecord(record),
      signal,
    )
  }

  /** Watch tool results and turn ends so delegated workers' writes reach their own workspace. */
  private watchWorkerWrites(): void {
    this.ctx.on('tools/post-execute', createPostExecute(this.snapshots))
    this.ctx.on('agent/turn-stopping', async ({ signal }) => {
      await this.snapshots.flushDirty(signal)
    })
    this.ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.snapshots.resetTurn(agent.id)
    })
    this.ctx.on('agent/disposed', ({ agent }) => {
      this.snapshots.retire(agent.id)
      void this.snapshots.flushDirty()
    })
  }

  /** Bind the snapshotter to this host: the agent's directory, its workspace root, and a warn-only jj run. */
  private snapshotHost(): SnapshotHost {
    return {
      logicalCwd: (agent) => this.ctx.workingDirectory.get(agent.session),
      workspaceRoot: (cwd, signal) =>
        findJjWorkspaceRoot(
          async (path) => this.ctx.fs.lstat(path, undefined, signal),
          cwd,
          signal,
        ),
      snapshot: async (session, root, signal) => {
        const policy = this.ctx.sandboxPolicy.resolve({ session })
        await runJj(this.ctx, this.config, policy, root, ['util', 'snapshot'], signal)
      },
      warn: (error) => {
        this.ctx.logger.warn(`jj-workspace: worker snapshot skipped; ${messageOf(error)}`)
      },
    }
  }

  private hostFor(policy: SandboxExecutionPolicy): JjWorkspaceHost {
    return {
      run: async (cwd, args, signal) => runJj(this.ctx, this.config, policy, cwd, args, signal),
      exists: async (path, signal) =>
        (await this.ctx.fs.lstat(path, undefined, signal)) !== undefined,
      prepare: async (projectRoot, poolPath, destination, signal) =>
        prepareJjDirectory(
          this.ctx,
          this.config,
          policy,
          projectRoot,
          poolPath,
          destination,
          signal,
        ),
    }
  }

  private probe(signal?: AbortSignal): VcsProbe {
    return {
      lstat: async (path) => {
        const info = await this.ctx.fs.lstat(path, undefined, signal)
        return info === undefined ? undefined : { type: info.type }
      },
    }
  }

  private async isJjRoot(path: string, signal?: AbortSignal): Promise<boolean> {
    const info = await this.ctx.fs.lstat(join(path, '.jj'), undefined, signal)
    return info?.type === 'directory'
  }
}

/** Decide whether the Session's policy can write the project pool and shared jj repository. */
function jjBlocker(policy: SandboxExecutionPolicy, projectRoot: string): JjStatus['blocker'] {
  if (policy.mode === 'read-only') return 'read-only'
  if (policy.mode === 'danger-full-access') return null
  return workspaceWritableRoots(policy).some((root) => isWithin(root, projectRoot))
    ? null
    : 'outside-writable-root'
}

/** The text of a failure. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
