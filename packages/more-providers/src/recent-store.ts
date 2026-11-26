/** @module dsh-more-providers/recent-store */
import { createHash } from 'node:crypto'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'

const MAX_RECENT_MODELS = 5

const recentModelSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    usedAt: z.number().int().nonnegative(),
  })
  .strict()

const recentProfileSchema = z
  .object({
    models: z.array(recentModelSchema).max(MAX_RECENT_MODELS),
  })
  .strict()

type RecentProfile = z.infer<typeof recentProfileSchema>

const RECENT_DOMAIN = defineDomain({
  name: 'dsh_more_providers_recent',
  version: 1,
  tables: {
    profiles: domainTable<string, RecentProfile>(recentProfileSchema),
  },
})

export interface RecentModel {
  provider: string
  model: string
  usedAt: number
}

export interface RecentModelHistory {
  list: () => RecentModel[]
  record: (provider: string, model: string, usedAt?: number) => Promise<void>
  close: () => Promise<void>
}

interface RecentProfileTable {
  get(key: string): RecentProfile | undefined
  put(key: string, value: RecentProfile): Promise<void>
}

export function recentProfileKey(environment: NodeJS.ProcessEnv = process.env): string {
  const profileValue = environment.DSH_PROFILE?.trim()
  const profile = profileValue === undefined || profileValue === '' ? 'default' : profileValue
  return createHash('sha256')
    .update(resolveDshHome(undefined, environment))
    .update('\0')
    .update(profile)
    .digest('hex')
}

export function prependRecentModel(
  current: readonly RecentModel[],
  next: RecentModel,
): RecentModel[] {
  return [
    { ...next },
    ...current.filter((entry) => entry.provider !== next.provider || entry.model !== next.model),
  ].slice(0, MAX_RECENT_MODELS)
}

export function createRecentModelHistory(
  table: RecentProfileTable,
  profileKey: string,
): RecentModelHistory {
  let writes = Promise.resolve()
  let closed = false

  const list = (): RecentModel[] =>
    (table.get(profileKey)?.models ?? []).map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      usedAt: entry.usedAt,
    }))

  const record = (provider: string, model: string, usedAt = Date.now()): Promise<void> => {
    if (closed) return Promise.reject(new Error('recent model history is closed'))
    const write = writes.then(() => {
      const models = prependRecentModel(table.get(profileKey)?.models ?? [], {
        provider,
        model,
        usedAt,
      })
      return table.put(profileKey, { models })
    })
    writes = write.then(
      () => undefined,
      () => undefined,
    )
    return write
  }

  return {
    list: () => list(),
    record: (provider, model, usedAt) => record(provider, model, usedAt),
    close: async () => {
      closed = true
      await writes
    },
  }
}

export async function openRecentModelHistory(
  ctx: Context,
  profileKey = recentProfileKey(),
): Promise<RecentModelHistory> {
  const domain: Domain<typeof RECENT_DOMAIN> = await ctx.storageDomain.open(RECENT_DOMAIN)
  const history = createRecentModelHistory(domain.table('profiles'), profileKey)
  return {
    list: () => history.list(),
    record: (provider, model, usedAt) => history.record(provider, model, usedAt),
    close: async () => {
      await history.close()
      await domain.close()
    },
  }
}
