import { describe, expect, it } from 'vitest'
import {
  acpPresetFor,
  loadAcpStatus,
  loadCatalog,
  loadConfig,
  saveConfig,
  type Fetcher,
} from './api.js'

function jsonFetcher(status: number, body: unknown): Fetcher {
  return async () => new Response(JSON.stringify(body), { status })
}

const POLICY = {
  routes: {
    execute: {
      desc: '代码执行',
      candidates: [{ provider: 'command-code', model: 'fast', reasoningEffort: 'high' }],
    },
  },
}

describe('loadConfig', () => {
  it('decodes a readable policy with its revision', async () => {
    const outcome = await loadConfig(
      jsonFetcher(200, {
        file: '/home/u/.dsh/crew.yaml',
        exists: true,
        writable: true,
        revision: 'sha256:abc',
        policy: POLICY,
      }),
    )
    expect(outcome).toEqual({
      kind: 'ok',
      value: {
        file: '/home/u/.dsh/crew.yaml',
        exists: true,
        writable: true,
        revision: 'sha256:abc',
        policy: POLICY,
      },
    })
  })

  it('keeps a read-only reason and an invalid-content error', async () => {
    const outcome = await loadConfig(
      jsonFetcher(200, {
        file: '/home/u/.dsh/crew.yaml',
        exists: true,
        writable: false,
        reason: 'symlink',
        revision: 'sha256:def',
        error: 'config.routes.x: invalid',
      }),
    )
    expect(outcome).toEqual({
      kind: 'ok',
      value: {
        file: '/home/u/.dsh/crew.yaml',
        exists: true,
        writable: false,
        reason: 'symlink',
        revision: 'sha256:def',
        error: 'config.routes.x: invalid',
      },
    })
  })

  it('reports a refusal with the host message', async () => {
    const outcome = await loadConfig(jsonFetcher(500, { error: 'boom' }))
    expect(outcome).toEqual({ kind: 'error', status: 500, message: 'boom' })
  })
})

describe('saveConfig', () => {
  it('returns the committed revision', async () => {
    const outcome = await saveConfig(
      { revision: 'sha256:abc', policy: POLICY },
      jsonFetcher(200, { revision: 'sha256:def', policy: POLICY }),
    )
    expect(outcome).toEqual({ kind: 'ok', view: { revision: 'sha256:def', policy: POLICY } })
  })

  it('keeps a conflict separate from other refusals', async () => {
    const outcome = await saveConfig(
      { revision: 'sha256:abc', policy: POLICY },
      jsonFetcher(409, { error: 'conflict', revision: 'sha256:def', policy: POLICY }),
    )
    expect(outcome).toEqual({
      kind: 'conflict',
      view: { error: 'conflict', revision: 'sha256:def', policy: POLICY },
    })
  })

  it('carries a validation message through', async () => {
    const outcome = await saveConfig(
      { revision: 'sha256:abc', policy: POLICY },
      jsonFetcher(400, { error: 'config.routes.execute.candidates[0].model: empty' }),
    )
    expect(outcome).toEqual({
      kind: 'error',
      status: 400,
      message: 'config.routes.execute.candidates[0].model: empty',
    })
  })

  it('reports a read-only refusal as an error', async () => {
    const outcome = await saveConfig(
      { revision: 'sha256:abc', policy: POLICY },
      jsonFetcher(403, { error: 'read-only', reason: 'symlink' }),
    )
    expect(outcome).toEqual({ kind: 'error', status: 403, message: 'read-only' })
  })

  it('reports a deleted file as an error', async () => {
    const outcome = await saveConfig(
      { revision: 'sha256:abc', policy: POLICY },
      jsonFetcher(404, { error: 'the configuration file does not exist' }),
    )
    expect(outcome).toEqual({
      kind: 'error',
      status: 404,
      message: 'the configuration file does not exist',
    })
  })
})

describe('catalog reads', () => {
  it('lists providers', async () => {
    const outcome = await loadCatalog(
      jsonFetcher(200, { providers: [{ id: 'command-code', name: 'Command Code' }] }),
    )
    expect(outcome).toEqual({
      kind: 'ok',
      value: { providers: [{ id: 'command-code', name: 'Command Code' }] },
    })
  })

  it('treats a malformed catalog as an error', async () => {
    const outcome = await loadCatalog(jsonFetcher(200, { providers: [{ id: 1 }] }))
    expect(outcome.kind).toBe('error')
  })

  it('reports an absent ACP plugin only for 404', async () => {
    expect(await loadAcpStatus(jsonFetcher(404, {}))).toEqual({ kind: 'absent' })
  })

  it('reports a server error as failed', async () => {
    expect(await loadAcpStatus(jsonFetcher(500, { error: 'boom' }))).toEqual({
      kind: 'failed',
      message: 'boom',
    })
  })

  it('reports a rejected request as failed', async () => {
    const outcome = await loadAcpStatus(async () => {
      throw new Error('offline')
    })
    expect(outcome).toEqual({ kind: 'failed', message: 'offline' })
  })

  it('reports malformed JSON as failed', async () => {
    const outcome = await loadAcpStatus(async () => new Response('not json', { status: 200 }))
    expect(outcome.kind).toBe('failed')
  })

  it('reports a malformed backend list as failed', async () => {
    expect(await loadAcpStatus(jsonFetcher(200, { backends: [{ id: 1 }] }))).toEqual({
      kind: 'failed',
      message: 'malformed ACP status response',
    })
  })

  it('decodes mounted backends', async () => {
    expect(
      await loadAcpStatus(
        jsonFetcher(200, { backends: [{ id: 'qoder', presetId: 'plan', status: 'ready' }] }),
      ),
    ).toEqual({
      kind: 'ok',
      status: { backends: [{ id: 'qoder', presetId: 'plan', status: 'ready' }] },
    })
  })
})

describe('acpPresetFor', () => {
  it('uses the backend preset id when reported', () => {
    const status = { backends: [{ id: 'qoder', presetId: 'qoder-plan', status: 'registered' }] }
    expect(acpPresetFor('acp-qoder', status)).toBe('qoder-plan')
  })

  it('falls back to the provider id as the preset', () => {
    const status = { backends: [{ id: 'qoder', status: 'registered' }] }
    expect(acpPresetFor('acp-qoder', status)).toBe('acp-qoder')
    expect(acpPresetFor('acp-qoder', undefined)).toBe('acp-qoder')
  })

  it('leaves non-ACP providers alone', () => {
    expect(acpPresetFor('command-code', undefined)).toBeUndefined()
  })
})
