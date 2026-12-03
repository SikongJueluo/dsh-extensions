import { Config } from './config.js'
import { PresetKitService } from './service.js'

export { Config }
export type { Config as PresetKitConfig } from './config.js'
export { PresetKitService }
export type { DefinePresetOptions, PresetKitSnapshot } from './service.js'
export {
  assertFeatureValues,
  checkModelPolicy,
  checkProviderPolicy,
  exclusiveProviderIndex,
  mergePolicies,
} from './policy.js'
export type {
  ExclusiveProviderIndex,
  ModelVerdict,
  ModelVerdictAllowed,
  ModelVerdictDenied,
  PresetFeatureMap,
  PresetFeatureScalar,
  PresetModelPolicy,
  PresetModelSelection,
  PresetPolicy,
  ResolvedPresetPolicy,
} from './policy.js'

export const name = 'dsh-preset-kit'
export const inject = PresetKitService.inject
export default PresetKitService
