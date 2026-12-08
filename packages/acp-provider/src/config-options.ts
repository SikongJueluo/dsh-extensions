import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { AcpClient } from './transport.js'

const id = z.string().min(1)
const entry = z.object({ value: id, name: z.string() })
const group = z.object({ options: z.array(entry) })
const select = z.object({ currentValue: id, options: z.array(z.union([entry, group])) })
const options = z.object({
  configOptions: z
    .array(z.looseObject({ id, category: z.string().nullish(), type: z.string().optional() }))
    .nullish(),
})
const legacy = z.object({
  models: z
    .object({
      currentModelId: id,
      availableModels: z.array(z.object({ modelId: id, name: z.string() })),
    })
    .nullish(),
  modes: z
    .object({ currentModeId: id, availableModes: z.array(z.object({ id, name: z.string() })) })
    .nullish(),
})

type Category = 'model' | 'mode' | 'thought_level'

export function configSelect(wire: unknown, category: Category) {
  const all = options.parse(wire).configOptions ?? []
  const selects = all.filter((item) => item.type === 'select' || item.type === undefined)
  const match =
    selects.find((item) => item.category === category) ??
    selects.find(
      (item) =>
        !item.category &&
        (item.id === category || (category === 'thought_level' && item.id === 'reasoning_effort')),
    )
  if (!match) return undefined
  const parsed = select.parse(match)
  return {
    id: match.id,
    current: parsed.currentValue,
    entries: parsed.options
      .flatMap((item) => ('options' in item ? item.options : [item]))
      .map(({ value, name }) => ({ id: value, name })),
  }
}

function unsupported(category: Category, value: string): LlmError {
  if (category === 'mode')
    return new LlmError(
      `ACP backend does not support permission mode ${value}`,
      'UNSUPPORTED_OPTION',
    )
  if (category === 'model')
    return new LlmError(`ACP session does not advertise model ${value}`, 'UNKNOWN_MODEL')
  return new LlmError(
    `ACP session does not support reasoning effort ${value}`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

export class SessionControls {
  private readonly legacy
  private config: unknown

  constructor(wire: unknown) {
    this.legacy = legacy.parse(wire)
    this.config = wire
  }

  async set(
    client: AcpClient,
    sessionId: string,
    category: Category,
    value: string,
  ): Promise<unknown> {
    const selector = configSelect(this.config, category)
    if (selector) {
      if (!selector.entries.some((item) => item.id === value)) throw unsupported(category, value)
      if (selector.current === value) return this.config
      const result = await client.request('session/set_config_option', {
        sessionId,
        configId: selector.id,
        value,
      })
      this.config = result
      const confirmed = configSelect(result, category)
      if (confirmed?.id !== selector.id || confirmed.current !== value) {
        throw new LlmError(`ACP did not confirm ${selector.id}=${value}`, 'INVALID_RESPONSE')
      }
      return this.config
    }
    const { models, modes } = this.legacy
    if (category === 'model' && models?.availableModels.some((item) => item.modelId === value)) {
      if (models.currentModelId !== value) {
        await client.request('session/set_model', { sessionId, modelId: value })
        models.currentModelId = value
      }
      return this.config
    }
    if (category === 'mode' && modes?.availableModes.some((item) => item.id === value)) {
      if (modes.currentModeId !== value) {
        await client.request('session/set_mode', { sessionId, modeId: value })
        modes.currentModeId = value
      }
      return this.config
    }
    throw unsupported(category, value)
  }
}
