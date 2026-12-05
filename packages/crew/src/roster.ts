import { isAbsolute, join, relative, sep } from 'node:path'
import type { TeamTaskView } from '@deepseek-ai/dsh-agent-team'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'

const COOLDOWN_MS = 3 * 60 * 1000
const MAX_MEMBERS = 6
const PRESSURE_THRESHOLD = 50
const MAX_READY_LINES = 3
const MAX_CLAIMED_LINES = 2

export type MemberRow = Extract<SubagentDescendantListEntry, { kind: 'child'; mode: 'continuable' }>

export interface MemberState {
  cwd?: string
  pressureTokens?: number
  contextWindow?: number
}

interface Workspace {
  name: string
  path: string
}

export interface RosterMember {
  row: MemberRow
  displayName: string
  status: MemberRow['activity']
  contextPercent?: number
  workspace?: Workspace
  location?: string
}

export interface InjectionRecord {
  at: number
  members: string
}

export function continuableRows(entries: readonly SubagentDescendantListEntry[], rootId: string) {
  return entries.filter(
    (entry): entry is MemberRow =>
      entry.kind === 'child' && entry.mode === 'continuable' && entry.id !== rootId,
  )
}

function inline(value: string): string {
  return value.replaceAll(/\s+/gu, ' ').trim()
}

function inside(relativePath: string): boolean {
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)
}

function workspaceOf(rootCwd: string, cwd: string): Workspace | undefined {
  const workspaceRoot = join(rootCwd, '.agents', 'workspaces')
  const fromRoot = relative(workspaceRoot, cwd)
  if (fromRoot === '' || !inside(fromRoot)) return undefined
  const [name] = fromRoot.split(sep, 1)
  return name === undefined ? undefined : { name, path: join(workspaceRoot, name) }
}

export function collectMembers(
  rows: readonly MemberRow[],
  rootCwd: string,
  states: ReadonlyMap<string, MemberState>,
): RosterMember[] {
  return rows.map((row) => {
    const state = states.get(row.id)
    const member: RosterMember = {
      row,
      displayName: row.path === undefined ? row.id.slice(0, 8) : inline(row.path),
      status: row.activity,
    }
    if (state === undefined) return member
    const { pressureTokens, contextWindow, cwd } = state
    if (pressureTokens !== undefined && contextWindow !== undefined && contextWindow > 0)
      member.contextPercent = Math.round((pressureTokens / contextWindow) * 100)
    if (cwd !== undefined) {
      const workspace = workspaceOf(rootCwd, cwd)
      if (workspace !== undefined) {
        member.workspace = workspace
        member.location = `ws: ${inline(workspace.name)}`
      } else {
        const fromRoot = relative(rootCwd, cwd)
        member.location = `cwd: ${inline(inside(fromRoot) ? fromRoot || '.' : cwd)}`
      }
    }
    return member
  })
}

function memberLine(member: RosterMember): string {
  const label = inline(member.row.label)
  const columns = [`- ${member.displayName}${label === '' ? '' : ` (${label})`}`, member.status]
  const percent = member.contextPercent
  columns.push(
    percent === undefined
      ? 'ctx: —'
      : `ctx: ${percent}%${percent >= PRESSURE_THRESHOLD ? ' !' : ''}`,
  )
  if (member.location !== undefined) columns.push(member.location)
  return columns.join(' | ')
}

/**
 * Render the member roster, the task-board summary, then the pressure notice.
 *
 * @param members - roster members to list under [Team].
 * @param tasks - current non-deleted task views, or undefined when unavailable.
 * @returns the full injected text.
 */
export function renderRoster(
  members: readonly RosterMember[],
  tasks?: readonly TeamTaskView[],
): string {
  const running = members.filter((member) => member.status === 'running').length
  const lines = [
    `[Team | ${members.length} members, ${running} running]`,
    ...members.slice(0, MAX_MEMBERS).map((member) => memberLine(member)),
  ]
  if (members.length > MAX_MEMBERS) lines.push(`… +${members.length - MAX_MEMBERS} more`)

  let mostPressured: string | undefined
  let highest = PRESSURE_THRESHOLD - 1
  for (const member of members) {
    if (member.contextPercent !== undefined && member.contextPercent > highest) {
      highest = member.contextPercent
      mostPressured = member.displayName
    }
  }
  const mostPressuredLine =
    mostPressured === undefined
      ? undefined
      : `[Team] ${mostPressured} (${highest}%) 已过 50% 换人区间：追改优先派给空闲且 <50% 的成员，或新起实例。`

  const summary = tasks === undefined ? undefined : summarizeTasks(tasks)
  if (summary !== undefined) lines.push(summary)
  if (mostPressuredLine !== undefined) lines.push(mostPressuredLine)
  return lines.join('\n')
}

/**
 * Render the task-board summary appended under the member roster.
 *
 * @param tasks - current non-deleted task views from the team board.
 * @returns the summary lines, or undefined when nothing is pending or claimed.
 */
export function summarizeTasks(tasks: readonly TeamTaskView[]): string | undefined {
  const ready = tasks.filter((task) => task.ready)
  const claimed = tasks.filter((task) => task.status === 'in_progress')
  const blocked = tasks.filter((task) => task.status === 'pending' && !task.ready)
  if (ready.length === 0 && claimed.length === 0 && blocked.length === 0) return undefined
  const lines = [
    `[Tasks | ready ${ready.length}, claimed ${claimed.length}, blocked ${blocked.length}]`,
    ...ready.slice(0, MAX_READY_LINES).map((task) => taskLine(task)),
    ...claimed.slice(0, MAX_CLAIMED_LINES).map((task) => taskLine(task)),
  ]
  const rest =
    Math.max(ready.length - MAX_READY_LINES, 0) + Math.max(claimed.length - MAX_CLAIMED_LINES, 0)
  if (rest > 0) lines.push(`… +${rest} more`)
  return lines.join('\n')
}

function taskLine(task: TeamTaskView): string {
  const subject = inline(task.subject)
  const owner = task.ownerName === undefined ? '' : ` → ${inline(task.ownerName)}`
  if (task.status === 'in_progress') return `- ${task.id} (${subject})${owner}`
  const first = task.writeScopes[0]
  const scopes =
    first === undefined
      ? ''
      : ` | scopes: ${inline(first)}${task.writeScopes.length > 1 ? ' +1' : ''}`
  return `- ${task.id} (${subject})${scopes}`
}

function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function findReviewTarget(
  members: readonly RosterMember[],
  recipient: string,
  message: string,
) {
  if (!/\breview\b|审查|审一下|复核|检查一下|再检查/iu.test(message)) return undefined
  const target =
    members.find(({ row }) => row.path === recipient) ??
    members.find(({ row }) => row.id === recipient)
  const workspace = target?.workspace
  if (target === undefined || workspace === undefined) return undefined
  const revset = new RegExp(`(?<![\\w./-])${escapePattern(workspace.name)}@`, 'u')
  const fullPath = new RegExp(`(?<![\\w./-])${escapePattern(workspace.path)}(?![\\w.-])`, 'u')
  if (!revset.test(message) && !fullPath.test(message)) return undefined
  return { name: target.displayName, workspace: inline(workspace.name) }
}

export function nextInjection(
  rows: readonly MemberRow[],
  previous: InjectionRecord | undefined,
  now: number,
): InjectionRecord | undefined {
  if (rows.length === 0) return undefined
  const members = JSON.stringify(rows.map((row) => row.id).toSorted())
  if (previous?.members === members && now - previous.at < COOLDOWN_MS) return undefined
  return { at: now, members }
}
