// @vitest-environment node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  compositionTarget,
  parseArgs,
  parseEndpoint,
  sanitizeText,
  unitCompositionTarget,
} from './reme-accept.mjs'

const SCRIPT = join(import.meta.dirname, 'reme-accept.mjs')
const UNIT = `[Service]
ExecStart=/nix/store/x-node/bin/node --expose-internals /nix/store/y-compose/dsh-compose.mjs /nix/store/z-declaration/dsh-declaration.json --no-open --host 127.0.0.1 --port 3080
`

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 })
}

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

describe('parseEndpoint', () => {
  it('accepts a plain http URL', () => {
    assert.equal(parseEndpoint('http://127.0.0.1:2333'), 'http://127.0.0.1:2333')
  })

  it('rejects credentials in either the user or password position', () => {
    assert.throws(() => parseEndpoint('http://user:secret@127.0.0.1:2333'), /credentials/u)
    assert.throws(() => parseEndpoint('http://user@127.0.0.1:2333'), /credentials/u)
    assert.throws(() => parseEndpoint('http://us%20er:secret@127.0.0.1:2333'), /credentials/u)
  })

  it('rejects non-http and relative values', () => {
    assert.throws(() => parseEndpoint('ftp://127.0.0.1:2333'), /absolute http/u)
    assert.throws(() => parseEndpoint('127.0.0.1:2333'), /absolute http/u)
  })
})

describe('parseArgs', () => {
  it('accepts both separated and inline values', () => {
    assert.equal(
      parseArgs(['--endpoint', 'http://127.0.0.1:2333']).endpoint,
      'http://127.0.0.1:2333',
    )
    assert.equal(parseArgs(['--endpoint=http://127.0.0.1:2333']).endpoint, 'http://127.0.0.1:2333')
  })

  it('rejects credential endpoints in both forms', () => {
    assert.throws(
      () => parseArgs(['--endpoint', 'http://user:secret@127.0.0.1:2333']),
      /credentials/u,
    )
    const inline = (() => {
      try {
        parseArgs(['--endpoint=http://user:secret@127.0.0.1:2333'])
        return ''
      } catch (error) {
        return String(error.message)
      }
    })()
    assert.match(inline, /credentials/u)
    assert.doesNotMatch(inline, /secret/u)
  })

  it('keeps rejecting the same credential endpoint across calls', () => {
    const credential = 'http://user:secret@127.0.0.1:2333'
    assert.throws(() => parseArgs(['--endpoint', credential]), /credentials/u)
    assert.throws(() => parseArgs(['--endpoint', credential]), /credentials/u)
  })

  it('requires a value for every value flag', () => {
    for (const flag of ['--endpoint', '--declaration', '--launcher']) {
      assert.throws(() => parseArgs([flag]), /requires a value/u)
    }
  })

  it('refuses to swallow a following option as a value', () => {
    for (const flag of ['--endpoint', '--declaration', '--launcher']) {
      assert.throws(() => parseArgs([flag, '--skip-llm']), /requires a value/u)
    }
    assert.throws(() => parseArgs(['--launcher', '--skip-composition']), /requires a value/u)
  })

  it('does not echo an unknown argument', () => {
    const leaked = (() => {
      try {
        parseArgs(['--bogus=SECRET-VALUE'])
        return ''
      } catch (error) {
        return String(error.message)
      }
    })()
    assert.doesNotMatch(leaked, /SECRET-VALUE/u)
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

describe('cli error output', () => {
  it('never starts a paid run when a value flag is malformed', () => {
    const result = runCli(['--launcher', '--skip-llm'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /--launcher requires a value/u)
    assert.doesNotMatch(result.stdout, /headless|service at/u)
  })

  it('never echoes endpoint credentials', () => {
    const result = runCli(['--endpoint=http://tester:FAKE-CLI-SECRET@127.0.0.1:1'])
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /FAKE-CLI-SECRET/u)
    assert.match(result.stderr, /credentials/u)
  })
})
