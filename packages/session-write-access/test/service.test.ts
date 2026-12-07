// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionLogOffset,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { isRecord } from '../src/channel.js'
import { Config } from '../src/config.js'
import { SessionWriteAccessPolicy } from '../src/service.js'

class MemoryTable<V> {
  readonly map = new Map<string, V>()

  get(key: string): V | undefined {
    return this.map.get(key)
  }

  async put(key: string, value: V): Promise<void> {
    this.map.set(key, value)
  }

  async delete(key: string): Promise<boolean> {
    return this.map.delete(key)
  }

  entries(): IterableIterator<[string, V]> {
    return this.map.entries()
  }
}

/** The smallest storage-domain facility the policy needs. */
function fakeStorageFacility() {
  const tables = new Map<string, MemoryTable<Record<string, unknown>>>()
  const specTables = new Map<string, string[]>()
  const domain = {
    name: 'session-write-access',
    tables,
    table(name: string) {
      let table = tables.get(name)
      if (table === undefined) {
        table = new MemoryTable<Record<string, unknown>>()
        tables.set(name, table)
      }
      return table
    },
    async close() {},
  }
  return {
    get: () => undefined,
    tables,
    open: async (spec: DomainSpec) => {
      specTables.set(spec.name, Object.keys(spec.tables))
      return domain
    },
  }
}

function fakeSessionQuery(headers: Map<string, Record<string, unknown>>) {
  return {
    observeSession: async (id: string) => {
      const header = headers.get(id)
      if (header === undefined) throw new Error('not found')
      return { header, events: [] }
    },
  }
}

/** A real detached `Session` carrying exactly the header the fixture states - the SDK-advertised constructor instead of an `as never` payload. */
function fakeSession(
  id: string,
  header?: { cwd?: string; parentSession?: string; origin?: 'subagent'; isSeeded?: boolean },
): Session {
  const base: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 0,
    isSeeded: header?.isSeeded === true,
    ...(header?.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header?.parentSession === undefined
      ? {}
      : { parentSession: SessionId(header.parentSession) }),
    ...(header?.origin === undefined ? {} : { origin: header.origin }),
  }
  return header?.isSeeded === true
    ? Session.create(SessionId(id), [], base, SessionLogOffset(0))
    : Session.create(SessionId(id), undefined, base)
}

/** The `Agent` surface the dispatched events demand; only `session` is read. */
function fakeAgent(session: Session, ctx: Context): Agent {
  return {
    id: session.id,
    options: {},
    session,
    model: { current: () => undefined, select: () => undefined },
    inbox: {
      nextTurn: [],
      nextStep: [],
      clear: () => {},
      append: () => {},
      prepend: () => {},
      replace: () => false,
      remove: () => false,
      splice: () => [],
    },
    status: 'idle',
    ctx,
    cancel: () => {},
    whenIdle: async () => {},
    runMaintenance: (task) => task(new AbortController().signal),
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
  }
}

/** Placeholder assignment for a variable that a Promise executor fills in. */
const noop: () => void = () => {}

/** Dispatch one `agent/pre-step` waterfall with the loop's default admission. */
function preStep(ctx: Context, sessionId: string) {
  return ctx.waterfall(
    'agent/pre-step',
    {
      agent: fakeAgent(fakeSession(sessionId), ctx),
      messages: [],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: { provider: 'p', model: 'm' },
    },
    async () => ({ kind: 'enter' as const, messages: [] }),
  )
}

async function mount(options: {
  workspace: string
  workspaceRoot?: string | null
  protectedRoots?: string[]
  headers?: Map<string, Record<string, unknown>>
  reject?: number
  approval?: { request: (req: Record<string, unknown>) => Promise<string> }
  sessionQuery?: {
    observeSession: (id: string) => Promise<{ header: Record<string, unknown>; events: unknown[] }>
  }
  directories?: (session: Session) => string
}) {
  const ctx = new Context()
  const storage = fakeStorageFacility()
  const sessions = options.headers ?? new Map<string, Record<string, unknown>>()
  const routes: {
    kind: string
    path: string
    handler(req: unknown, res: unknown): Promise<void>
  }[] = []
  const liveAgents = new Map<string, { session: Session }>()
  ctx.provide('storageDomain', storage)
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  ctx.provide('sessionQuery', options.sessionQuery ?? fakeSessionQuery(sessions))
  ctx.provide('agents', {
    list: () => [...liveAgents.values()],
    get: (id: string) => liveAgents.get(id),
  })
  ctx.provide('connection', { requestRejection: () => options.reject })
  ctx.provide('workingDirectory', {
    get: (session: Session) => options.directories?.(session) ?? session.header.cwd ?? '',
  })
  if (options.approval !== undefined) ctx.provide('approval', options.approval)
  ctx.provide('webServer', {
    register(route: {
      kind: string
      path: string
      handler(req: unknown, res: unknown): Promise<void>
    }) {
      routes.push(route)
      return () => {}
    },
  })
  const config = Config({
    mode: 'workspace-write',
    ...(options.workspaceRoot === null
      ? {}
      : { workspaceRoot: options.workspaceRoot ?? options.workspace }),
    additionalWritableRoots: [],
    protectedPaths: options.protectedRoots ?? [],
    protectHomeData: false,
    protectPluginCode: false,
  })
  await ctx.plugin(SessionWriteAccessPolicy, config)
  const service: unknown = ctx.get('sandboxPolicy')
  if (!(service instanceof SessionWriteAccessPolicy)) {
    throw new TypeError('sandboxPolicy was not mounted')
  }
  return { ctx, service, storage, routes, liveAgents }
}

describe('SessionWriteAccessPolicy mounting', () => {
  it('mounts as sandboxPolicy, attributes a root session, and resolves its scope', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-service-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, routes } = await mount({ workspace })
    expect(
      routes.some((route) => route.kind === 'prefix' && route.path === '/dsh-session-write-access'),
    ).toBe(true)
    const session = fakeSession('root', { cwd: workspace })
    await ctx.serial('agent/created', { agent: fakeAgent(session, ctx), source: 'startup' })
    expect(service.view('root').groupId).toBe('root')
    const before = service.resolve({ session: fakeSession('root', { cwd: workspace }) })
    expect(before.mode).toBe('workspace-write')
    expect(before.workspaceRoot).toBe(workspace)
    expect(before.additionalWritableRoots).toBeUndefined()
    await service.addDirectory('root', extra)
    const after = service.resolve({ session: fakeSession('root', { cwd: workspace }) })
    expect(after.additionalWritableRoots).toEqual([extra])
  })

  it('gives a local child the family workspace and grants, never its own cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-service-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    const childCwd = join(root, 'child-cwd')
    for (const path of [workspace, extra, childCwd]) mkdirSync(path)
    const { ctx, service } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    await ctx.serial('agent/created', {
      agent: fakeAgent(
        fakeSession('child', { cwd: childCwd, parentSession: 'root', origin: 'subagent' }),
        ctx,
      ),
      source: 'startup',
    })
    const policy = service.resolve({
      session: fakeSession('child', { cwd: childCwd, parentSession: 'root', origin: 'subagent' }),
    })
    expect(policy.workspaceRoot).toBe(workspace)
    expect(policy.additionalWritableRoots).toEqual([extra])
  })

  it('refuses to mount when the deployment workspace overlaps a protected path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-service-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const ctx = new Context()
    ctx.provide('storageDomain', fakeStorageFacility())
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
    const config = Config({
      mode: 'workspace-write',
      workspaceRoot: workspace,
      protectedPaths: [root],
      protectHomeData: false,
      protectPluginCode: false,
    })
    await expect(ctx.plugin(SessionWriteAccessPolicy, config)).rejects.toThrow(
      /overlaps protected/u,
    )
  })

  it('mounts and refuses cwd-less calls when the deployment states no fallback root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-service-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const { service } = await mount({
      workspace,
      workspaceRoot: null,
      protectedRoots: [process.cwd()],
    })
    const cwdless = fakeSession('agentless')
    expect(() => service.resolve({ session: cwdless })).toThrow(/no workspaceRoot/u)
    const stated = service.resolve({ session: fakeSession('root', { cwd: workspace }) })
    expect(stated.mode).toBe('workspace-write')
  })
})

describe('SessionWriteAccessPolicy live-child attribution', () => {
  it('waits for a slow parent lookup and never resolves the child cwd meanwhile', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-live-'))
    const workspace = join(root, 'workspace')
    const childCwd = join(root, 'child-cwd')
    mkdirSync(workspace)
    mkdirSync(childCwd)
    let releaseParent: () => void = noop
    const parentGate = new Promise<void>((resolve) => {
      releaseParent = resolve
    })
    const childSession = fakeSession('child', {
      cwd: childCwd,
      parentSession: 'root',
      origin: 'subagent',
    })
    const { ctx, service, liveAgents } = await mount({
      workspace,
      sessionQuery: {
        observeSession: async (id: string) => {
          if (id !== 'root') throw new Error('unknown session')
          await parentGate
          return { header: { cwd: workspace }, events: [] }
        },
      },
    })
    liveAgents.set('child', { session: childSession })
    expect(() => service.resolve({ session: childSession })).toThrow(
      /has no committed write-access group/u,
    )
    let settled = false
    const pending = preStep(ctx, 'child').then((decision) => {
      settled = true
      return decision
    })
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    expect(settled).toBe(false)
    releaseParent()
    expect((await pending).kind).toBe('enter')
    const policy = service.resolve({ session: childSession })
    expect(policy.workspaceRoot).toBe(workspace)
    expect(policy.workspaceRoot).not.toBe(childCwd)
  })

  it('rejects the step and keeps refusing resolve when attribution fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-live-'))
    const workspace = join(root, 'workspace')
    const childCwd = join(root, 'child-cwd')
    mkdirSync(workspace)
    mkdirSync(childCwd)
    const childSession = fakeSession('child', {
      cwd: childCwd,
      parentSession: 'missing',
      origin: 'subagent',
    })
    const { ctx, service, liveAgents } = await mount({
      workspace,
      sessionQuery: {
        observeSession: async () => {
          throw new Error('session not found')
        },
      },
    })
    liveAgents.set('child', { session: childSession })
    expect((await preStep(ctx, 'child')).kind).toBe('reject')
    expect(() => service.resolve({ session: childSession })).toThrow(
      /has no committed write-access group/u,
    )
  })
})

describe('SessionWriteAccessPolicy fork integration', () => {
  it('holds a seeded creation during the host Fork, then inherits the click-time grants', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, liveAgents } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)

    let during: unknown
    ctx.provide('sessionController', {
      fork: async () => {
        const child = fakeSession('forked', { cwd: workspace, isSeeded: true })
        liveAgents.set('forked', { session: child })
        await ctx.serial('agent/created', { agent: fakeAgent(child, ctx), source: 'startup' })
        during = await preStep(ctx, 'forked')
        return { sessionId: 'forked' }
      },
    })
    const created = await service.forkSession('root')
    expect(created.sessionId).toBe('forked')
    expect(during).toEqual({ kind: 'reject' })
    expect(service.view('forked').grants.map((grant) => grant.path)).toEqual([extra])
    expect((await preStep(ctx, 'forked')).kind).toBe('enter')
  })

  it('keeps a session created by a failed Fork safe and ungranted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    ctx.provide('sessionController', {
      fork: async () => {
        await ctx.serial('agent/created', {
          agent: fakeAgent(fakeSession('orphan', { cwd: workspace, isSeeded: true }), ctx),
          source: 'startup',
        })
        throw new Error('workspace attach failed')
      },
    })
    await expect(service.forkSession('root')).rejects.toThrow('workspace attach failed')
    expect(service.view('orphan').grants).toEqual([])
    expect(service.view('root').grants.map((grant) => grant.path)).toEqual([extra])
    expect(service.view('root').forks[0]?.stage).toBe('failed')
  })
})

describe('SessionWriteAccessPolicy fork partial commit', () => {
  it('returns success when a failed final marker left the inherited grants durably applied', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, storage, liveAgents } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    const forks = storage.tables.get('forks')
    if (forks === undefined) throw new Error('forks table is missing')
    const put = forks.put.bind(forks)
    let failMarker = true
    forks.put = async (key, value) => {
      if (value.stage === 'committed' && failMarker) {
        failMarker = false
        throw new Error('marker write failed')
      }
      return put(key, value)
    }
    ctx.provide('sessionController', {
      fork: async () => {
        const child = fakeSession('forked', { cwd: workspace, isSeeded: true })
        liveAgents.set('forked', { session: child })
        await ctx.serial('agent/created', { agent: fakeAgent(child, ctx), source: 'startup' })
        return { sessionId: 'forked' }
      },
    })
    const created = await service.forkSession('root')
    expect(created.sessionId).toBe('forked')
    expect(service.view('forked').grants.map((grant) => grant.path)).toEqual([extra])
    const record = [...service.view('root').forks][0]
    expect(record?.stage).toBe('committed')
  })
})

/** One incoming channel request whose body is the given (optional) payload. */
function fakeRequest(body?: unknown) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield payload
    },
  }
}

/** One channel response captured in memory. */
function fakeResponse() {
  const state = {
    status: 0,
    body: '',
    headers: {} as Record<string, string>,
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status
      if (headers !== undefined) state.headers = headers
    },
    end(body?: string) {
      state.body = body ?? ''
    },
  }
  return state
}

describe('write-scope route admission', () => {
  it('rejects a request without an admitted peer before reading the body', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-route-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const { routes } = await mount({ workspace, reject: 401 })
    const route = routes.find((candidate) => candidate.path === '/dsh-session-write-access')
    if (route === undefined) throw new Error('write-scope route is not registered')
    const response = fakeResponse()
    await route.handler(fakeRequest({ method: 'add', sessionId: 'root', path: '/tmp' }), response)
    expect(response.status).toBe(401)
    expect(response.body).toBe('unauthorized')
  })

  it('serves state for an admitted session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-route-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const { ctx, liveAgents, routes } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    liveAgents.set('root', { session: fakeSession('root', { cwd: workspace }) })
    const route = routes.find((candidate) => candidate.path === '/dsh-session-write-access')
    if (route === undefined) throw new Error('write-scope route is not registered')
    const response = fakeResponse()
    await route.handler(fakeRequest({ method: 'state', sessionId: 'root' }), response)
    expect(response.status).toBe(200)
    const envelope: unknown = JSON.parse(response.body)
    if (!isRecord(envelope)) throw new Error('state response is not an object')
    const value = isRecord(envelope.value) ? envelope.value : undefined
    expect(envelope.ok).toBe(true)
    expect(value?.groupId).toBe('root')
  })
})

describe('SessionWriteAccessPolicy fork intent and host failure', () => {
  it('persists the target intent before retrying after the first intent write fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, storage, liveAgents } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    const forks = storage.tables.get('forks')
    if (forks === undefined) throw new Error('forks table is missing')
    const put = forks.put.bind(forks)
    let failIntent = true
    forks.put = async (key, value) => {
      if (value.stage === 'committing' && failIntent) {
        failIntent = false
        throw new Error('intent write failed')
      }
      return put(key, value)
    }
    ctx.provide('sessionController', {
      fork: async () => {
        const child = fakeSession('forked', { cwd: workspace, isSeeded: true })
        liveAgents.set('forked', { session: child })
        await ctx.serial('agent/created', { agent: fakeAgent(child, ctx), source: 'startup' })
        return { sessionId: 'forked' }
      },
    })
    const created = await service.forkSession('root')
    expect(created.sessionId).toBe('forked')
    const record = service.view('root').forks[0]
    expect(record?.stage).toBe('committed')
    expect(record?.targetSessionId).toBe('forked')
    expect(service.view('forked').grants.map((grant) => grant.path)).toEqual([extra])
  })

  it('does not inherit when the host Fork fails after creating the session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, liveAgents } = await mount({ workspace })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    ctx.provide('sessionController', {
      fork: async () => {
        const child = fakeSession('forked', { cwd: workspace, isSeeded: true })
        liveAgents.set('forked', { session: child })
        await ctx.serial('agent/created', { agent: fakeAgent(child, ctx), source: 'startup' })
        throw Object.assign(new Error('workspace attach failed'), {
          details: { sessionId: 'forked' },
        })
      },
    })
    await expect(service.forkSession('root')).rejects.toThrow(
      /Fork failed after creating session forked/u,
    )
    const record = service.view('root').forks[0]
    expect(record?.stage).toBe('failed')
    expect(record?.targetSessionId).toBe('forked')
    expect(service.view('forked').grants).toEqual([])
    const policy = service.resolve({ session: fakeSession('forked', { cwd: workspace }) })
    expect(policy.additionalWritableRoots).toBeUndefined()
  })

  it('reports a default-only session when cleanup cannot write membership', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, storage, liveAgents } = await mount({ workspace })
    const warnings: string[] = []
    ctx.logger.exporter({
      export(message) {
        if (message.type === 'warn') warnings.push(String(message.args[0]))
      },
    })
    ctx.logger.exporter({
      export() {
        throw new Error('exporter failed')
      },
    })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    const members = storage.tables.get('members')
    if (members === undefined) throw new Error('members table is missing')
    const put = members.put.bind(members)
    members.put = async (key, value) => {
      if (key === 'forked') throw new Error('member write failed')
      return put(key, value)
    }
    ctx.provide('sessionController', {
      fork: async () => {
        const child = fakeSession('forked', { cwd: workspace, isSeeded: true })
        liveAgents.set('forked', { session: child })
        await ctx.serial('agent/created', { agent: fakeAgent(child, ctx), source: 'startup' })
        return { sessionId: 'forked' }
      },
    })
    await expect(service.forkSession('root')).rejects.toThrow(/default workspace only/u)
    expect(warnings).toContain(
      'could not finalize the Fork target; checking the created session before cleanup',
    )
    expect(warnings).toContain(
      'could not give the Fork-created session its default workspace after cleanup; it stays unattributed',
    )
    members.put = put
    const record = service.view('root').forks[0]
    expect(record?.stage).toBe('failed')
    expect(record?.targetSessionId).toBe('forked')
    await service.ensureSession('forked')
    expect(service.view('forked').grants).toEqual([])
  })

  it('warns when failure bookkeeping and default attribution both fail', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-fork-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, storage, liveAgents } = await mount({ workspace })
    const warnings: string[] = []
    ctx.logger.exporter({
      export(message) {
        if (message.type === 'warn') warnings.push(String(message.args[0]))
      },
    })
    await ctx.serial('agent/created', {
      agent: fakeAgent(fakeSession('root', { cwd: workspace }), ctx),
      source: 'startup',
    })
    await service.addDirectory('root', extra)
    const members = storage.tables.get('members')
    if (members === undefined) throw new Error('members table is missing')
    const putMember = members.put.bind(members)
    members.put = async (key, value) => {
      if (key === 'forked') throw new Error('member write failed')
      return putMember(key, value)
    }
    const forks = storage.tables.get('forks')
    if (forks === undefined) throw new Error('forks table is missing')
    const putFork = forks.put.bind(forks)
    forks.put = async (key, value) => {
      if (value.stage === 'failed' && value.targetSessionId === 'forked') {
        throw new Error('failure marker write failed')
      }
      return putFork(key, value)
    }
    ctx.provide('sessionController', {
      fork: async () => {
        const child = fakeSession('forked', { cwd: workspace, isSeeded: true })
        liveAgents.set('forked', { session: child })
        await ctx.serial('agent/created', { agent: fakeAgent(child, ctx), source: 'startup' })
        throw Object.assign(new Error('workspace attach failed'), {
          details: { sessionId: 'forked' },
        })
      },
    })
    await expect(service.forkSession('root')).rejects.toThrow(/workspace attach failed/u)
    expect(warnings).toContain('could not mark the failed Fork target; cleanup continues')
    expect(warnings).toContain(
      'could not give the Fork-created session its default workspace; it stays unattributed',
    )
  })
})

/** Mount one attributed root session (cwd = workspace) for an approval test. */
async function rootSession(options: Parameters<typeof mount>[0]) {
  const { ctx, service, liveAgents } = await mount(options)
  const session = fakeSession('root', { cwd: options.workspace })
  liveAgents.set('root', { session })
  await ctx.serial('agent/created', { agent: fakeAgent(session, ctx), source: 'startup' })
  await service.ensureSession('root')
  return { ctx, service, session }
}

/** Ask one directory request through the seam with the given fake answer. */
function ask(
  service: SessionWriteAccessPolicy,
  ctx: Context,
  session: Session,
  request: Parameters<SessionWriteAccessPolicy['awaitApproval']>[0],
) {
  return service.awaitApproval(request, {
    toolName: 'write_access_request',
    agent: fakeAgent(session, ctx),
    callId: 'call-1' as never,
    signal: new AbortController().signal,
  })
}

describe('SessionWriteAccessPolicy blocking approval', () => {
  it('commits an allow and stops exposing the request as pending', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-approval-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    let asked: Record<string, unknown> | undefined
    const { ctx, service, session } = await rootSession({
      workspace,
      approval: {
        request: async (req) => {
          asked = req
          return 'allowed-once'
        },
      },
    })
    const result = await service.requestDirectory('root', extra, 'read generated fixtures')
    if (result.kind !== 'pending') throw new Error('expected a pending request')
    const decision = await ask(service, ctx, session, result.request)
    expect(decision).toBe('allow')
    expect(asked?.toolName).toBe('write_access_request')
    expect(String(asked?.reason)).toContain(realpathSync(extra))
    const view = service.view('root')
    expect(view.pending).toHaveLength(0)
    expect(view.grants.map((grant) => grant.path)).toContain(realpathSync(extra))
  })

  it('hides the request from the pending list while the question is open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-approval-open-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const answer: { resolve?: (outcome: string) => void } = {}
    const question = new Promise<string>((resolve) => {
      answer.resolve = resolve
    })
    const { ctx, service, session } = await rootSession({
      workspace,
      approval: { request: () => question },
    })
    const result = await service.requestDirectory('root', extra, 'read generated fixtures')
    if (result.kind !== 'pending') throw new Error('expected a pending request')
    const settled = ask(service, ctx, session, result.request)
    await Promise.resolve()
    expect(service.view('root').pending).toHaveLength(0)
    answer.resolve?.('rejected')
    expect(await settled).toBe('deny')
    expect(service.view('root').pending).toHaveLength(0)
  })

  it('records a rejection without granting anything', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-approval-deny-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, session } = await rootSession({
      workspace,
      approval: { request: async () => 'rejected' },
    })
    const result = await service.requestDirectory('root', extra, 'read generated fixtures')
    if (result.kind !== 'pending') throw new Error('expected a pending request')
    expect(await ask(service, ctx, session, result.request)).toBe('deny')
    const view = service.view('root')
    expect(view.grants.map((grant) => grant.path)).not.toContain(realpathSync(extra))
    expect(view.pending).toHaveLength(0)
  })

  it('leaves a withdrawn question pending', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-approval-cancel-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, session } = await rootSession({
      workspace,
      approval: { request: async () => 'cancelled' },
    })
    const result = await service.requestDirectory('root', extra, 'read generated fixtures')
    if (result.kind !== 'pending') throw new Error('expected a pending request')
    expect(await ask(service, ctx, session, result.request)).toBe('cancelled')
    expect(service.view('root').pending).toHaveLength(1)
  })

  it('reports unavailable and keeps the request pending without an approval channel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-swa-approval-none-'))
    const workspace = join(root, 'workspace')
    const extra = join(root, 'extra')
    mkdirSync(workspace)
    mkdirSync(extra)
    const { ctx, service, session } = await rootSession({ workspace })
    const result = await service.requestDirectory('root', extra, 'read generated fixtures')
    if (result.kind !== 'pending') throw new Error('expected a pending request')
    expect(await ask(service, ctx, session, result.request)).toBe('unavailable')
    expect(service.view('root').pending).toHaveLength(1)
  })
})

async function fireDirectory(ctx: Context, agent: Agent, directory: string): Promise<void> {
  await ctx.waterfall(
    'working-directory/access',
    { agent, path: null, signal: new AbortController().signal },
    async () => directory,
  )
}

async function mountFamily(options: { withVcs: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-swa-vcs-'))
  const workspace = join(root, 'workspace')
  const workspaceChild = join(workspace, '.agents', 'workspaces', 'w1')
  const extra = join(root, 'extra')
  const outside = mkdtempSync(join(tmpdir(), 'dsh-swa-outside-'))
  const link = join(workspace, 'link')
  mkdirSync(workspaceChild, { recursive: true })
  mkdirSync(extra)
  symlinkSync(outside, link)
  if (options.withVcs) mkdirSync(join(workspace, '.jj'))
  const current = new Map<string, string>()
  const { ctx, service } = await mount({
    workspace,
    directories: (session) => current.get(session.id) ?? session.header.cwd ?? '',
  })
  const leadSession = fakeSession('root', { cwd: workspace })
  await ctx.serial('agent/created', {
    agent: fakeAgent(leadSession, ctx),
    source: 'startup',
  })
  await service.addDirectory('root', extra)
  const childSession = fakeSession('child', {
    cwd: workspace,
    parentSession: 'root',
    origin: 'subagent',
  })
  const childAgent = fakeAgent(childSession, ctx)
  await ctx.serial('agent/created', { agent: childAgent, source: 'startup' })
  return {
    ctx,
    service,
    current,
    workspace,
    workspaceChild,
    extra,
    link,
    rootSession: leadSession,
    childSession,
    childAgent,
  }
}

describe('VCS metadata grants for subagents', () => {
  it('leaves a root session on the family ceiling without extra roots', async () => {
    const family = await mountFamily({ withVcs: true })
    const policy = family.service.resolve({ session: family.rootSession })
    expect(policy.workspaceRoot).toBe(family.workspace)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })

  it('narrows a subagent to a directory inside the ceiling', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspaceChild)
  })

  it('grants the repository metadata after the directory event, keeping existing grants', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspaceChild)
    expect(policy.additionalWritableRoots).toContain(join(family.workspace, '.jj'))
    expect(policy.additionalWritableRoots).toContain(family.extra)
  })

  it('releases the metadata grant when the subagent returns to the ceiling', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    family.current.set('child', family.workspace)
    await fireDirectory(family.ctx, family.childAgent, family.workspace)
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspace)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })

  it('grants nothing when the ceiling holds no VCS metadata', async () => {
    const family = await mountFamily({ withVcs: false })
    family.current.set('child', family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspaceChild)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })

  it('keeps the metadata grant after a repeated directory event', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    const policy = family.service.resolve({ session: family.childSession })
    expect(
      policy.additionalWritableRoots?.filter((root) => root === join(family.workspace, '.jj')),
    ).toHaveLength(1)
  })

  it('keeps a root session on the ceiling after a directory event', async () => {
    const family = await mountFamily({ withVcs: true })
    await fireDirectory(
      family.ctx,
      fakeAgent(family.rootSession, family.ctx),
      family.workspaceChild,
    )
    const policy = family.service.resolve({ session: family.rootSession })
    expect(policy.workspaceRoot).toBe(family.workspace)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })

  it('releases the metadata grant when the agent is disposed', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.workspaceChild)
    await fireDirectory(family.ctx, family.childAgent, family.workspaceChild)
    expect(family.service.resolve({ session: family.childSession }).workspaceRoot).toBe(
      family.workspaceChild,
    )
    await family.ctx.serial('agent/disposed', { agent: family.childAgent })
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspace)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })

  it('never widens through a symlinked directory', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.link)
    await fireDirectory(family.ctx, family.childAgent, family.link)
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspace)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })

  it('keeps the ceiling until a directory event admits the directory', async () => {
    const family = await mountFamily({ withVcs: true })
    family.current.set('child', family.workspaceChild)
    const policy = family.service.resolve({ session: family.childSession })
    expect(policy.workspaceRoot).toBe(family.workspace)
    expect(policy.additionalWritableRoots).toEqual([family.extra])
  })
})
