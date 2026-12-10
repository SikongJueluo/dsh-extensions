/**
 * The brief lifecycle: the instruction prompt, completion watching, and the failure report for the origin session.
 * @module dsh-handoff/brief
 */
import { readFile } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { debugQuietly, errorTag, warnQuietly } from './diagnostics.js'
import { COMPLETE_MARKER, PACKAGE_NAME } from './identity.js'
import type { HandoffRuntime, PendingHandoff } from './pending.js'
import { deliverHandoff, spawnHandoff } from './spawn.js'

/** Two-digit zero-padded form of one timestamp field. */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** `20260928-153012` style slug for brief file names. */
export function timestampSlug(date: Date): string {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

const BRIEF_SECTIONS = [
  'Write Markdown with these sections, in this order:',
  '- Written at: one ISO 8601 line with the moment you wrote this brief.',
  '- Goal: what this session set out to achieve.',
  '- Current state: progress so far and the workspace as it stands (files changed, work unfinished).',
  '- Key decisions: choices made and why.',
  '- Files: key paths and the state of each.',
  '- Next steps: ordered actions for the successor.',
  '- Suggested skills: the skills the successor should load before acting, by exact name.',
  '- Open questions: anything that still needs the user.',
  '',
  'Rules:',
  '- Tell the successor that every claim was true when written but state (branches, PRs, issues, running jobs) may have moved on, and to check before acting on it.',
  '- Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs): reference them by path or URL instead.',
  '- Redact sensitive information: never paste API keys, passwords, tokens, or personal data.',
  '- Tailor the brief to the Task at the end of this prompt: the successor sees this file and nothing else.',
]

/** The closing requirements shared by both instruction variants. */
function instructionTail(task: string, maxBriefChars: number): string[] {
  return [
    '',
    'Append the task verbatim as the last section:',
    '',
    '## Task',
    task,
    '',
    `Keep it under roughly ${maxBriefChars} characters. Write ${COMPLETE_MARKER} alone on the final line, then reply with one confirmation line and do nothing else.`,
  ]
}

/** The cross-workspace caution shared by both instruction variants. */
function crossNoteFor(cross: { title: string } | undefined): string[] {
  return cross === undefined
    ? []
    : [
        '',
        `Note: this handoff targets another workspace (${cross.title}). The successor sees the paths above as read-only, and this branch's workspace may be cleaned up later: quote the essential file contents into the brief instead of only naming paths.`,
      ]
}

/** The instruction handed to the CURRENT agent: write the brief, then stop. */
export function briefInstruction(
  briefPath: string,
  task: string,
  maxBriefChars: number,
  cross?: { title: string },
): string {
  return [
    `[handoff] /handoff triggered a session handoff. This turn has one job: write a handoff brief to ${briefPath} for a fresh session that has none of this conversation's history. The brief must stand on its own.`,
    '',
    ...BRIEF_SECTIONS,
    ...crossNoteFor(cross),
    ...instructionTail(task, maxBriefChars),
  ].join('\n')
}

/** The instruction handed to the CURRENT agent on a retry whose brief file already exists but never reached the completion marker: keep what is written, complete the rest, same file. */
export function continueInstruction(
  briefPath: string,
  task: string,
  maxBriefChars: number,
  cross?: { title: string },
): string {
  return [
    `[handoff] /handoff retry: the handoff brief is partly written at ${briefPath} (the previous attempt timed out). This turn has one job: read that file and finish it in place. Keep every section that is already written and still accurate, and fill in only what is missing or stale.`,
    '',
    ...BRIEF_SECTIONS,
    ...crossNoteFor(cross),
    ...instructionTail(task, maxBriefChars),
  ].join('\n')
}
/** Report a failed handoff: log, and optionally a visible notice turn on the origin session. */
function reportFailure(rt: HandoffRuntime, pending: PendingHandoff, reason: string): void {
  rt.ctx.logger(PACKAGE_NAME).warn('handoff failed', { reason, briefPath: pending.briefPath })
  if (rt.notifyFailure) {
    try {
      pending.agent.followup(
        createUserMessage({
          content: [
            {
              type: 'text',
              text: `[handoff] 交接未完成（${reason}）。简报文件（若有）保留在 ${pending.briefPath}。重试请执行不带参数的 /handoff（或 /handoff --retry）：已写内容会保留并继续补完。`,
            },
          ],
          source: { kind: 'user' },
        }),
      )
    } catch (error) {
      warnQuietly(
        rt.ctx.logger(PACKAGE_NAME),
        'handoff failure notice not delivered for %s (%s)',
        pending.briefPath,
        errorTag(error),
      )
    }
  }
}

/** Watch the brief file until the completion marker appears (or the deadline passes), then spawn the fresh session with the brief as its first prompt. */
export function startHandoffWatch(rt: HandoffRuntime, pending: PendingHandoff): void {
  const { ctx } = rt
  const key = String(pending.agent.id)
  let settled = false

  const finish = (): void => {
    if (settled) return
    settled = true
    clearInterval(poll)
    clearTimeout(deadline)
    rt.pending.delete(key)
  }

  const poll = setInterval(() => {
    void (async () => {
      if (settled) return
      try {
        const text = await readFile(pending.briefPath, 'utf8')
        if (!text.includes(COMPLETE_MARKER)) return
        finish()
        try {
          if (pending.delivery === undefined) await spawnHandoff(rt, pending, text)
          else await deliverHandoff(rt, pending, text)
        } catch (error) {
          reportFailure(rt, pending, `handoff dispatch failed: ${String(error)}`)
        }
      } catch (error) {
        debugQuietly(
          ctx.logger(PACKAGE_NAME),
          'handoff brief poll read failed for %s (%s)',
          pending.briefPath,
          errorTag(error),
        )
      }
    })()
  }, rt.pollMs)

  const deadline = setTimeout(() => {
    if (settled) return
    finish()
    reportFailure(rt, pending, `brief not completed within ${Math.round(rt.timeoutMs / 1000)}s`)
  }, rt.timeoutMs)

  ctx.effect(() => () => {
    finish()
  })

  pending.stop = finish
}
