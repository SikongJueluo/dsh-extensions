// @vitest-environment node
/**
 * Behavior contracts of root-session resolution and scratch-directory mechanics.
 * @module dsh-session-tmp/scratch.test
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SCRATCH_ROOT,
  ensureScratchRoot,
  scratchDirName,
  sessionScratchDir,
  sweepScratch,
} from '../src/scratch.js'
import { rootSessionOf, type SessionLookup } from '../src/sessions.js'

const DAY_MS = 86_400_000
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0)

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

/** Resolve sessions from a fixed set and record every requested id. */
function lookupAmong(sessions: readonly Session[], calls: string[] = []): SessionLookup {
  const byId = new Map(sessions.map((session) => [String(session.id), session]))
  return (id) => {
    calls.push(String(id))
    return byId.get(String(id))
  }
}

const modeOf = (path: string): number => statSync(path).mode & 0o777

describe('rootSessionOf', () => {
  it('returns the top-level session for a subagent chain', () => {
    const root = fakeSession('root')
    const child = fakeSession('child', { origin: 'subagent', parentSession: 'root' })
    expect(rootSessionOf(child, lookupAmong([root, child]))).toBe(root)
  })

  it('walks more than one level up', () => {
    const root = fakeSession('root')
    const child = fakeSession('child', { origin: 'subagent', parentSession: 'root' })
    const leaf = fakeSession('leaf', { origin: 'subagent', parentSession: 'child' })
    expect(rootSessionOf(leaf, lookupAmong([root, child, leaf]))).toBe(root)
  })

  it('returns a top-level session itself', () => {
    const root = fakeSession('root')
    expect(rootSessionOf(root, lookupAmong([root]))).toBe(root)
  })

  it('returns the session itself when parentSession is set without subagent origin', () => {
    const fork = fakeSession('fork', { parentSession: 'source' })
    expect(rootSessionOf(fork, lookupAmong([fork]))).toBe(fork)
  })

  it('stops at the last resolved session when a parent is missing', () => {
    const child = fakeSession('child', { origin: 'subagent', parentSession: 'root' })
    const leaf = fakeSession('leaf', { origin: 'subagent', parentSession: 'child' })
    const calls: string[] = []
    expect(rootSessionOf(leaf, lookupAmong([child], calls))).toBe(child)
    expect(calls).toEqual(['child', 'root'])
  })

  it('terminates on a cyclic chain', () => {
    const first = fakeSession('first', { origin: 'subagent', parentSession: 'second' })
    const second = fakeSession('second', { origin: 'subagent', parentSession: 'first' })
    const calls: string[] = []
    expect(rootSessionOf(first, lookupAmong([first, second], calls))).toBe(second)
    expect(calls).toEqual(['second'])
  })
})

describe('scratchDirName', () => {
  it('is stable for the same session id', () => {
    expect(scratchDirName('root-a')).toBe('session-0a16c2d64ed8')
    expect(scratchDirName('root-a')).toBe('session-0a16c2d64ed8')
  })

  it('matches the session-<12 hex> shape', () => {
    expect(scratchDirName('root-a')).toMatch(/^session-[0-9a-f]{12}$/u)
    expect(scratchDirName('session-1')).toMatch(/^session-[0-9a-f]{12}$/u)
  })

  it('differs for different session ids', () => {
    expect(scratchDirName('root-a')).toBe('session-0a16c2d64ed8')
    expect(scratchDirName('root-b')).toBe('session-235049db6709')
  })
})

describe('DEFAULT_SCRATCH_ROOT', () => {
  it('lives outside /tmp so bash can still resolve it', () => {
    expect(basename(DEFAULT_SCRATCH_ROOT)).toBe('scratch')
    expect(DEFAULT_SCRATCH_ROOT.startsWith('/tmp/')).toBe(false)
  })
})

describe('ensureScratchRoot', () => {
  let temp: string

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'dsh-session-tmp-ensure-'))
  })

  afterEach(() => {
    rmSync(temp, { recursive: true, force: true })
  })

  it('creates a missing root as an owner-only directory', () => {
    const root = join(temp, 'scratch')
    ensureScratchRoot(root)
    expect(statSync(root).isDirectory()).toBe(true)
    expect(modeOf(root)).toBe(0o700)
  })

  it('accepts an existing directory owned by the current user', () => {
    const root = join(temp, 'scratch')
    mkdirSync(root, { mode: 0o700 })
    expect(() => ensureScratchRoot(root)).not.toThrow()
    expect(modeOf(root)).toBe(0o700)
  })

  it('rejects a root that is a regular file', () => {
    const root = join(temp, 'scratch')
    writeFileSync(root, 'not a directory')
    expect(() => ensureScratchRoot(root)).toThrow(/is not a directory/u)
  })

  it('refuses a root that is not already 0700', () => {
    const root = join(temp, 'scratch')
    mkdirSync(root, { mode: 0o700 })
    chmodSync(root, 0o777)
    expect(() => ensureScratchRoot(root)).toThrow(/must already be mode 0700/u)
    expect(modeOf(root)).toBe(0o777)
  })
})

describe('sessionScratchDir', () => {
  let temp: string

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'dsh-session-tmp-dir-'))
  })

  afterEach(() => {
    rmSync(temp, { recursive: true, force: true })
  })

  it('materializes the hashed directory below the root with mode 0700', () => {
    const root = join(temp, 'scratch')
    const dir = sessionScratchDir(root, 'root-a')
    expect(dir).toBe(join(root, 'session-0a16c2d64ed8'))
    expect(statSync(dir).isDirectory()).toBe(true)
    expect(modeOf(dir)).toBe(0o700)
    expect(modeOf(root)).toBe(0o700)
    expect(sessionScratchDir(root, 'root-a')).toBe(dir)
  })
})

describe('sessionScratchDir with a taken path', () => {
  let root: string

  beforeEach(() => {
    root = join(mkdtempSync(join(tmpdir(), 'dsh-session-tmp-taken-')), 'scratch')
  })

  afterEach(() => {
    rmSync(dirname(root), { recursive: true, force: true })
  })

  it('moves a foreign file aside and recreates the directory', () => {
    ensureScratchRoot(root)
    const dir = join(root, scratchDirName('root-a'))
    writeFileSync(dir, 'occupied')
    const notices: string[] = []
    expect(
      sessionScratchDir(root, 'root-a', {
        onQuarantine: (from) => {
          notices.push(from)
        },
      }),
    ).toBe(dir)
    expect(statSync(dir).isDirectory()).toBe(true)
    const aside = readdirSync(root).filter((name) => name.includes('.occupied-'))
    expect(aside).toHaveLength(1)
    expect(readFileSync(join(root, aside[0] ?? ''), 'utf8')).toBe('occupied')
    expect(notices).toEqual([dir])
  })

  it('keeps every quarantined object when the path is taken twice', () => {
    ensureScratchRoot(root)
    const dir = join(root, scratchDirName('root-c'))
    writeFileSync(dir, 'first')
    sessionScratchDir(root, 'root-c')
    rmSync(dir, { recursive: true, force: true })
    writeFileSync(dir, 'second')
    sessionScratchDir(root, 'root-c')
    const aside = readdirSync(root)
      .filter((name) => name.includes('.occupied-'))
      .toSorted()
    expect(aside).toHaveLength(2)
    const contents = aside.map((name) => readFileSync(join(root, name), 'utf8')).toSorted()
    expect(contents).toEqual(['first', 'second'])
  })

  it('moves a foreign symlink aside without touching its target', () => {
    ensureScratchRoot(root)
    const dir = join(root, scratchDirName('root-b'))
    const target = join(root, 'outside-target.txt')
    writeFileSync(target, 'keep me')
    symlinkSync(target, dir)
    sessionScratchDir(root, 'root-b')
    expect(statSync(dir).isDirectory()).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('keep me')
  })
})

describe('sweepScratch', () => {
  let temp: string
  let root: string
  const stale = 'session-0123456789ab'
  const fresh = 'session-ba9876543210'
  const backup = 'session-backup'
  const shortName = 'session-abc'
  const shapedFile = 'session-aaaaaaaaaaaa'
  const notes = 'notes.txt'
  const link = 'session-ffffffffffff'
  const oldSeconds = (NOW - 8 * DAY_MS) / 1000

  const entry = (name: string): string => join(root, name)

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'dsh-session-tmp-sweep-'))
    root = join(temp, 'scratch')
    mkdirSync(root, { mode: 0o700 })
    for (const name of [stale, fresh, backup, shortName]) mkdirSync(entry(name), { mode: 0o700 })
    writeFileSync(entry(shapedFile), 'stale but not a directory')
    writeFileSync(entry(notes), 'unrelated')
    mkdirSync(join(temp, 'target'), { mode: 0o700 })
    symlinkSync(join(temp, 'target'), entry(link))
    for (const name of [stale, backup, shortName, shapedFile, notes]) {
      utimesSync(entry(name), oldSeconds, oldSeconds)
    }
  })

  afterEach(() => {
    rmSync(temp, { recursive: true, force: true })
  })

  it('removes only expired session-<12 hex> directories', () => {
    expect(sweepScratch(root, 7, NOW)).toEqual([stale])
    expect(existsSync(entry(stale))).toBe(false)
    for (const name of [fresh, backup, shortName, shapedFile, notes, link]) {
      expect(() => lstatSync(entry(name))).not.toThrow()
    }
    expect(lstatSync(join(temp, 'target')).isDirectory()).toBe(true)
  })

  it('returns an empty list when the root does not exist', () => {
    expect(sweepScratch(join(temp, 'missing'), 7, NOW)).toEqual([])
  })
})
