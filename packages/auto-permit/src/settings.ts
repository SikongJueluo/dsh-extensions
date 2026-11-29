import type { Context, Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { TrustedWrappersSchema } from './wrappers.js'
import type { TrustedWrappers } from './wrappers.js'

export const DEFAULT_JUDGE_TIMEOUT_MS = 45_000

export interface AutoPermitSettings {
  enabled: boolean

  provider: string

  model: string

  reasoningEffort?: string

  timeoutMs?: number

  trustedWrappers?: TrustedWrappers
}

export interface Config {
  enabled: Volatile<boolean>
  provider: Volatile<string>
  model: Volatile<string>
  reasoningEffort?: Volatile<string | undefined>
  timeoutMs: Volatile<number>
  trustedWrappers: Volatile<TrustedWrappers>
}

export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(true)
    .volatile()
    .description(
      'Master switch. With no judge route configured the plugin never claims an approval.',
    ),
  provider: Schema.string()
    .default('')
    .volatile()
    .description('Judge model provider (llm route id). Configure from the Web Settings page.'),
  model: Schema.string()
    .default('')
    .volatile()
    .description('Judge model id. Configure from the Web Settings page.'),
  reasoningEffort: Schema.string()
    .volatile()
    .description('Optional reasoning effort for the judge model.'),
  timeoutMs: Schema.natural()
    .min(1)
    .max(2 ** 31 - 1)
    .default(DEFAULT_JUDGE_TIMEOUT_MS)
    .volatile()
    .description(
      'Total time in milliseconds for one approval investigation before asking the user.',
    ),
  trustedWrappers: TrustedWrappersSchema,
})

export function registerSettings(_ctx: Context, config: Config): () => AutoPermitSettings {
  return () => ({
    enabled: config.enabled.get(),
    provider: config.provider.get(),
    model: config.model.get(),
    reasoningEffort: config.reasoningEffort?.get(),
    timeoutMs: config.timeoutMs.get(),
    trustedWrappers: config.trustedWrappers.get(),
  })
}

export function routeConfigured(settings: AutoPermitSettings): boolean {
  return settings.enabled && settings.provider !== '' && settings.model !== ''
}
