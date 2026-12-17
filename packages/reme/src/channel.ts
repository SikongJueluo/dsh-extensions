/** @module reme/observer/channel */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-workspace'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ReMeClient, type ReMeReadOutcome } from './reme/client.js'
import type { ObserverProject, ObserverQuery, ObserverSnapshot } from './observer/contract.js'
import { observerProjects, type WorkspacePath } from './observer/owner.js'
import {
  buildSnapshot,
  type ObserverSource,
  type ObserverUsageRequest,
} from './observer/snapshot.js'
import { isTimeZone } from './observer/time.js'

const OBSERVER_CHANNEL = '/dsh-reme/observer'

const MAX_CHANNEL_BODY_BYTES = 16 * 1024
const ENDPOINT_PATTERN = /^[A-Za-z0-9_$.-]+$/u

type ChannelResult =
  | { readonly ok: true; readonly value: ObserverSnapshot }
  | {
      readonly ok: false
      readonly error: { readonly code: string; readonly message: string; readonly details: object }
    }

/** What the channel needs from the plugin row. */
export interface ObserverChannelOptions {
  readonly endpoint: string
  readonly timeoutMs: number
  readonly log: (message: string, ...args: readonly unknown[]) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readQuery(payload: unknown): ObserverQuery | undefined {
  if (!isRecord(payload)) return undefined
  const project = payload.project
  let requested: string | null = null
  if (project !== null && project !== undefined) {
    if (typeof project !== 'string' || project.trim() === '' || project.length > 512)
      return undefined
    requested = project
  }
  const asOf = payload.asOf
  if (typeof asOf !== 'string' || Number.isNaN(Date.parse(asOf))) return undefined
  const timeZone = payload.timeZone
  if (typeof timeZone !== 'string' || !isTimeZone(timeZone)) return undefined
  return { project: requested, asOf, timeZone }
}

function readWorkspaces(ctx: Context): readonly WorkspacePath[] {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return []
  const workspaces: WorkspacePath[] = []
  for (const workspace of registry.list()) {
    workspaces.push({ path: workspace.path, title: workspace.title })
  }
  return workspaces
}

function sourceOf(client: ReMeClient, timeoutMs: number): ObserverSource {
  return {
    readStatus: (): Promise<ReMeReadOutcome<unknown>> => client.observerStatus({ timeoutMs }),
    readUsage: (request: ObserverUsageRequest): Promise<ReMeReadOutcome<unknown>> =>
      client.observerUsage(
        {
          project: request.project,
          since: request.since,
          until: request.until,
          ...(request.task === undefined ? {} : { task: request.task }),
        },
        { timeoutMs },
      ),
  }
}

async function snapshotOf(
  ctx: Context,
  client: ReMeClient,
  options: ObserverChannelOptions,
  payload: unknown,
): Promise<ChannelResult> {
  const query = readQuery(payload)
  if (query === undefined) {
    return {
      ok: false,
      error: { code: 'INVALID_QUERY', message: 'invalid observer query', details: {} },
    }
  }
  const projects: ObserverProject[] = observerProjects(readWorkspaces(ctx))
  try {
    const snapshot = await buildSnapshot({
      source: sourceOf(client, options.timeoutMs),
      projects,
      query,
    })
    return { ok: true, value: snapshot }
  } catch (error) {
    options.log('observer snapshot failed: %s', String(error))
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'observer snapshot failed', details: {} },
    }
  }
}

/**
 * Mount the read-only observer channel.
 * Appears once the connection service and a web server are both present, mirroring plan-usage.
 * @param ctx - plugin context.
 * @param options - configured ReMe endpoint, per-call budget, and host log sink.
 */
export function registerObserverChannel(ctx: Context, options: ObserverChannelOptions): void {
  const client = new ReMeClient(options.endpoint)
  const serve = async (
    svcCtx: Context,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const rejection = svcCtx.connection.requestRejection(req)
    if (rejection !== undefined) {
      res.writeHead(rejection)
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const respond = (status: number, body: string): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(body)
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const endpoint = url.pathname.slice(OBSERVER_CHANNEL.length + 1)
    if (req.method !== 'POST' || !ENDPOINT_PATTERN.test(endpoint)) {
      respond(404, '{}')
      return
    }
    if (
      (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !==
      'application/json'
    ) {
      respond(415, '{}')
      return
    }
    const chunks: Buffer[] = []
    let received = 0
    for await (const raw of req) {
      if (!Buffer.isBuffer(raw)) {
        respond(413, '{}')
        req.destroy()
        return
      }
      received += raw.byteLength
      if (received > MAX_CHANNEL_BODY_BYTES) {
        respond(413, '{}')
        req.destroy()
        return
      }
      chunks.push(raw)
    }
    let envelope:
      | { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown }
      | undefined
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      envelope = isRecord(parsed) ? parsed : undefined
    } catch {
      respond(400, '{}')
      return
    }
    if (
      envelope === undefined ||
      envelope.type !== 'client-request' ||
      typeof envelope.rpcId !== 'string' ||
      envelope.rpcId.length === 0 ||
      envelope.method !== endpoint ||
      typeof envelope.payload !== 'object' ||
      envelope.payload === null
    ) {
      respond(400, '{}')
      return
    }
    const result =
      endpoint === 'snapshot'
        ? await snapshotOf(svcCtx, client, options, envelope.payload)
        : {
            ok: false as const,
            error: {
              code: 'UNKNOWN_ENDPOINT',
              message: `unknown endpoint "${endpoint}"`,
              details: {},
            },
          }
    respond(200, JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result }))
  }

  ctx.inject(['connection', 'webServer'], (svcCtx) => {
    svcCtx.effect(
      () =>
        svcCtx.webServer.register({
          kind: 'prefix',
          path: OBSERVER_CHANNEL,
          handler: (req, res) => serve(svcCtx, req, res),
        }),
      `${OBSERVER_CHANNEL} observer channel`,
    )
  })
}
