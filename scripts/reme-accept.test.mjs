// @vitest-environment node
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  compositionTarget,
  parseArgs,
  sanitizeText,
  unitCompositionTarget,
} from './reme-accept.mjs'

const UNIT = `[Service]
ExecStart=/nix/store/x-node/bin/node --expose-internals /nix/store/y-compose/dsh-compose.mjs /nix/store/z-declaration/dsh-declaration.json --no-open --host 127.0.0.1 --port 3080
`

describe('sanitizeText', () => {
  it('removes userinfo from URLs in free text', () => {
    assert.equal(
      sanitizeText('fetch http://user:secret@host:1/x failed'),
      'fetch http://host:1/x failed',
    )
  })

  it('leaves ordinary text alone', () => {
    assert.equal(
      sanitizeText('connect ECONNREFUSED 127.0.0.1:1'),
      'connect ECONNREFUSED 127.0.0.1:1',
    )
  })
})

describe('parseArgs', () => {
  it('rejects an endpoint that carries credentials', () => {
    assert.throws(
      () => parseArgs(['--endpoint', 'http://user:secret@127.0.0.1:2333']),
      /credentials/u,
    )
  })

  it('accepts a plain endpoint', () => {
    assert.equal(
      parseArgs(['--endpoint', 'http://127.0.0.1:2333']).endpoint,
      'http://127.0.0.1:2333',
    )
  })
})

describe('unitCompositionTarget', () => {
  it('reads the launcher and declaration out of the unit', () => {
    assert.deepEqual(unitCompositionTarget(UNIT), {
      launcher: '/nix/store/y-compose/dsh-compose.mjs',
      declaration: '/nix/store/z-declaration/dsh-declaration.json',
    })
  })

  it('reports a unit without the compose launcher', () => {
    assert.throws(() => unitCompositionTarget('[Service]\nExecStart=/bin/true\n'), /does not name/u)
  })
})

describe('compositionTarget', () => {
  it('requires the pair of overrides', () => {
    assert.throws(() => compositionTarget({ declaration: '/tmp/other.json' }), /both/u)
    assert.throws(() => compositionTarget({ launcher: '/tmp/other.mjs' }), /both/u)
  })

  it('uses explicit overrides when both are given', () => {
    assert.deepEqual(
      compositionTarget({ declaration: '/tmp/other.json', launcher: '/tmp/other.mjs' }),
      { launcher: '/tmp/other.mjs', declaration: '/tmp/other.json' },
    )
  })
})
