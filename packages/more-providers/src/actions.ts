/**
 * The plugin's POST action routes: `refresh` re-runs catalog discovery and `reset-cooldowns`
 * clears account cooldowns, for every mounted instance, without restarting dsh.
 * @module dsh-more-providers/actions
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'

const MAX_BODY_BYTES = 64 * 1024

/** One instance's action; a rejection is reported per instance instead of failing the whole request. */
export type ProviderAction = () => Promise<void> | void

/** One instance's refresh outcome, as the browser reads it. */
interface InstanceReport {
  id: string
  ok: boolean
  error?: string
}

interface ActionClient {
  id: number
  title: string
  run: ProviderAction
  webServer?: Context['webServer']
  connection?: Pick<Context['connection'], 'requestRejection'>
}

interface ActionHub {
  clients: Map<number, ActionClient>
  route?: { ownerId: number; dispose: () => void }
  nextId: number
}

const hubs = new Map<string, ActionHub>()

function hubFor(path: string): ActionHub {
  const existing = hubs.get(path)
  if (existing !== undefined) return existing
  const hub: ActionHub = { clients: new Map(), nextId: 0 }
  hubs.set(path, hub)
  return hub
}

/** Run the action of every instance behind one prefix; a failure stays with its own instance. */
async function serve(
  hub: ActionHub,
  connection: NonNullable<ActionClient['connection']>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const rejection = connection.requestRejection(req)
  if (rejection !== undefined) {
    res.writeHead(rejection, { 'content-type': 'text/plain' })
    res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
    return
  }
  const respond = (status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain' })
    res.end('method not allowed')
    return
  }
  let received = 0
  for await (const chunk of req) {
    received += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk))
    if (received > MAX_BODY_BYTES) {
      respond(413, { error: 'request body is too large' })
      req.destroy()
      return
    }
  }
  const instances: InstanceReport[] = await Promise.all(
    [...hub.clients.values()].map(async (client) => {
      try {
        await client.run()
        return { id: `${client.title}#${String(client.id)}`, ok: true }
      } catch (error) {
        return {
          id: `${client.title}#${String(client.id)}`,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }),
  )
  respond(200, { instances })
}

function ensureActionRoute(hub: ActionHub, path: string): void {
  if (hub.route !== undefined || hub.clients.size === 0) return
  const owner = [...hub.clients.values()].find(
    (client) => client.webServer !== undefined && client.connection !== undefined,
  )
  if (owner?.webServer === undefined || owner.connection === undefined) return
  const connection = owner.connection
  const dispose = owner.webServer.register({
    kind: 'exact',
    path,
    handler: (req, res) => serve(hub, connection, req, res),
  })
  hub.route = { ownerId: owner.id, dispose }
}

/** Where one mounted instance exposes one action. */
export interface ProviderActionOptions {
  prefix: string
  title: string
  action: string
  run: ProviderAction
}

/** Serve `POST <prefix>/<action>` for every mounted instance that shares the absolute prefix, for example `/dsh-more-providers`. */
export function registerProviderAction(ctx: Context, options: ProviderActionOptions): void {
  const prefix = options.prefix.replace(/\/+$/u, '')
  if (!prefix.startsWith('/') || prefix === '/') {
    throw new Error(
      `more-providers: action prefix must be an absolute path, got "${options.prefix}"`,
    )
  }
  const path = `${prefix}/${options.action}`
  const hub = hubFor(path)
  const id = ++hub.nextId
  hub.clients.set(id, { id, title: options.title, run: options.run })

  ctx.inject(['connection', 'webServer'], (svcCtx) => {
    const client = hub.clients.get(id)
    if (client === undefined) return
    client.webServer = svcCtx.webServer
    client.connection = svcCtx.connection
    ensureActionRoute(hub, path)
  })
  ctx.effect(
    () => () => {
      hub.clients.delete(id)
      if (hub.route?.ownerId === id) {
        hub.route.dispose()
        hub.route = undefined
        ensureActionRoute(hub, path)
      }
      if (hub.clients.size === 0) hubs.delete(path)
    },
    `${path} action`,
  )
}
