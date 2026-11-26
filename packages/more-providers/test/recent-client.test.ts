import { describe, expect, it } from 'vitest'
import {
  assertRemoteSelectionSucceeded,
  availableRecentModels,
  createRecentDialogController,
  type RecentDialogRequest,
  parseRecentModelCatalog,
  parseRecentModelRecords,
  selectionForRecentModel,
} from '../src/client/recent-models.js'

const catalog = {
  ok: true,
  value: {
    groups: [
      {
        id: 'provider-a',
        name: 'Provider A',
        models: [
          {
            id: 'shared-name',
            name: 'Shared Model',
            reasoning: {
              defaultEffort: 'high',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
              ],
            },
          },
        ],
      },
      {
        id: 'provider-b',
        name: 'Provider B',
        models: [{ id: 'shared-name', name: 'Shared Model' }],
      },
    ],
  },
}

describe('Recent client models', () => {
  it('parses records without persisting reasoning data and keeps host order', () => {
    expect(
      parseRecentModelRecords({
        models: [
          { provider: 'provider-b', model: 'shared-name', usedAt: 20 },
          { provider: 'provider-a', model: 'shared-name', usedAt: 10, reasoningEffort: 'max' },
        ],
      }),
    ).toEqual([
      { provider: 'provider-b', model: 'shared-name', usedAt: 20 },
      { provider: 'provider-a', model: 'shared-name', usedAt: 10 },
    ])
  })

  it('rejects malformed history records at the wire boundary', () => {
    expect(() =>
      parseRecentModelRecords({ models: [{ provider: 'p', model: 'm', usedAt: 'now' }] }),
    ).toThrow('usedAt must be a timestamp')
    expect(() => parseRecentModelRecords({ models: null })).toThrow('models array')
  })

  it('returns no choices for empty history or when every recorded route is unavailable', () => {
    const groups = parseRecentModelCatalog(catalog)
    expect(availableRecentModels([], groups)).toEqual([])
    expect(
      availableRecentModels(
        [{ provider: 'missing-provider', model: 'missing-model', usedAt: 1 }],
        groups,
      ),
    ).toEqual([])
  })

  it('hides entries that are no longer routable and distinguishes same-named models by provider', () => {
    const recent = parseRecentModelRecords({
      models: [
        { provider: 'provider-removed', model: 'gone', usedAt: 30 },
        { provider: 'provider-b', model: 'shared-name', usedAt: 20 },
        { provider: 'provider-a', model: 'shared-name', usedAt: 10 },
      ],
    })
    const available = availableRecentModels(recent, parseRecentModelCatalog(catalog))

    expect(
      available.map(({ provider, model, providerName }) => [provider, model, providerName]),
    ).toEqual([
      ['provider-b', 'shared-name', 'Provider B'],
      ['provider-a', 'shared-name', 'Provider A'],
    ])
  })

  it('uses the selected model current default effort and omits an absent default', () => {
    const available = availableRecentModels(
      parseRecentModelRecords({
        models: [
          { provider: 'provider-a', model: 'shared-name', usedAt: 10 },
          { provider: 'provider-b', model: 'shared-name', usedAt: 20 },
        ],
      }),
      parseRecentModelCatalog(catalog),
    )

    const [first, second] = available
    if (first === undefined || second === undefined) {
      throw new Error('expected two current models')
    }

    expect(selectionForRecentModel(first)).toEqual({
      provider: 'provider-a',
      model: 'shared-name',
      reasoningEffort: 'high',
    })
    expect(selectionForRecentModel(second)).toEqual({
      provider: 'provider-b',
      model: 'shared-name',
    })
  })

  it('surfaces a catalog failure rather than treating it as an empty catalog', () => {
    expect(() =>
      parseRecentModelCatalog({
        ok: false,
        error: { code: 'gateway/unavailable', message: 'catalog disconnected' },
      }),
    ).toThrow('gateway/unavailable: catalog disconnected')
  })

  it('accepts the generated RemoteResult wrapper returned by session.selectModel', () => {
    expect(() =>
      assertRemoteSelectionSucceeded({
        ok: true,
        value: { selected: { provider: 'provider-a', model: 'shared-name' } },
      }),
    ).not.toThrow()
    expect(() =>
      assertRemoteSelectionSucceeded({
        ok: false,
        error: { code: 'session/model-unavailable', message: 'provider declined the request' },
      }),
    ).toThrow('session/model-unavailable: provider declined the request')
  })

  it('closes only the dialog whose access lifetime was invalidated', () => {
    const controller = createRecentDialogController()
    const stale = new AbortController()
    const current = new AbortController()
    const request: RecentDialogRequest = {
      sessionId: 'session-2',
      signal: current.signal,
      models: [],
      refreshFailure: undefined,
    }
    controller.open({ ...request, sessionId: 'session-1', signal: stale.signal })
    controller.open(request)
    stale.abort()
    expect(controller.getSnapshot()).toBe(request)
    current.abort()
    expect(controller.getSnapshot()).toBeNull()
  })

  it('keeps dialog state outside the menu item lifetime until the dialog closes', () => {
    const controller = createRecentDialogController()
    const models = availableRecentModels(
      parseRecentModelRecords({
        models: [{ provider: 'provider-a', model: 'shared-name', usedAt: 10 }],
      }),
      parseRecentModelCatalog(catalog),
    )
    const sessionId = 'session-1'
    const signal = new AbortController().signal
    controller.open({ sessionId, signal, models, refreshFailure: undefined })

    expect(controller.getSnapshot()).toEqual({ sessionId, signal, models })
    controller.close()
    expect(controller.getSnapshot()).toBeNull()
  })
})
