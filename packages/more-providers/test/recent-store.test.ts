import { describe, expect, it } from 'vitest'
import {
  createRecentModelHistory,
  prependRecentModel,
  recentProfileKey,
  type RecentModel,
} from '../src/recent-store.js'

interface Profile {
  models: RecentModel[]
}

function tableFixture() {
  const records = new Map<string, Profile>()
  const writes: { key: string; value: Profile }[] = []
  let failNext = false
  return {
    records,
    writes,
    table: {
      get(key: string): Profile | undefined {
        return records.get(key)
      },
      async put(key: string, value: Profile): Promise<void> {
        if (failNext) {
          failNext = false
          throw new Error('write failed')
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 2)
        })
        records.set(key, value)
        writes.push({ key, value })
      },
    },
    failNextWrite(): void {
      failNext = true
    },
  }
}

const model = (provider: string, id: string, usedAt: number): RecentModel => ({
  provider,
  model: id,
  usedAt,
})

describe('recent model history', () => {
  it('refreshes the same route/model to the front and retains only five unique pairs', () => {
    const history = [
      model('p', 'one', 1),
      model('p', 'two', 2),
      model('p', 'three', 3),
      model('p', 'four', 4),
      model('p', 'five', 5),
    ]

    expect(prependRecentModel(history, model('p', 'three', 6))).toEqual([
      model('p', 'three', 6),
      model('p', 'one', 1),
      model('p', 'two', 2),
      model('p', 'four', 4),
      model('p', 'five', 5),
    ])
    expect(prependRecentModel(history, model('p', 'six', 7))).toEqual([
      model('p', 'six', 7),
      ...history.slice(0, 4),
    ])
  })

  it('serializes concurrent updates without dropping intermediate model identities', async () => {
    const fixture = tableFixture()
    const history = createRecentModelHistory(fixture.table, 'profile-a')

    await Promise.all([
      history.record('provider-a', 'model-1', 1),
      history.record('provider-b', 'model-2', 2),
      history.record('provider-a', 'model-3', 3),
    ])

    expect(history.list()).toEqual([
      model('provider-a', 'model-3', 3),
      model('provider-b', 'model-2', 2),
      model('provider-a', 'model-1', 1),
    ])
    expect(fixture.writes).toHaveLength(3)
  })

  it('survives reopening the history over the same profile record', async () => {
    const fixture = tableFixture()
    const first = createRecentModelHistory(fixture.table, 'profile-a')
    await first.record('provider', 'model', 11)
    await first.close()

    const reopened = createRecentModelHistory(fixture.table, 'profile-a')
    expect(reopened.list()).toEqual([model('provider', 'model', 11)])
    await reopened.close()
  })

  it('separates profiles and DSH homes without lossy name sanitization', () => {
    const profileA = recentProfileKey({ DSH_HOME: '/tmp/dsh-a', DSH_PROFILE: 'work/a' })
    const profileB = recentProfileKey({ DSH_HOME: '/tmp/dsh-a', DSH_PROFILE: 'work?a' })
    const profileC = recentProfileKey({ DSH_HOME: '/tmp/dsh-b', DSH_PROFILE: 'work/a' })

    expect(profileA).toMatch(/^[0-9a-f]{64}$/u)
    expect(new Set([profileA, profileB, profileC]).size).toBe(3)
  })

  it('surfaces failed persistence and remains usable for a later write', async () => {
    const fixture = tableFixture()
    const history = createRecentModelHistory(fixture.table, 'profile-a')
    fixture.failNextWrite()

    await expect(history.record('provider', 'failed', 1)).rejects.toThrow('write failed')
    await history.record('provider', 'committed', 2)

    expect(history.list()).toEqual([model('provider', 'committed', 2)])
  })
})
