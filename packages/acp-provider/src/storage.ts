import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { AcpCatalog, MappingStore, SessionMapping } from './types.js'

const spec = defineDomain({
  name: 'acp_provider',
  version: 1,
  tables: {
    sessions: domainTable<string, SessionMapping>(
      z.object({
        backendId: z.string().min(1),
        acpSessionId: z.string().min(1),
        cwd: z.string().min(1),
        updatedAt: z.number(),
      }),
    ),
  },
})

const effort = z.object({ id: z.string().min(1), name: z.string() })

const catalogSchema = z.object({
  models: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      efforts: z.array(effort).optional(),
      defaultEffort: z.string().optional(),
    }),
  ),
  defaultModel: z.string().optional(),
  defaultEffort: z.string().optional(),
  contextWindow: z.number().optional(),
  promptCapabilities: z
    .object({ image: z.boolean().optional(), embeddedContext: z.boolean().optional() })
    .optional(),
})

interface CatalogRow {
  backendId: string
  command: string
  args: string[]
  catalog: AcpCatalog
  updatedAt: number
}

const catalogSpec = defineDomain({
  name: 'acp_provider_catalog',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    catalogs: domainTable<string, CatalogRow>(
      z.object({
        backendId: z.string().min(1),
        command: z.string().min(1),
        args: z.array(z.string()),
        catalog: catalogSchema,
        updatedAt: z.number(),
      }),
    ),
  },
})

function key(backendId: string, sessionId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([backendId, sessionId]))
    .digest('hex')
}

function catalogKey(backendId: string, command: string, args: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([backendId, command, args]))
    .digest('hex')
}

export async function openMappings(ctx: Context): Promise<MappingStore> {
  const domain = await ctx.storageDomain.open(spec)
  ctx.effect(() => () => domain.close(), 'ACP session mappings')
  const table = domain.table('sessions')
  return {
    async get(backendId, sessionId) {
      return table.get(key(backendId, sessionId))
    },
    put(sessionId, row) {
      return table.put(key(row.backendId, sessionId), row)
    },
  }
}

export interface CatalogCache {
  get(backendId: string, command: string, args: readonly string[]): Promise<AcpCatalog | undefined>
  put(
    backendId: string,
    command: string,
    args: readonly string[],
    catalog: AcpCatalog,
  ): Promise<void>
}

export const NO_CATALOG_CACHE: CatalogCache = {
  get: () => Promise.resolve(undefined),
  put: () => Promise.resolve(),
}

export async function openCatalogCache(ctx: Context): Promise<CatalogCache> {
  const domain = await ctx.storageDomain.open(catalogSpec)
  ctx.effect(() => () => domain.close(), 'ACP catalog cache')
  const table = domain.table('catalogs')
  return {
    async get(backendId, command, args) {
      return table.get(catalogKey(backendId, command, args))?.catalog
    },
    async put(backendId, command, args, catalog) {
      await table.put(catalogKey(backendId, command, args), {
        backendId,
        command,
        args: [...args],
        catalog,
        updatedAt: Date.now(),
      })
    },
  }
}
