/** @module reme/ingest */

/** One conversation line delivered to the ReMe side. */
export interface IngestMessage {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/** The v1 forward contract with the ReMe-side ingest job. */
export interface IngestPayload {
  readonly v: 1
  readonly session_id: string
  readonly turn: number
  readonly cwd?: string
  readonly messages: readonly IngestMessage[]
}

/** Transport protection only: memory policy belongs to the receiving plugin. */
export interface IngestLimits {
  readonly maxItemChars: number
  readonly maxTotalChars: number
}

/** One appended session event, as far as this module reads it. */
export interface TurnEvent {
  readonly type: string
  readonly data?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`
}

function messageText(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) return ''
  const parts: string[] = []
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function isUserAuthored(message: unknown): boolean {
  return isRecord(message) && isRecord(message.source) && message.source.kind === 'user'
}

/**
 * Collects one session's in-flight turn from the post-commit `session/event` feed.
 * The feed is the non-deprecated event read; nothing here touches the log snapshot API.
 */
export class TurnBuffer {
  #turn: number | undefined
  #messages: IngestMessage[] = []

  /** Fold one appended event; messages outside the open turn are ignored. */
  observe(event: TurnEvent): void {
    const data = isRecord(event.data) ? event.data : undefined
    if (event.type === 'turn/start') {
      this.#turn = typeof data?.turn === 'number' ? data.turn : undefined
      this.#messages = []
      return
    }
    if (this.#turn === undefined) return
    if (event.type === 'user/message') {
      if (!isUserAuthored(event.data)) return
      const text = messageText(event.data)
      if (text !== '') this.#messages.push({ role: 'user', text })
      return
    }
    if (event.type === 'assistant/message') {
      if (data?.turn !== this.#turn) return
      const text = messageText(data?.message)
      if (text !== '') this.#messages.push({ role: 'assistant', text })
    }
  }

  /** Take the collected lines of one finished turn and reset the buffer. */
  take(turn: number): readonly IngestMessage[] {
    const messages = this.#turn === turn ? this.#messages : []
    this.#turn = undefined
    this.#messages = []
    return messages
  }
}

/**
 * Build the v1 payload from one finished turn.
 * @param input - collected lines, the turn, its session facts, and the transport caps.
 * @returns the payload, or `undefined` when the turn holds no real user text.
 */
export function buildIngestPayload(input: {
  readonly messages: readonly IngestMessage[]
  readonly turn: number
  readonly sessionId: string
  readonly cwd?: string
  readonly limits: IngestLimits
}): IngestPayload | undefined {
  const messages: IngestMessage[] = []
  let total = 0
  for (const message of input.messages) {
    const text = clip(message.text, input.limits.maxItemChars)
    const size = Array.from(text).length
    if (total + size > input.limits.maxTotalChars) break
    total += size
    messages.push({ role: message.role, text })
  }
  if (!messages.some((message) => message.role === 'user')) return undefined

  const payload: IngestPayload = {
    v: 1,
    session_id: input.sessionId,
    turn: input.turn,
    messages,
  }
  return input.cwd === undefined ? payload : { ...payload, cwd: input.cwd }
}

/** True when the agent is a lineage root, or when no subagent registry is available. */
export function isRootAgent(registry: unknown, agent: unknown): boolean {
  if (!isRecord(registry)) return true
  const rootOf = registry.rootOf
  if (typeof rootOf !== 'function') return true
  if (!isRecord(agent) || typeof agent.id !== 'string') return true
  const root: unknown = Reflect.apply(rootOf, registry, [agent])
  return isRecord(root) && root.id === agent.id
}
