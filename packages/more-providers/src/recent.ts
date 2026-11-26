/** @module dsh-more-providers/recent */
import type { Context } from '@deepseek-ai/cordis'
import type { ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { openRecentModelHistory, type RecentModelHistory } from './recent-store.js'

const RECENT_MODELS_PATH = '/dsh-more-providers/recent-models'

type RecentReady = { ok: true; history: RecentModelHistory } | { ok: false }

export function isMainUserSession(header: Pick<SessionHeader, 'origin'>): boolean {
  return header.origin !== 'subagent'
}

export class RecentTurnTracker {
  private readonly eligible = new Map<string, boolean>()

  start(sessionId: string, mainSession: boolean): void {
    if (mainSession) this.eligible.set(sessionId, false)
    else this.eligible.delete(sessionId)
  }

  userMessage(sessionId: string, mainSession: boolean, sourceKind: string): void {
    if (!mainSession) {
      this.eligible.delete(sessionId)
      return
    }
    if (this.eligible.has(sessionId) && sourceKind === 'user') {
      this.eligible.set(sessionId, true)
    }
  }

  end(sessionId: string): void {
    this.eligible.delete(sessionId)
  }

  allows(sessionId: string): boolean {
    return this.eligible.get(sessionId) === true
  }
}

interface RecentHub {
  clients: Map<symbol, Context>
  owner?: { id: symbol; dispose: () => void }
  ready: Promise<RecentReady>
  writes: Set<Promise<void>>
  tracker: RecentTurnTracker
  closing?: Promise<void>
}

const hubs = new WeakMap<Context['storageDomain'], RecentHub>()

function trackRequestStart(
  source: AsyncIterable<StreamChunk>,
  onStart: () => void,
): AsyncIterable<StreamChunk> {
  return (async function* () {
    const iterator = source[Symbol.asyncIterator]()
    onStart()
    let completed = false
    try {
      while (true) {
        const next = await iterator.next()
        if (next.done) {
          completed = true
          return
        }
        yield next.value
      }
    } finally {
      if (!completed) await iterator.return?.()
    }
  })()
}

function sendJson(res: ServerResponse, status: number, body: unknown, head: boolean): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  })
  res.end(head ? undefined : JSON.stringify(body))
}

function createHub(ctx: Context, previousClose?: Promise<void>): RecentHub {
  const ready: Promise<RecentReady> = Promise.resolve(previousClose)
    .then(() => openRecentModelHistory(ctx))
    .then(
      (history) => ({ ok: true, history }),
      (error: unknown) => {
        ctx
          .logger('dsh-more-providers')
          .error('more-providers: recent model history could not be opened', error)
        return { ok: false }
      },
    )
  return {
    clients: new Map(),
    ready,
    writes: new Set(),
    tracker: new RecentTurnTracker(),
  }
}

function attachOwner(hub: RecentHub): void {
  if (hub.owner !== undefined) return
  const first = hub.clients.entries().next()
  if (first.done) return
  const [id, ctx] = first.value
  const logger = ctx.logger('dsh-more-providers')
  const disposeRoute = ctx.webServer.register({
    kind: 'exact',
    path: RECENT_MODELS_PATH,
    handler: async (req, res) => {
      const rejection = ctx.connection.requestRejection(req)
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {
          allow: 'GET, HEAD',
          'content-type': 'text/plain',
          'cache-control': 'no-store',
        })
        res.end('method not allowed')
        return
      }
      const state = await hub.ready
      if (!state.ok) {
        sendJson(res, 503, { error: 'recent models are unavailable' }, req.method === 'HEAD')
        return
      }
      try {
        sendJson(res, 200, { models: state.history.list() }, req.method === 'HEAD')
      } catch (error: unknown) {
        logger.error('more-providers: recent model history could not be read', error)
        sendJson(res, 503, { error: 'recent models are unavailable' }, req.method === 'HEAD')
      }
    },
  })
  hub.owner = { id, dispose: disposeRoute }
  ctx.on('session/event', (session, event) => {
    const mainSession = isMainUserSession(session.header)
    if (event.type === 'turn/start') hub.tracker.start(session.id, mainSession)
    else if (event.type === 'user/message') {
      hub.tracker.userMessage(session.id, mainSession, event.data.source.kind)
    } else if (event.type === 'turn/end') hub.tracker.end(session.id)
  })
  ctx.on('llm/stream', function (options, next) {
    const stream = next()
    if (
      !isAgentLoopRequest(options) ||
      options.sessionId === undefined ||
      !hub.tracker.allows(options.sessionId)
    )
      return stream
    const { provider, model, sessionId } = options
    return trackRequestStart(stream, () => {
      if (hub.closing !== undefined || options.signal?.aborted || !hub.tracker.allows(sessionId))
        return
      const usedAt = Date.now()
      const write = hub.ready
        .then((state) =>
          state.ok ? state.history.record(provider, model, usedAt) : Promise.resolve(),
        )
        .catch((error: unknown) => {
          logger.warn('more-providers: recent model history write failed', error)
        })
      hub.writes.add(write)
      void write.then(() => hub.writes.delete(write))
    })
  })
}

export function registerRecentModels(ctx: Context): void {
  ctx.inject(['connection', 'llm', 'storageDomain', 'webServer'], (svcCtx) => {
    const facility = svcCtx.storageDomain
    const previous = hubs.get(facility)
    const hub =
      previous === undefined || previous.closing !== undefined
        ? createHub(svcCtx, previous?.closing)
        : previous
    hubs.set(facility, hub)
    const id = Symbol('recent models owner')
    hub.clients.set(id, svcCtx)
    svcCtx.effect(
      () => async () => {
        hub.clients.delete(id)
        if (hub.owner?.id === id) {
          hub.owner.dispose()
          hub.owner = undefined
          attachOwner(hub)
        }
        if (hub.clients.size > 0) return
        hub.closing = (async () => {
          const state = await hub.ready
          await Promise.all(hub.writes)
          if (state.ok) await state.history.close()
        })()
        try {
          await hub.closing
        } finally {
          if (hubs.get(facility) === hub) hubs.delete(facility)
        }
      },
      `${RECENT_MODELS_PATH} history`,
    )
    attachOwner(hub)
  })
}
