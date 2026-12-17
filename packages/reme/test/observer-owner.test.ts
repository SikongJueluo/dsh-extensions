import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { observerProjects, ownerOf } from '../src/observer/owner.js'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'reme-observer-owner-'))
  roots.push(root)
  return root
}

function directory(...parts: string[]): string {
  const path = join(...parts)
  mkdirSync(path, { recursive: true })
  return path
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('ownerOf', () => {
  it('names the nearest repository as the project key, from a nested directory too', () => {
    const root = scratch()
    const repo = directory(root, 'repo')
    mkdirSync(join(repo, '.git'))
    const nested = directory(repo, 'packages', 'app')
    expect(ownerOf(nested)).toBe(`repo:${realpathSync(repo)}`)
    expect(ownerOf(repo)).toBe(`repo:${realpathSync(repo)}`)
  })

  it('accepts a jj marker and a directory that owns only itself', () => {
    const root = scratch()
    const repo = directory(root, 'jrepo')
    mkdirSync(join(repo, '.jj'))
    expect(ownerOf(repo)).toBe(`repo:${realpathSync(repo)}`)
    const plain = directory(root, 'plain')
    expect(ownerOf(plain)).toBe(`dir:${realpathSync(plain)}`)
  })

  it('returns no owner for a relative, missing or unusable path', () => {
    const root = scratch()
    expect(ownerOf('relative/path')).toBeNull()
    expect(ownerOf('')).toBeNull()
    expect(ownerOf(join(root, 'missing'))).toBeNull()
  })
})

describe('observerProjects', () => {
  it('collapses workspaces of one repository and drops paths with no owner', () => {
    const root = scratch()
    const repo = directory(root, 'repo')
    mkdirSync(join(repo, '.git'))
    const nested = directory(repo, 'sub')
    const plain = directory(root, 'plain')
    const projects = observerProjects([
      { path: repo, title: 'repo' },
      { path: nested, title: 'nested' },
      { path: join(root, 'missing'), title: 'gone' },
      { path: plain, title: 'plain' },
    ])
    expect(projects).toEqual([
      { key: `repo:${realpathSync(repo)}`, label: 'repo' },
      { key: `dir:${realpathSync(plain)}`, label: 'plain' },
    ])
  })
})
