import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionHeader, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { defineDomain, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { Card } from '../shared.js'
import { completed, identity, pending, preview, reference, type Reference } from './records.js'

const state = z.strictObject({
  since: z.number(),
  items: z.array(reference),
  cursors: z.record(z.string(), z.int()).optional(),
})
export const spec = defineDomain({
  name: 'mailbox',
  version: 1,
  tables: {},
  global: { schema: state, initial: state.parse({ since: 0, items: [] }) },
})

export function eligible(header: SessionHeader): boolean {
  return header.origin !== 'subagent' && header.cwd !== undefined
}

function placeholder(ref: Reference): Card {
  return {
    id: identity(ref),
    sessionId: ref.sessionId,
    title: ref.sessionId,
    kind: ref.kind,
    ...(ref.kind === 'result' && { endSeq: ref.seq }),
    preview: null,
  }
}

export class Inbox {
  private readonly ctx: Context
  private readonly store: Domain<typeof spec>
  private readonly dirty = new Set<string>()
  private chain = Promise.resolve()
  readonly transient = new Map<string, Card>()

  constructor(ctx: Context, store: Domain<typeof spec>) {
    this.ctx = ctx
    this.store = store
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.chain.then(operation)
    this.chain = work.then(
      () => undefined,
      (error: unknown) => this.ctx.logger.warn(`mailbox: ${String(error)}`),
    )
    return work
  }

  async close(): Promise<void> {
    await this.chain
    await this.store.close()
  }

  receive(header: SessionHeader, event: SessionEvent): void {
    if (!eligible(header)) return
    if (
      event.type !== 'turn/end' &&
      event.type !== 'approval/asked' &&
      event.type !== 'approval/decided' &&
      event.type !== 'tool/result' &&
      !(event.type === 'tool/call' && event.data.name === 'ask_user_question') &&
      !(event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
    )
      return
    void this.enqueue(async () => {
      this.dirty.add(header.id)
      if (event.type === 'turn/end' && event.data.reason.kind === 'completed') {
        const stored = this.store.global.get()
        const ref: Reference = {
          sessionId: header.id,
          kind: 'result',
          seq: event.seq,
          time: event.time,
          hidden: false,
        }
        if (!stored.items.some((item) => identity(item) === identity(ref))) {
          await this.store.global.set({ ...stored, items: [...stored.items, ref] })
        }
      }
      await this.refresh(false)
    })
  }

  start(since: number): Promise<void> {
    return this.enqueue(async () => {
      const stored = this.store.global.get()
      for (const { header, formatStatus } of await this.ctx.sessionQuery.listSessions()) {
        if (eligible(header) && formatStatus !== 'migration-required') this.dirty.add(header.id)
      }
      if (stored.since === 0) await this.store.global.set({ since, items: [] })
      for (const { header } of this.ctx.sessions.list()) {
        if (eligible(header)) this.dirty.add(header.id)
      }
      for (const ref of stored.items) this.dirty.add(ref.sessionId)
      await this.refresh(false, stored.since === 0)
    })
  }

  list(): Promise<Card[]> {
    return this.enqueue(() => this.refresh(true))
  }

  dismiss(ids: string[]): Promise<void> {
    return this.enqueue(async () => {
      const removed = new Set(ids)
      const stored = this.store.global.get()
      const items: Reference[] = []
      for (const ref of stored.items) {
        if (!removed.has(identity(ref))) items.push(ref)
        else if (ref.kind !== 'result' || ref.seq > (stored.cursors?.[ref.sessionId] ?? -1))
          items.push({ ...ref, hidden: true })
      }
      await this.store.global.set({ ...stored, items })
      for (const id of removed) this.transient.delete(id)
    })
  }

  private async observe(id: string): Promise<SessionObservation | 'missing' | 'unavailable'> {
    const sessionId = SessionId(id)
    try {
      return await this.ctx.sessionQuery.observeSession(sessionId)
    } catch (error) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        const persistence = this.ctx.get('sessionPersistence')
        if (
          persistence &&
          !(await persistence.stat(sessionId)) &&
          !this.ctx.sessions.get(sessionId)
        )
          return 'missing'
      }
      this.ctx.logger.warn(`mailbox: could not read ${id}: ${String(error)}`)
      return 'unavailable'
    }
  }

  private async refresh(render: boolean, baseline = false): Promise<Card[]> {
    const stored = this.store.global.get()
    const items = new Map(stored.items.map((item) => [identity(item), item]))
    const cursors = new Map(Object.entries(stored.cursors ?? {}))
    let changedCursor = false
    const cards = new Map<string, Card>()
    const work = new Set(this.dirty)
    if (render) {
      for (const ref of stored.items) {
        if (!ref.hidden) work.add(ref.sessionId)
      }
    }
    const processed = new Set<string>()
    for (const id of work) {
      const old = stored.items.filter((ref) => ref.sessionId === id)
      const cut = await this.observe(id)
      if (cut === 'unavailable') {
        for (const ref of old) cards.set(identity(ref), placeholder(ref))
        continue
      }
      processed.add(id)
      if (cut === 'missing') {
        if (cursors.delete(id)) changedCursor = true
        for (const ref of old) items.delete(identity(ref))
        continue
      }
      try {
        const last = cursors.get(id)
        if ((last !== undefined && last > cut.cursor) || old.some((ref) => ref.seq > cut.cursor)) {
          processed.delete(id)
          for (const ref of old) cards.set(identity(ref), placeholder(ref))
          continue
        }
        if (this.dirty.has(id)) {
          if (!baseline) {
            const start = Math.max(cut.inheritedEventCount, (last ?? -1) + 1)
            for (let seq = start; seq <= cut.cursor; seq++) {
              const event = cut.events[seq]
              if (!event || event.type !== 'turn/end') continue
              if (last === undefined && event.time < stored.since) continue
              if (!completed(cut, seq)) continue
              const result: Reference = {
                sessionId: id,
                seq,
                kind: 'result',
                time: event.time,
                hidden: false,
              }
              const key = identity(result)
              if (!items.has(key)) items.set(key, result)
            }
          }
          if (last !== cut.cursor) {
            cursors.set(id, cut.cursor)
            changedCursor = true
          }
          const current = pending(cut)
          const active = new Set(current.map((ref) => identity(ref)))
          for (const ref of old) {
            if (ref.kind !== 'result' && !active.has(identity(ref))) items.delete(identity(ref))
          }
          for (const ref of current) {
            if (!items.has(identity(ref))) items.set(identity(ref), ref)
          }
          for (const ref of old) {
            if (ref.kind === 'result' && (ref.hidden || !completed(cut, ref.seq)))
              items.delete(identity(ref))
          }
        }
        if (render) {
          for (const ref of items.values()) {
            if (ref.sessionId === id && !ref.hidden) cards.set(identity(ref), preview(cut, ref))
          }
        }
      } finally {
        cut[Symbol.dispose]()
      }
    }
    const updated = [...items.values()]
    if (
      changedCursor ||
      updated.length !== stored.items.length ||
      updated.some((ref, i) => ref !== stored.items[i])
    ) {
      await this.store.global.set({
        ...stored,
        items: updated,
        cursors: Object.fromEntries(cursors),
      })
    }
    for (const id of processed) this.dirty.delete(id)
    if (!render) return []
    const visible = updated
      .filter((ref) => !ref.hidden)
      .toSorted((a, b) => b.time - a.time || b.seq - a.seq)
    return [
      ...this.transient.values(),
      ...visible.map((ref) => cards.get(identity(ref)) ?? placeholder(ref)),
    ]
  }
}
