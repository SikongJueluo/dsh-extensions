/** @module dsh-crew/protocol */

export const CONFIG_PATH = '/dsh-crew/config'

export const CATALOG_PATH = '/dsh-crew/catalog'

export const ACP_STATUS_PATH = '/dsh-acp-provider/status'

/** One approved model candidate; candidates are tried in listed order. */
export interface RouteTarget {
  provider: string

  model: string

  reasoningEffort?: string

  preset?: string
}

/** One delegation route exposed to the model by name and description. */
export interface DelegationRoute {
  desc: string

  candidates: readonly RouteTarget[]
}

/** The complete delegation policy; `routes` order is the system prompt order. */
export interface CrewPolicy {
  routes: Record<string, DelegationRoute>
}

/** Why the settings page cannot write the policy file. */
export type ConfigReadOnlyReason = 'symlink' | 'permissions'

/** Current file state the settings page renders. */
export interface ConfigReadView {
  file: string

  exists: boolean

  writable: boolean

  reason?: ConfigReadOnlyReason

  revision?: string
  policy?: CrewPolicy

  error?: string
}

/** One compare-and-swap write of the complete policy. */
export interface ConfigWriteRequest {
  revision: string
  policy: CrewPolicy
}

/** Committed revision after a successful write. */
export interface ConfigWriteView {
  revision: string
  policy: CrewPolicy
}

/** Write refusal because the file changed after the client read it. */
export interface ConfigConflictView {
  error: 'conflict'
  revision?: string
  policy?: CrewPolicy
}

/** One reasoning effort a provider advertises for a model. */
export interface CrewEffortView {
  id: string
  name: string
  description?: string
}

/** One model the provider catalog disclosed. */
export interface CrewModelView {
  id: string
  name: string
  efforts: readonly CrewEffortView[]
  defaultEffort?: string
}

/** Live providers the settings page offers in the candidate picker. */
export interface CatalogView {
  providers: readonly { id: string; name: string }[]
}

/** Models advertised by one provider, loaded on demand. */
export interface ProviderCatalogView {
  models: readonly CrewModelView[]
}

/** One ACP backend as the ACP plugin's status route reports it. */
export interface AcpBackendView {
  id: string
  presetId?: string
  status: string
}

/** ACP backends the settings page maps `acp-<id>` providers to. */
export interface AcpStatusView {
  backends: readonly AcpBackendView[]
}
