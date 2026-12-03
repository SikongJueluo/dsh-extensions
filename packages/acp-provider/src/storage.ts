import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { MappingStore, SessionMapping } from './types.js'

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

function key(backendId: string, sessionId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([backendId, sessionId]))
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
