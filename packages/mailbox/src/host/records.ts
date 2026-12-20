import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { excerpt, type Card } from '../shared.js'

export const reference = z.strictObject({
  sessionId: z.string(),
  kind: z.enum(['approval', 'question', 'result']),
  seq: z.int().nonnegative(),
  time: z.number(),
  hidden: z.boolean(),
})
export type Reference = z.infer<typeof reference>

export function identity(ref: Reference): string {
  return `${ref.sessionId}:${ref.kind}:${ref.seq}`
}

function locate(sessionId: string, event: SessionEvent, kind: Card['kind']): Reference {
  return { sessionId, seq: event.seq, time: event.time, kind, hidden: false }
}

function reply(events: readonly SessionEvent[], end: SessionEvent<'turn/end'>) {
  for (let i = end.seq - 1; i >= 0; i--) {
    const event = events[i]
    if (!event || event.type === 'turn/start' || event.type === 'turn/end') break
    if (event.type === 'tool/call' || event.type === 'tool/result') break
    if (event.type !== 'assistant/message') continue
    if (event.data.turn !== end.data.turn || event.data.interrupted) break
    const blocks = event.data.message.content
    if (blocks.some((block) => block.type === 'tool-call')) break
    return blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
  }
  return undefined
}

const argumentsSchema = z.object({ questions: z.array(z.object({ question: z.string() })) })
function questionText(args: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(args)
  } catch {
    return undefined
  }
  const result = argumentsSchema.safeParse(parsed)
  return result.data?.questions.map((question) => question.question).join(' ')
}

export function preview(cut: SessionObservation, ref: Reference): Card {
  const event = cut.events[ref.seq]
  let text: string | undefined
  if (event?.type === 'approval/asked' && ref.kind === 'approval') {
    text = event.data.reason ?? event.data.toolName
  } else if (event?.type === 'tool/call' && ref.kind === 'question') {
    text = questionText(event.data.arguments)
  } else if (event?.type === 'turn/end' && ref.kind === 'result') {
    text = reply(cut.events, event)
  }
  return {
    id: identity(ref),
    sessionId: ref.sessionId,
    kind: ref.kind,
    ...(ref.kind === 'result' && { endSeq: ref.seq }),
    title: cut.projections?.values.title ?? ref.sessionId,
    preview: text ? excerpt(text) : null,
  }
}

/** A foreground timeout can leave a question answerable as a later turn. */
export function pending(cut: SessionObservation): Reference[] {
  const approvals = new Map<string, Reference>()
  const questions = new Map<string, Reference>()
  const active = new Set<string>(
    cut.projections?.values.userQuestions?.active.map((item) => item.callId),
  )
  for (const event of cut.events) {
    if (event.seq < cut.inheritedEventCount) continue
    if (event.type === 'approval/asked') {
      approvals.set(event.data.id, locate(cut.header.id, event, 'approval'))
    } else if (event.type === 'approval/decided') {
      approvals.delete(event.data.id)
    } else if (event.type === 'tool/call') {
      if (event.data.name === 'ask_user_question') {
        questions.set(event.data.callId, locate(cut.header.id, event, 'question'))
      }
    } else if (event.type === 'tool/result') {
      const id = event.data.message.toolCallId
      if (!active.has(id)) questions.delete(id)
    } else if (event.type === 'turn/end') {
      approvals.clear()
      for (const [id] of questions) {
        if (!active.has(id)) questions.delete(id)
      }
    }
  }
  return [...approvals.values(), ...questions.values()]
}

export function completed(cut: SessionObservation, seq: number): boolean {
  const end = cut.events[seq]
  return (
    end?.type === 'turn/end' &&
    end.data.reason.kind === 'completed' &&
    Boolean(reply(cut.events, end))
  )
}
