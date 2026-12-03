import Schema from '@deepseek-ai/schemastery'
import type { PresetPolicy } from './policy.js'

export interface Config {
  policies: Record<string, PresetPolicy>
}

const featureValue = Schema.union([Schema.boolean(), Schema.number(), Schema.string()])
const optionalProviders = Schema.union([Schema.never(), Schema.array(Schema.string())])
const optionalModelDefault = Schema.union([
  Schema.never(),
  Schema.object({
    provider: Schema.string().required(),
    model: Schema.string().required(),
    reasoningEffort: Schema.string(),
  }),
])

export const Config = Schema.object({
  policies: Schema.dict(
    Schema.object({
      models: Schema.object({
        allowProviders: optionalProviders,
        exclusive: Schema.boolean(),
        default: optionalModelDefault,
      }),
      features: Schema.dict(featureValue),
    }),
  )
    .default({})
    .description('Per-preset policies that override plugin-registered defaults.'),
})
