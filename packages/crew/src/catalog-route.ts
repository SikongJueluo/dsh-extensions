/**
 * Live provider and model catalog behind the candidate pickers.
 * @module dsh-crew/catalog-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  CATALOG_PATH,
  type CatalogView,
  type CrewEffortView,
  type CrewModelView,
  type ProviderCatalogView,
} from './protocol.js'

const ERROR_TEXT_LIMIT = 500

/** The LLM catalog reads this route performs, detached from the rest of the Context. */
export interface CatalogSource {
  llm: Pick<Context['llm'], 'listProviders' | 'listModels' | 'resolveModelInfo'>
}

/** One catalog read: the view to render, or the refusal status and message. */
export type CatalogOutcome =
  | { status: 200; body: CatalogView | ProviderCatalogView }
  | { status: 404 | 502; body: { error: string } }

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const single = message.replaceAll(/\s+/gu, ' ').trim()
  return single.length > ERROR_TEXT_LIMIT ? `${single.slice(0, ERROR_TEXT_LIMIT - 1)}…` : single
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function requestedProvider(req: IncomingMessage): string | undefined {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const segment = pathname.slice(CATALOG_PATH.length + 1)
  if (segment === '') return undefined
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

async function modelsOf(ctx: CatalogSource, provider: string): Promise<CrewModelView[]> {
  const models = await ctx.llm.listModels(provider)
  return Promise.all(
    models.map(async (model) => {
      const resolved = await ctx.llm.resolveModelInfo(provider, model.id)
      const reasoning = resolved.reasoning
      const efforts = (reasoning?.efforts ?? []).map((effort) => {
        const view: CrewEffortView = { id: effort.id, name: effort.name }
        if (effort.description !== undefined) view.description = effort.description
        return view
      })
      const view: CrewModelView = { id: model.id, name: model.name, efforts }
      if (reasoning?.defaultEffort !== undefined) view.defaultEffort = reasoning.defaultEffort
      return view
    }),
  )
}

export async function readCatalogView(
  ctx: CatalogSource,
  provider?: string,
): Promise<CatalogOutcome> {
  if (provider === undefined) {
    const providers = ctx.llm.listProviders().map(({ id, name }) => ({ id, name }))
    return { status: 200, body: { providers } }
  }
  if (!ctx.llm.listProviders().some((entry) => entry.id === provider)) {
    return { status: 404, body: { error: 'unknown provider' } }
  }
  try {
    return { status: 200, body: { models: await modelsOf(ctx, provider) } }
  } catch (error) {
    return { status: 502, body: { error: describe(error) } }
  }
}

async function serveCatalog(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.writeHead(rejection, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
    return
  }
  if (req.method !== 'GET') {
    res.writeHead(405, {
      allow: 'GET',
      'content-type': 'text/plain',
      'cache-control': 'no-store',
    })
    res.end('method not allowed')
    return
  }
  const outcome = await readCatalogView(ctx, requestedProvider(req))
  send(res, outcome.status, outcome.body)
}

/** Serve the live provider list and one provider's models under `/dsh-crew/catalog`. */
export function registerCatalogRoutes(ctx: Context): void {
  ctx.inject(['connection', 'webServer'], (svcCtx) => {
    svcCtx.effect(() => {
      const listDispose = svcCtx.webServer.register({
        kind: 'exact',
        path: CATALOG_PATH,
        handler: (req, res) => serveCatalog(svcCtx, req, res),
      })
      const providerDispose = svcCtx.webServer.register({
        kind: 'prefix',
        path: CATALOG_PATH,
        handler: (req, res) => serveCatalog(svcCtx, req, res),
      })
      return () => {
        providerDispose()
        listDispose()
      }
    }, `${CATALOG_PATH} routes`)
  })
}
