import { describe, expect, it } from 'vitest'
import {
  acpCandidatesNeedStatus,
  acpSaveBlocked,
  hasAcpCandidate,
  parseSaveError,
  resolvePresets,
} from './save-error.js'
import { resetSaveStateOnEdit } from './save-state.js'
import type { AcpStatusOutcome } from './api.js'
import type { RouteTarget } from '../protocol.js'

const ACP_STATUS: AcpStatusOutcome = {
  kind: 'ok',
  status: { backends: [{ id: 'qoder', presetId: 'custom-qoder', status: 'ready' }] },
}

const NO_PRESET_BACKEND: AcpStatusOutcome = {
  kind: 'ok',
  status: { backends: [{ id: 'qoder', status: 'ready' }] },
}

const ACP_ABSENT: AcpStatusOutcome = { kind: 'absent' }
const ACP_FAILED: AcpStatusOutcome = { kind: 'failed', message: 'HTTP 502' }

describe('parseSaveError', () => {
  it('reads a route-level path', () => {
    expect(parseSaveError('config.routes.execute.desc: expected a string')).toEqual({
      routeId: 'execute',
      detail: 'config.routes.execute.desc: expected a string',
    })
  })

  it('reads a candidate path with its index', () => {
    expect(
      parseSaveError('config.routes.review.candidates[1].model: expected a non-empty string'),
    ).toEqual({
      routeId: 'review',
      candidateIndex: 1,
      detail: 'config.routes.review.candidates[1].model: expected a non-empty string',
    })
  })

  it('keeps the route id when the message continues after it', () => {
    expect(parseSaveError('config.routes.execute: unknown key "extra"')).toEqual({
      routeId: 'execute',
      detail: 'config.routes.execute: unknown key "extra"',
    })
  })

  it('keeps an unrelated message as plain detail', () => {
    expect(parseSaveError('the configuration file does not exist')).toEqual({
      detail: 'the configuration file does not exist',
    })
  })
})

describe('resolvePresets', () => {
  it('prefers the backend presetId for an ACP candidate', () => {
    const candidates: RouteTarget[] = [{ provider: 'acp-qoder', model: 'qwen3-coder' }]
    expect(resolvePresets(candidates, ACP_STATUS)).toEqual([
      { provider: 'acp-qoder', model: 'qwen3-coder', preset: 'custom-qoder' },
    ])
  })

  it('falls back to the provider id when the backend reports no presetId', () => {
    const candidates: RouteTarget[] = [{ provider: 'acp-qoder', model: 'qwen3-coder' }]
    expect(resolvePresets(candidates, NO_PRESET_BACKEND)).toEqual([
      { provider: 'acp-qoder', model: 'qwen3-coder', preset: 'acp-qoder' },
    ])
  })

  it('keeps an existing preset when the status failed', () => {
    const candidates: RouteTarget[] = [
      { provider: 'acp-qoder', model: 'qwen3-coder', preset: 'user-preset' },
    ]
    expect(resolvePresets(candidates, ACP_FAILED)).toEqual(candidates)
  })

  it('keeps an existing preset when the ACP plugin is absent', () => {
    const candidates: RouteTarget[] = [
      { provider: 'acp-qoder', model: 'qwen3-coder', preset: 'user-preset' },
    ]
    expect(resolvePresets(candidates, ACP_ABSENT)).toEqual(candidates)
  })

  it('keeps a candidate without a preset unresolved instead of inventing one', () => {
    const candidates: RouteTarget[] = [{ provider: 'acp-qoder', model: 'qwen3-coder' }]
    expect(resolvePresets(candidates, ACP_FAILED)).toEqual(candidates)
    expect(resolvePresets(candidates, ACP_ABSENT)).toEqual(candidates)
    expect(resolvePresets(candidates, undefined)).toEqual(candidates)
  })

  it('keeps an existing preset when no backend matches', () => {
    const candidates: RouteTarget[] = [
      { provider: 'acp-missing', model: 'm', preset: 'user-preset' },
    ]
    expect(resolvePresets(candidates, ACP_STATUS)).toEqual(candidates)
  })

  it('maps only the backends a successful read reported', () => {
    const candidates: RouteTarget[] = [{ provider: 'acp-other', model: 'm' }]
    expect(resolvePresets(candidates, ACP_STATUS)).toEqual(candidates)
  })

  it('reports whether an ACP candidate still needs the status read', () => {
    expect(acpCandidatesNeedStatus([{ provider: 'acp-qoder', model: 'qwen3-coder' }])).toBe(true)
    expect(
      acpCandidatesNeedStatus([{ provider: 'acp-qoder', model: 'qwen3-coder', preset: 'p' }]),
    ).toBe(false)
    expect(acpCandidatesNeedStatus([{ provider: 'command-code', model: 'fast' }])).toBe(false)
    expect(acpCandidatesNeedStatus([])).toBe(false)
  })

  it('leaves non-ACP candidates untouched', () => {
    const candidates: RouteTarget[] = [
      { provider: 'command-code', model: 'fast', reasoningEffort: 'high' },
      { provider: 'command-code', model: 'pro', preset: 'stale' },
    ]
    expect(resolvePresets(candidates, ACP_STATUS)).toEqual(candidates)
  })

  it('reports whether any candidate targets an ACP provider', () => {
    expect(hasAcpCandidate([{ provider: 'command-code', model: 'fast' }])).toBe(false)
    expect(hasAcpCandidate([{ provider: 'acp-qoder', model: 'qwen3-coder' }])).toBe(true)
    expect(hasAcpCandidate([])).toBe(false)
  })
})

describe('acpSaveBlocked', () => {
  const missing: RouteTarget = { provider: 'acp-qoder', model: 'qwen3-coder' }
  const resolved: RouteTarget = { ...missing, preset: 'custom-qoder' }

  it('blocks a write that would commit a preset-less ACP candidate', () => {
    expect(acpSaveBlocked([missing], ACP_FAILED)).toBe(true)
    expect(acpSaveBlocked([missing], ACP_ABSENT)).toBe(true)
  })

  it('allows a write once every ACP candidate carries a preset', () => {
    expect(acpSaveBlocked([resolved], ACP_FAILED)).toBe(false)
    expect(acpSaveBlocked([{ provider: 'command-code', model: 'fast' }], ACP_FAILED)).toBe(false)
  })

  it('allows a write after a successful status read', () => {
    expect(acpSaveBlocked([missing], ACP_STATUS)).toBe(false)
  })
})

describe('resetSaveStateOnEdit', () => {
  it('keeps a blocked write blocked until the page reloads', () => {
    const blocked = { status: 'blocked', code: 403, message: 'read-only' } as const
    expect(resetSaveStateOnEdit(blocked)).toBe(blocked)
  })

  it('keeps an in-flight write untouched', () => {
    expect(resetSaveStateOnEdit({ status: 'saving' })).toEqual({ status: 'saving' })
  })

  it('returns every other state to idle', () => {
    expect(resetSaveStateOnEdit({ status: 'idle' })).toEqual({ status: 'idle' })
    expect(resetSaveStateOnEdit({ status: 'saved' })).toEqual({ status: 'idle' })
    expect(resetSaveStateOnEdit({ status: 'conflict' })).toEqual({ status: 'idle' })
    expect(resetSaveStateOnEdit({ status: 'error', code: 400, message: 'bad' })).toEqual({
      status: 'idle',
    })
  })
})
