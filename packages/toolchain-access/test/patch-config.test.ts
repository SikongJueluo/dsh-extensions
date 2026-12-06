/** @module dsh-toolchain-access/patch-config.test */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config, DEFAULT_PRESETS } from '../src/index.js'

const packageDir = join(import.meta.dirname, '..')

describe('patch layers mount the contributor row only', () => {
  for (const patch of ['cordis.patch.yml', 'dev.patch.yml']) {
    it(`${patch} inserts the row with config { paths: {} } and never touches the sandbox row`, () => {
      const text = readFileSync(join(packageDir, patch), 'utf8')
      expect(text).toMatch(/^\s*- id: toolchain-sandbox$/mu)
      expect(text).toContain('config:\n        paths: {}')
      expect(text).not.toMatch(/^\s+presets:/mu)
      expect(text).not.toMatch(/^\s*- id: sandbox$/mu)
      expect(Config({ paths: {} }).presets).toEqual(DEFAULT_PRESETS)
    })
  }
})
