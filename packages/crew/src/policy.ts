/**
 * Strict validation of the delegation policy document.
 * @module dsh-crew/policy
 */
import { ConfigError } from '@dsh-extensions/config'
import type { CrewPolicy, DelegationRoute, RouteTarget } from './protocol.js'

const ROOT_KEYS = new Set(['routes'])
const ROUTE_KEYS = new Set(['desc', 'candidates'])
const CANDIDATE_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'preset'])
const ROUTE_ID = /^[a-z][a-z0-9_-]*$/u
const MAX_ROUTE_ID_LENGTH = 40
const FORBIDDEN_ROUTE_IDS = new Set(['__proto__', 'constructor', 'prototype'])

function fail(path: string, message: string): never {
  throw new ConfigError(`${path}: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) return fail(path, 'expected an object')
  return value
}

function rejectUnknown(raw: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail(path, `unknown key "${key}"`)
  }
}

function requiredString(raw: Record<string, unknown>, key: string, path: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(`${path}.${key}`, 'expected a non-empty string')
  }
  return value.trim()
}

function optionalString(
  raw: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = raw[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(`${path}.${key}`, 'expected a non-empty string')
  }
  return value.trim()
}

export function parseCrewPolicy(document: unknown): CrewPolicy {
  const root = asRecord(document, 'config')
  rejectUnknown(root, ROOT_KEYS, 'config')
  const rawRoutes = asRecord(root.routes, 'config.routes')
  const entries = Object.entries(rawRoutes)
  if (entries.length === 0) fail('config.routes', 'needs at least one route')
  const routes: Record<string, DelegationRoute> = {}
  for (const [id, routeValue] of entries) {
    const path = `config.routes.${id}`
    if (!ROUTE_ID.test(id) || id.length > MAX_ROUTE_ID_LENGTH) {
      fail(
        'config.routes',
        `route id "${id}" must start with a lowercase letter and contain only lowercase letters, digits, "_" or "-" (at most ${MAX_ROUTE_ID_LENGTH} characters)`,
      )
    }
    if (FORBIDDEN_ROUTE_IDS.has(id)) fail(path, `"${id}" is not a usable route id`)
    const raw = asRecord(routeValue, path)
    rejectUnknown(raw, ROUTE_KEYS, path)
    const desc = requiredString(raw, 'desc', path)
    const rawCandidates = raw.candidates
    if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
      fail(`${path}.candidates`, 'needs at least one candidate')
    }
    const candidates = rawCandidates.map((candidate, index) => {
      const candidatePath = `${path}.candidates[${index}]`
      const record = asRecord(candidate, candidatePath)
      rejectUnknown(record, CANDIDATE_KEYS, candidatePath)
      const provider = requiredString(record, 'provider', candidatePath)
      const model = requiredString(record, 'model', candidatePath)
      const reasoningEffort = optionalString(record, 'reasoningEffort', candidatePath)
      const preset = optionalString(record, 'preset', candidatePath)
      const target: RouteTarget = { provider, model }
      if (reasoningEffort !== undefined) target.reasoningEffort = reasoningEffort
      if (preset !== undefined) target.preset = preset
      return target
    })
    routes[id] = { desc, candidates }
  }
  return { routes }
}
