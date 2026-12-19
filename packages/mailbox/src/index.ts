import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import { excerpt } from './shared.js'
import { eligible, Inbox, spec } from './host/inbox.js'

export const name = 'mailbox'
export const inject = ['sessions', 'sessionQuery', 'sessionProjections', 'storageDomain']

const dismiss = z.strictObject({ ids: z.array(z.string().min(1)).min(1) })

async function serve(ctx: Context, inbox: Inbox, req: IncomingMessage, res: ServerResponse) {
  function send(status: number, data: unknown = {}) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(data))
  }
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) return send(rejection)
  const path = new URL(req.url ?? '/', 'http://dsh.internal').pathname
  if (req.method === 'GET' && path === '/dsh-mailbox/inbox')
    return send(200, { cards: await inbox.list() })
  if (req.method !== 'POST' || path !== '/dsh-mailbox/dismiss') return send(404)
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
    return send(415)
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) return send(400)
    length += chunk.length
    if (length > 1024 * 1024) return send(413)
    chunks.push(chunk)
  }
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return send(400)
  }
  const parsed = dismiss.safeParse(payload)
  if (!parsed.success) return send(400)
  await inbox.dismiss(parsed.data.ids)
  return send(200, { ok: true })
}

export async function apply(ctx: Context): Promise<void> {
  const since = Date.now()
  const queued: (() => void)[] = []
  let started = false
  ctx.on(
    'session/event',
    (session, event) => {
      if (started) inbox.receive(session.header, event)
      else queued.push(() => inbox.receive(session.header, event))
    },
    { global: true },
  )
  const inbox = new Inbox(ctx, await ctx.storageDomain.open(spec))
  ctx.effect(() => () => inbox.close(), 'mailbox: close')
  const ready = inbox.start(since)
  started = true
  for (const receive of queued.splice(0)) receive()
  ctx.on(
    'user-questions/request',
    async (request, next) => {
      const session = request.agent?.session
      if (!session || !eligible(session.header) || request.wait) return next()
      const first = request.questions[0]
      if (!first) return next()
      const id = `${session.id}:request:${crypto.randomUUID()}`
      const title = ctx.sessionProjections.snapshot(session, ['title']).values.title ?? session.id
      const text = request.questions.map((item) => item.question).join(' ')
      inbox.transient.set(id, {
        id,
        sessionId: session.id,
        title,
        preview: excerpt(text),
        kind: first.intent?.kind === 'approval' ? 'approval' : 'question',
      })
      try {
        return await next()
      } finally {
        inbox.transient.delete(id)
      }
    },
    { global: true, prepend: true },
  )
  await ready
  ctx.inject(['connection', 'webServer'], (web) => {
    web.effect(
      () =>
        web.webServer.register({
          kind: 'prefix',
          path: '/dsh-mailbox',
          handler: async (req, res) => {
            try {
              await serve(web, inbox, req, res)
            } catch (error) {
              web.logger.warn(`mailbox: ${String(error)}`)
              res.writeHead(503)
              res.end()
            }
          },
        }),
      'mailbox: inbox',
    )
  })
}
