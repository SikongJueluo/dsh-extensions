/** @module dsh-extensions/i18n */

/** One message rendered in every shipped language. */
export interface MessageEntry {
  readonly zh: string
  readonly en: string
}

/** Flat message id to translations; every entry carries both languages. */
export type MessageCatalog = Record<string, MessageEntry>

/**
 * Declare a catalog whose keys are the zh ids and require the same keys in English.
 * @param messages - Message entries keyed by message id.
 * @returns The same object with its literal key set preserved.
 */
export function defineMessages<const M extends MessageCatalog>(messages: M): M {
  return messages
}

/** Locale surface read from the client context; matches the shared client contract. */
export interface LocaleServiceLike {
  register(
    namespace: string,
    dictionaries: { zh: Record<string, string>; en: Record<string, string> },
  ): () => void
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string
}

/** Client context surface these helpers need; the real context satisfies it. */
export interface LocaleContextLike {
  locale: LocaleServiceLike
  effect(effect: () => unknown, label?: string): void
}

/**
 * Register both languages under one namespace and bind its translator.
 * @param ctx - Client context carrying the locale service.
 * @param namespace - Locale namespace owned by the calling plugin.
 * @param messages - Catalog declared with {@link defineMessages}.
 * @returns A translator that only accepts the catalog's keys.
 */
export function registerMessages<M extends MessageCatalog>(
  ctx: LocaleContextLike,
  namespace: string,
  messages: M,
): (key: keyof M & string, params?: Record<string, unknown>) => string {
  const zh: Record<string, string> = {}
  const en: Record<string, string> = {}
  for (const [key, entry] of Object.entries(messages)) {
    zh[key] = entry.zh
    en[key] = entry.en
  }
  ctx.effect(() => ctx.locale.register(namespace, { zh, en }), `${namespace}: locale`)
  const translate = ctx.locale.bind(namespace)
  return (key, params) => translate(key, params)
}
