import { AcpProviderService } from './service.js'

export { Config, type BackendConfig } from './config.js'
export { AcpProviderService }
export type {
  AcpBackendSpec,
  AcpCatalog,
  AcpCatalogModel,
  AcpDialect,
  AcpToolsConfig,
  ExternalCommandApprovalEvidence,
} from './types.js'
export const name = 'dsh-acp-provider'
export const inject = AcpProviderService.inject
export default AcpProviderService
