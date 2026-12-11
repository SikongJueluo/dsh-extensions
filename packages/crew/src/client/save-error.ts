/**
 * Helpers that turn a policy validation message into a field location and refresh ACP presets
 * before a write, so the page can show errors beside the offending control and never commit a
 * fallback preset.
 * @module dsh-crew/client/save-error
 */
import type { AcpStatusOutcome } from './api.js'
import type { RouteTarget } from '../protocol.js'

/** Where a `400` validation message points inside the draft. */
export interface SaveErrorLocation {
  routeId?: string
  candidateIndex?: number
  detail: string
}

const ROUTE_PATH =
  /^config\.routes\.([a-z][a-z0-9_-]*)(?:\.candidates\[(\d+)\])?(?:\.[A-Za-z][A-Za-z0-9_]*)?(?::|\s|$)/u

/**
 * Split the host's `config.routes.<id>[.candidates[<i>]]` prefix from a validation message.
 * @param message - The `error` text a `400` response carried.
 * @returns The matched route and candidate index, with the untouched message as detail.
 */
export function parseSaveError(message: string): SaveErrorLocation {
  const match = ROUTE_PATH.exec(message.trim())
  if (match === null) return { detail: message }
  const routeId = match[1]
  const index = match[2]
  return {
    ...(routeId === undefined ? {} : { routeId }),
    ...(index === undefined ? {} : { candidateIndex: Number(index) }),
    detail: message,
  }
}

/**
 * Resolve ACP presets only from a successful status read with a matching backend. Any other
 * outcome keeps the candidate as written, so a transient status failure never rewrites a preset
 * or invents one.
 * @param candidates - Route candidates in their listed order.
 * @param outcome - ACP status read result, when it has been attempted.
 * @returns A new list with ACP presets resolved from the backend ids.
 */
export function resolvePresets(
  candidates: readonly RouteTarget[],
  outcome: AcpStatusOutcome | undefined,
): RouteTarget[] {
  if (outcome?.kind !== 'ok') return [...candidates]
  return candidates.map((target) => {
    if (!target.provider.startsWith('acp-')) return target
    const backend = outcome.status.backends.find((entry) => target.provider === `acp-${entry.id}`)
    if (backend === undefined) return target
    return { ...target, preset: backend.presetId ?? target.provider }
  })
}

/**
 * Whether a candidate targets an ACP provider without a preset, so the page can wait for the
 * status read instead of saving a policy the ACP adapter would reject.
 * @param candidates - Route candidates to scan.
 * @returns True when an `acp-` provider still needs its preset.
 */
export function acpCandidatesNeedStatus(candidates: readonly RouteTarget[]): boolean {
  return candidates.some(
    (target) =>
      target.provider.startsWith('acp-') && (target.preset === undefined || target.preset === ''),
  )
}

/**
 * Whether any candidate targets an ACP provider.
 * @param candidates - Route candidates to scan.
 * @returns True when an `acp-` provider is present.
 */
export function hasAcpCandidate(candidates: readonly RouteTarget[]): boolean {
  return candidates.some((target) => target.provider.startsWith('acp-'))
}

/**
 * Whether a write must stop because ACP presets cannot be resolved from the status read.
 * @param candidates - Candidates about to be sent.
 * @param outcome - ACP status read result.
 * @returns True when a candidate still lacks its preset after a non-successful read.
 */
export function acpSaveBlocked(
  candidates: readonly RouteTarget[],
  outcome: AcpStatusOutcome | undefined,
): boolean {
  return outcome?.kind !== 'ok' && acpCandidatesNeedStatus(candidates)
}
