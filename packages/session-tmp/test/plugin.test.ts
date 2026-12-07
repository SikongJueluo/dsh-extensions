// @vitest-environment node
/**
 * Behavior contracts of the session-tmp contributor: what it contributes, when it degrades, and where
 * its mount lands in the composited argv.
 * @module dsh-session-tmp/plugin.test
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { BwrapCompositorProvider, Config as CompositorConfig } from 'dsh-bwrap-compositor'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  Config,
  DEFAULT_SCRATCH_ROOT,
  scratchDirName,
  sessionTmpContributor,
} from '../src/index.js'
import type { ContributorDeps } from '../src/index.js'

/** Build a real detached Session whose header states exactly these fields. */
function fakeSession(
  id: string,
  header?: { origin?: 'subagent'; parentSession?: string },
): Session {
  const base: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 0,
    isSeeded: false,
    ...(header?.origin === undefined ? {} : { origin: header.origin }),
    ...(header?.parentSession === undefined
      ? {}
      : { parentSession: SessionId(header.parentSession) }),
  }
  return Session.create(SessionId(id), undefined, base)
}

/** Deps over a fixed session set, recording every warning and writable-root registration. */
function depsAmong(
  sessions: readonly Session[],
  trusted = false,
): ContributorDeps & {
  warnings: string[]
  registrations: { session: Session; directory: string }[]
} {
  const byId = new Map(sessions.map((session) => [String(session.id), session]))
  const warnings: string[] = []
  const registrations: { session: Session; directory: string }[] = []
  return {
    session: (id) => byId.get(String(id)),
    warn: (message) => {
      warnings.push(message)
    },
    register: (session, directory) => {
      registrations.push({ session, directory })
      return () => undefined
    },
    rootTrusted: () => trusted,
    warnings,
    registrations,
  }
}

const workspaceWrite = (sessionId?: string): SandboxPolicy => ({
  mode: 'workspace-write',
  workspaceRoot: '/ws',
  ...(sessionId === undefined ? {} : { sessionId: SessionId(sessionId) }),
})

const readOnly = (): SandboxPolicy => ({ mode: 'read-only', workspaceRoot: '/ws' })

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-session-tmp-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('session-tmp row config', () => {
  it('defaults to enabled, the shared scratch root, and a seven-day window', () => {
    const config = Config({})
    expect(config.enabled).toBe(true)
    expect(config.root).toBe(DEFAULT_SCRATCH_ROOT)
    expect(config.retentionDays).toBe(7)
  })
})

describe('sessionTmpContributor mounts', () => {
  const rootSession = fakeSession('root-session')

  it('declares the session-tmp name and runs after the toolchain grants', () => {
    const contributor = sessionTmpContributor(depsAmong([rootSession]), Config({ root }), 'linux')
    expect(contributor.name).toBe('session-tmp')
    expect(contributor.order).toBe(200)
  })

  it('binds the root session directory over /tmp under workspace-write', () => {
    const contributor = sessionTmpContributor(depsAmong([rootSession]), Config({ root }), 'linux')
    const mounts = contributor.mounts({
      policy: workspaceWrite('root-session'),
      session: rootSession,
      runner: 'bwrap',
    })
    expect(mounts).toEqual([{ source: join(root, scratchDirName('root-session')), target: '/tmp' }])
    expect(statSync(join(root, scratchDirName('root-session'))).mode & 0o777).toBe(0o700)
  })

  it('puts a subagent in the same directory as its root session', () => {
    const child = fakeSession('child-session', {
      origin: 'subagent',
      parentSession: 'root-session',
    })
    const deps = depsAmong([rootSession, child])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'linux')
    const mounts = contributor.mounts({
      policy: workspaceWrite('child-session'),
      session: child,
      runner: 'bwrap',
    })
    expect(mounts).toEqual([{ source: join(root, scratchDirName('root-session')), target: '/tmp' }])
  })

  it('contributes nothing outside workspace-write', () => {
    const contributor = sessionTmpContributor(depsAmong([rootSession]), Config({ root }), 'linux')
    expect(
      contributor.mounts({ policy: readOnly(), session: rootSession, runner: 'bwrap' }),
    ).toEqual([])
  })

  it('contributes nothing without a calling session', () => {
    const contributor = sessionTmpContributor(depsAmong([rootSession]), Config({ root }), 'linux')
    expect(
      contributor.mounts({ policy: workspaceWrite(), session: undefined, runner: 'bwrap' }),
    ).toEqual([])
  })

  it('contributes nothing when the row is disabled', () => {
    const contributor = sessionTmpContributor(
      depsAmong([rootSession]),
      Config({ root, enabled: false }),
      'linux',
    )
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'bwrap',
      }),
    ).toEqual([])
  })

  it('degrades instead of refusing on a non-Linux host, warning once', () => {
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'darwin')
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'bwrap',
      }),
    ).toEqual([])
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'bwrap',
      }),
    ).toEqual([])
    expect(deps.warnings).toHaveLength(1)
    expect(deps.warnings[0]).toContain('Linux bwrap backend')
  })

  it('degrades when the compositor selects a runner other than bwrap', () => {
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'linux')
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'landlock-run',
      }),
    ).toEqual([])
    expect(deps.warnings).toHaveLength(1)
    expect(deps.warnings[0]).toContain('not the stock bwrap backend')
  })

  it('degrades instead of refusing when the scratch root is unusable', () => {
    const notADirectory = join(root, 'not-a-directory')
    writeFileSync(notADirectory, '')
    const config = Config({ root: notADirectory })
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, config, 'linux')
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'bwrap',
      }),
    ).toEqual([])
    expect(deps.warnings).toHaveLength(1)
  })
})

describe('sessionTmpContributor with a taken session path', () => {
  const rootSession = fakeSession('root-session')

  it('moves a foreign file aside and still binds the recreated directory', () => {
    const dir = join(root, scratchDirName('root-session'))
    writeFileSync(dir, 'not yours')
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'linux')
    const mounts = contributor.mounts({
      policy: workspaceWrite('root-session'),
      session: rootSession,
      runner: 'bwrap',
    })
    expect(mounts).toEqual([{ source: dir, target: '/tmp' }])
    expect(statSync(dir).isDirectory()).toBe(true)
    const aside = readdirSync(root).filter((name) =>
      name.startsWith(`${scratchDirName('root-session')}.occupied-`),
    )
    expect(aside).toHaveLength(1)
    expect(readFileSync(join(root, aside[0] ?? ''), 'utf8')).toBe('not yours')
    expect(deps.warnings.some((message) => message.includes('was occupied'))).toBe(true)
  })
})

describe('sessionTmpContributor degradation state', () => {
  const rootSession = fakeSession('root-session')

  it('clears a degraded state on the same instance once the root works again', () => {
    const blocked = join(root, 'blocked')
    writeFileSync(blocked, 'not a directory')
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(
      deps,
      Config({ root: join(blocked, 'scratch') }),
      'linux',
    )
    const policy = workspaceWrite('root-session')
    expect(contributor.mounts({ policy, session: rootSession, runner: 'bwrap' })).toEqual([])
    expect(contributor.isDegraded()).toBe(true)
    rmSync(blocked, { force: true })
    expect(contributor.mounts({ policy, session: rootSession, runner: 'bwrap' })).toHaveLength(1)
    expect(contributor.isDegraded()).toBe(false)
  })
})

describe('sessionTmpContributor with an occupied root', () => {
  const rootSession = fakeSession('root-session')

  it('moves an occupied root aside once this process validated it', () => {
    const occupiedRoot = join(root, 'scratch')
    writeFileSync(occupiedRoot, 'root was a file')
    const deps = depsAmong([rootSession], true)
    const contributor = sessionTmpContributor(deps, Config({ root: occupiedRoot }), 'linux')
    const mounts = contributor.mounts({
      policy: workspaceWrite('root-session'),
      session: rootSession,
      runner: 'bwrap',
    })
    expect(mounts).toEqual([
      { source: join(occupiedRoot, scratchDirName('root-session')), target: '/tmp' },
    ])
    expect(statSync(occupiedRoot).isDirectory()).toBe(true)
    const aside = readdirSync(root).filter((name) => name.startsWith('scratch.occupied-'))
    expect(aside).toHaveLength(1)
    expect(readFileSync(join(root, aside[0] ?? ''), 'utf8')).toBe('root was a file')
  })

  it('refuses an occupied root before it was ever validated', () => {
    const occupiedRoot = join(root, 'scratch')
    writeFileSync(occupiedRoot, 'root was a file')
    const deps = depsAmong([rootSession], false)
    const contributor = sessionTmpContributor(deps, Config({ root: occupiedRoot }), 'linux')
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'bwrap',
      }),
    ).toEqual([])
    expect(readFileSync(occupiedRoot, 'utf8')).toBe('root was a file')
    expect(deps.warnings[0]).toContain('is not a directory')
  })
})

describe('sessionTmpContributor writable-root registration', () => {
  const rootSession = fakeSession('root-session')

  it('registers the canonical session directory in preflight under workspace-write', () => {
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'linux')
    contributor.preflight?.({ policy: workspaceWrite('root-session'), session: rootSession })
    expect(deps.registrations).toHaveLength(1)
    expect(deps.registrations[0]?.directory).toBe(join(root, scratchDirName('root-session')))
    contributor.preflight?.({ policy: workspaceWrite('root-session'), session: rootSession })
    expect(deps.registrations).toHaveLength(1)
  })

  it('never registers a read-only session', () => {
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'linux')
    contributor.preflight?.({ policy: readOnly(), session: rootSession })
    expect(deps.registrations).toEqual([])
  })

  it('recreates a deleted session directory before the provider validates it', () => {
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root }), 'linux')
    const dir = join(root, scratchDirName('root-session'))
    contributor.ensureSession(rootSession)
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
    contributor.preflight?.({ policy: workspaceWrite('root-session'), session: rootSession })
    expect(statSync(dir).isDirectory()).toBe(true)
  })

  it('degrades instead of reporting a relative source when the root is relative', () => {
    const deps = depsAmong([rootSession])
    const contributor = sessionTmpContributor(deps, Config({ root: 'relative-root' }), 'linux')
    expect(
      contributor.mounts({
        policy: workspaceWrite('root-session'),
        session: rootSession,
        runner: 'bwrap',
      }),
    ).toEqual([])
    expect(deps.warnings[0]).toContain('not absolute')
  })
})

describe('sessionTmpContributor through the compositor', () => {
  const rootSession = fakeSession('root-session')

  /** A compositor whose agent lookup resolves the fake session. */
  function makeProvider(): BwrapCompositorProvider {
    const ctx = new Context()
    const provider = new BwrapCompositorProvider(ctx, CompositorConfig({}))
    provider.internals.platform = 'linux'
    provider.internals.probeBwrap = () => true
    const agents = { get: () => ({ session: rootSession }) } as unknown as AgentRegistry
    const scope = ctx as unknown as {
      provide(name: string): unknown
      set(name: string, value: unknown): void
    }
    scope.provide('agents')
    scope.set('agents', agents)
    return provider
  }

  it('splices the /tmp bind after the order-100 grant and before the separator', async () => {
    const provider = makeProvider()
    provider.mounts.contribute({
      name: 'cache-grant',
      order: 100,
      mounts: () => [{ source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }],
    })
    provider.mounts.contribute(
      sessionTmpContributor(depsAmong([rootSession]), Config({ root }), 'linux'),
    )
    const { argv } = await provider.confine(['true'], workspaceWrite('root-session'))
    const separator = argv.indexOf('--')
    const cache = argv.indexOf('/home/u/.cache/uv')
    const scratch = argv.indexOf(join(root, scratchDirName('root-session')))
    expect(cache).toBeGreaterThan(0)
    expect(scratch).toBeGreaterThan(cache)
    expect(scratch).toBeLessThan(separator)
    expect(argv.slice(scratch - 1, scratch + 2)).toEqual([
      '--bind',
      join(root, scratchDirName('root-session')),
      '/tmp',
    ])
    expect(argv[separator + 1]).toBe('true')
  })
})
