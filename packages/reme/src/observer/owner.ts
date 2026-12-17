/** @module reme/observer/owner */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { ObserverProject } from './contract.js'

const REPO_MARKERS = ['.git', '.jj'] as const

/**
 * The ledger's project key for a directory, matching formem's `owner_of`.
 * A repository is the nearest ancestor holding `.git` or `.jj`; a directory outside every
 * repository owns only itself; an unusable path has no owner rather than a guessed one.
 * @param directory - absolute directory spelled as the Host knows it.
 * @returns `repo:<absolute>` or `dir:<absolute>`, or null when ownership cannot be confirmed.
 */
export function ownerOf(directory: string): string | null {
  if (directory === '' || !isAbsolute(directory)) return null
  let resolved: string
  try {
    resolved = realpathSync(directory)
    if (!statSync(resolved).isDirectory()) return null
  } catch {
    return null
  }
  let current = resolved
  for (;;) {
    for (const marker of REPO_MARKERS) {
      if (existsSync(join(current, marker))) return `repo:${current}`
    }
    const parent = dirname(current)
    if (parent === current) return `dir:${resolved}`
    current = parent
  }
}

/** One Workspace registration; only the two fields project resolution reads. */
export interface WorkspacePath {
  readonly path: string
  readonly title: string
}

/**
 * Project filter options for the page, resolved through the Host workspace registry.
 * Two workspaces in one repository collapse into one option; a workspace whose directory is
 * gone contributes no filter value.
 * @param workspaces - registered workspaces in registry order.
 * @returns one option per distinct ledger project key.
 */
export function observerProjects(workspaces: readonly WorkspacePath[]): ObserverProject[] {
  const labels = new Map<string, string>()
  for (const workspace of workspaces) {
    const key = ownerOf(workspace.path)
    if (key === null || labels.has(key)) continue
    labels.set(key, workspace.title)
  }
  const projects: ObserverProject[] = []
  for (const [key, label] of labels) projects.push({ key, label })
  return projects
}
