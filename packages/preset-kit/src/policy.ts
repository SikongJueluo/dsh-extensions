export type PresetFeatureScalar = boolean | string | number

export interface PresetFeatureMap {
  writeAccessUi?: boolean
  handoffDefaultPreset?: string
}

export interface PresetModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface PresetModelPolicy {
  readonly allowProviders?: readonly string[]
  readonly exclusive?: boolean
  readonly default?: PresetModelSelection
}

export interface PresetPolicy {
  readonly models?: PresetModelPolicy
  readonly features?: PresetFeatureMap & Record<string, PresetFeatureScalar | undefined>
}

export interface ResolvedPresetPolicy {
  readonly models?: PresetModelPolicy
  readonly features?: PresetFeatureMap & Record<string, PresetFeatureScalar | undefined>
}

export interface ModelVerdictAllowed {
  readonly allowed: true
}

export interface ModelVerdictDenied {
  readonly allowed: false
  readonly reason: string
}

export type ModelVerdict = ModelVerdictAllowed | ModelVerdictDenied

export interface ExclusiveProviderIndex {
  readonly [provider: string]: readonly string[]
}

export function assertFeatureValues(
  features: Record<string, unknown> | undefined,
): asserts features is Record<string, PresetFeatureScalar | undefined> | undefined {
  if (features === undefined) return
  for (const [name, value] of Object.entries(features)) {
    if (
      value !== undefined &&
      typeof value !== 'boolean' &&
      typeof value !== 'string' &&
      (typeof value !== 'number' || !Number.isFinite(value))
    ) {
      throw new TypeError(`Preset feature "${name}" must be a boolean, string, or number`)
    }
  }
}

export function mergePolicies(
  policies: readonly PresetPolicy[],
  override?: PresetPolicy,
): ResolvedPresetPolicy {
  const models: {
    allowProviders?: readonly string[]
    exclusive?: boolean
    default?: PresetModelSelection
  } = {}
  const featureValues = new Map<string, PresetFeatureScalar>()
  for (const policy of [...policies, ...(override === undefined ? [] : [override])]) {
    if (policy.models !== undefined) {
      if (policy.models.allowProviders !== undefined)
        models.allowProviders = [...policy.models.allowProviders]
      if (policy.models.exclusive !== undefined) models.exclusive = policy.models.exclusive
      if (policy.models.default !== undefined) models.default = { ...policy.models.default }
    }
    if (policy.features !== undefined) {
      assertFeatureValues(policy.features)
      for (const [name, value] of Object.entries(policy.features)) {
        if (value !== undefined) featureValues.set(name, value)
      }
    }
  }
  return {
    ...(Object.keys(models).length === 0 ? {} : { models }),
    ...(featureValues.size === 0 ? {} : { features: Object.fromEntries(featureValues) }),
  }
}

export function exclusiveProviderIndex(
  policies: Readonly<Record<string, ResolvedPresetPolicy>>,
): Record<string, string[]> {
  const ownersByProvider = new Map<string, string[]>()
  for (const [presetId, policy] of Object.entries(policies)) {
    if (!policy.models?.exclusive) continue
    for (const provider of policy.models.allowProviders ?? []) {
      const owners = ownersByProvider.get(provider) ?? []
      owners.push(presetId)
      ownersByProvider.set(provider, owners)
    }
  }
  return Object.fromEntries(ownersByProvider)
}

export function checkProviderPolicy(
  presetId: string | undefined,
  provider: string,
  policies: Readonly<Record<string, ResolvedPresetPolicy>>,
  exclusiveProviders: Readonly<Record<string, readonly string[]>>,
): ModelVerdict {
  const policy = presetId === undefined ? undefined : policies[presetId]
  const allowProviders = policy?.models?.allowProviders
  if (allowProviders !== undefined && !allowProviders.includes(provider)) {
    return {
      allowed: false,
      reason: `Preset "${presetId}" only allows providers: ${allowProviders.join(', ')}`,
    }
  }
  const exclusive = exclusiveProviders[provider]
  if (exclusive !== undefined && (presetId === undefined || !exclusive.includes(presetId))) {
    return {
      allowed: false,
      reason: `Provider "${provider}" is exclusive to presets: ${exclusive.join(', ')}`,
    }
  }
  return { allowed: true }
}

export function checkModelPolicy(
  presetId: string | undefined,
  selection: Pick<PresetModelSelection, 'provider' | 'model'>,
  policies: Readonly<Record<string, ResolvedPresetPolicy>>,
  exclusiveProviders: Readonly<Record<string, readonly string[]>>,
): ModelVerdict {
  return checkProviderPolicy(presetId, selection.provider, policies, exclusiveProviders)
}
