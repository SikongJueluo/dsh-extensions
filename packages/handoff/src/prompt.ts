/**
 * The two prompts: the instruction that asks the current agent to write a brief, and the first prompt of the fresh session.
 * @module dsh-handoff/prompt
 */
import type { PendingHandoff } from './pending.js'

/** The executor-side loop rules a review-loop handoff must carry up front. */
function reviewBootstrapSection(runId: string, maxRounds: number): string {
  return [
    '',
    '---',
    `[triggers] This task runs with an automatic review loop (budget ${maxRounds} rounds). After each round's implementation and self-check (tests and builds included), deliver through your final reply: state what changed, how it was verified, and where the evidence lives. Ending the turn normally submits it for review, so no tool call is needed; calling trigger_signal with deliver explicitly works too.`,
    `When the task needs a user decision, call trigger_signal (runId=${runId}, outcome=needs_user) with a summary naming the decision, and do not end the turn normally: a normal ending counts as delivery. Review findings arrive as the next user message; fix only what blocks this round's goal.`,
  ].join('\n')
}

/** The message handed to an EXISTING session: same brief, but the history stays in force. */
export function deliveryPrompt(pending: PendingHandoff, brief: string): string {
  const crossNote = pending.crossWorkspace
    ? ` This session runs in another workspace (${pending.cwd}): the paths the brief names from there are references only, and the current workspace wins where the two disagree.`
    : ''
  return [
    `[handoff] This session received a handoff brief from ${pending.originLabel ?? String(pending.agent.id)} (brief file ${pending.briefPath}).${crossNote} Your existing history stays in force: the brief is self-contained, and the current workspace and the latest state win where the two disagree.`,
    "Treat the brief's Written at line as the boundary: every claim was true then but state may have moved on, so verify before acting on it. Load the skills named under Suggested skills. Do not duplicate artifacts the brief already references, and never print secrets it redacted.",
    '',
    '---',
    brief,
    '---',
    '',
    'Start on the Task now: follow Next steps, and ask the user only about gaps the brief does not cover and you cannot verify.',
  ].join('\n')
}

/** The first prompt of the fresh session: the brief plus bootstrap guidance. */
export function bootstrapPrompt(
  pending: PendingHandoff,
  brief: string,
  review?: { runId: string; maxRounds: number },
): string {
  const crossNote = pending.crossWorkspace
    ? ` This handoff came from another workspace (${pending.cwd}): the original paths in the brief are read-only for you, every write goes to the current workspace, and the current workspace wins when the brief disagrees with it.`
    : ''
  return [
    `[handoff] You are a fresh session with no history. The previous session's full context is in the brief below (source ${pending.originLabel ?? String(pending.agent.id)}, file ${pending.briefPath}).${crossNote} Start on the Task directly and follow Next steps; ask the user only about gaps the brief does not cover and you cannot verify.`,
    "Treat the brief's Written at line as the boundary: every claim was true then but state (branches, PRs, issues, running jobs) may have moved on, so verify before acting on it. Load the skills named under Suggested skills. Do not duplicate artifacts the brief already references, and never print secrets it redacted.",
    '',
    '---',
    brief,
    '---',
    ...(review === undefined ? [] : [reviewBootstrapSection(review.runId, review.maxRounds)]),
  ].join('\n')
}
