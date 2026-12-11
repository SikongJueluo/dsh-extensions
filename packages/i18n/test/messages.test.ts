import { describe, expect, it } from 'vitest'
import { defineMessages, registerMessages } from '../src/index.js'

const messages = defineMessages({
  nav: { zh: '委派路由', en: 'Delegation routes' },
  save: { zh: '保存', en: 'Save' },
})

describe('defineMessages', () => {
  it('keeps every catalog entry with both languages', () => {
    expect(messages.nav.zh).toBe('委派路由')
    expect(messages.nav.en).toBe('Delegation routes')
    expect(messages.save.en).toBe('Save')
  })
})

describe('registerMessages', () => {
  it('registers both languages under the namespace and binds a translator', () => {
    const registered: { namespace: string; dictionaries: unknown }[] = []
    const bound: string[] = []
    const ctx = {
      effect(run: () => unknown) {
        run()
      },
      locale: {
        register(
          namespace: string,
          dictionaries: { zh: Record<string, string>; en: Record<string, string> },
        ) {
          registered.push({ namespace, dictionaries })
          return () => {}
        },
        bind(namespace: string) {
          bound.push(namespace)
          return (key: string, params?: Record<string, unknown>) =>
            params === undefined
              ? `${namespace}:${key}`
              : `${namespace}:${key}:${String(params.name)}`
        },
      },
    }

    const t = registerMessages(ctx, 'dsh-crew', messages)

    expect(registered).toEqual([
      {
        namespace: 'dsh-crew',
        dictionaries: {
          zh: { nav: '委派路由', save: '保存' },
          en: { nav: 'Delegation routes', save: 'Save' },
        },
      },
    ])
    expect(bound).toEqual(['dsh-crew'])
    expect(t('nav')).toBe('dsh-crew:nav')
    expect(t('nav', { name: 'execute' })).toBe('dsh-crew:nav:execute')
    // @ts-expect-error - unknown message ids are rejected at compile time
    expect(t('nva')).toBe('dsh-crew:nva')
  })
})

// @ts-expect-error - English text is required for every entry
const missingEnglish = defineMessages({ nav: { zh: '委派路由' } })
void missingEnglish
