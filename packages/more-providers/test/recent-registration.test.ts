import { Context } from '@deepseek-ai/cordis'
import type { ModelSectionContribution } from 'dsh-preset-kit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MoreProvidersClientContext } from '../src/client/context.js'
import { registerRecentModels } from '../src/client/recent.js'

const roots: Context[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await root.fiber.dispose()
})

function provide(ctx: Context, name: string, value: unknown): void {
  const reflect = (ctx as unknown as { reflect: { provide(name: string, value: unknown): void } })
    .reflect
  reflect.provide(name, value)
}

function clientContext(): Context {
  const ctx = new Context()
  roots.push(ctx)
  provide(ctx, 'slots', {
    inject: (_name: string, register: () => void) => {
      register()
    },
    register: () => {},
  })
  provide(ctx, 'locale', { register: () => () => {}, bind: () => (key: string) => key })
  provide(ctx, 'remote', {
    session: {
      modelCatalog: async () => ({ ok: true, value: { groups: [] } }),
      selectModel: async () => ({ ok: true }),
    },
  })
  return ctx
}

function sectionsService(sections: ModelSectionContribution[]): {
  register(section: ModelSectionContribution): () => void
} {
  return {
    register(section: ModelSectionContribution): () => void {
      sections.push(section)
      return () => {
        sections.splice(sections.indexOf(section), 1)
      }
    },
  }
}

describe('Recent model section registration', () => {
  it('registers through the optional modelSections service and unloads with its scope', async () => {
    const ctx = clientContext()
    const sections: ModelSectionContribution[] = []
    provide(ctx, 'modelSections', sectionsService(sections))

    registerRecentModels(ctx as unknown as MoreProvidersClientContext)
    await vi.waitFor(() => expect(sections).toHaveLength(1))
    expect(sections[0]?.id).toBe('more-providers.recent-models')
    expect(sections[0]?.title).toBeTypeOf('function')

    await ctx.fiber.dispose()
    roots.splice(roots.indexOf(ctx), 1)
    expect(sections).toEqual([])
  })

  it('activates the section only when the host provides modelSections', async () => {
    const ctx = clientContext()
    const sections: ModelSectionContribution[] = []
    registerRecentModels(ctx as unknown as MoreProvidersClientContext)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(sections).toEqual([])

    provide(ctx, 'modelSections', sectionsService(sections))
    await vi.waitFor(() => expect(sections).toHaveLength(1))
  })
})
