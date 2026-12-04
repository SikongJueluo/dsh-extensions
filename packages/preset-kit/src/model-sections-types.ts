import type {} from '@deepseek-ai/cordis'

export interface ModelSectionRef {
  readonly provider: string
  readonly model: string
}

export interface ModelSectionRequest {
  readonly sessionId: string
  readonly signal: AbortSignal
}

export interface ModelSectionContribution {
  readonly id: string
  readonly title: string | (() => string)
  load(request: ModelSectionRequest): Promise<readonly ModelSectionRef[]>
  subscribe?(sessionId: string, invalidate: () => void): () => void
}

export interface ModelSectionsService {
  register(contribution: ModelSectionContribution): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelSections?: ModelSectionsService
  }
}
