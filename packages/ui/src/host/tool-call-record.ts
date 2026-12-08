/** @module host/tool-call-record */

export type ExternalToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'other'

export type ExternalToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** One file change an external agent reported for a call. */
export interface ExternalToolDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

/** One file an external agent named for a call. */
export interface ExternalToolLocation {
  readonly path: string
  readonly line?: number
}

/**
 * Host-recorded projection of one external tool call or the decision that
 * admitted it. Raw input, output and diff bodies are byte-bounded before they
 * land, and `truncated` stays set once any retained text was cut.
 */
export interface ExternalToolCallRecord {
  readonly toolCallId: string
  readonly phase: 'start' | 'update'
  readonly origin?: 'tool-call' | 'approval'
  readonly approval?: string
  readonly name?: string
  readonly kind?: ExternalToolKind
  readonly status?: ExternalToolStatus
  readonly title?: string
  readonly locations?: readonly ExternalToolLocation[]
  readonly command?: string
  readonly workdir?: string
  readonly description?: string
  readonly rawInput?: string
  readonly output?: string
  readonly diffs?: readonly ExternalToolDiff[]
  readonly truncated?: boolean
}
