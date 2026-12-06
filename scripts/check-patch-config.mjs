#!/usr/bin/env node
/** @module scripts/check-patch-config */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import YAML from 'yaml'

const ROOT = join(import.meta.dirname, '..')
const PATCH_FILES = ['cordis.patch.yml', 'dev.patch.yml']
const JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: (value) => value }

/** Read every workspace package's manifest, keyed by npm name. */
function loadWorkspace() {
  const byName = new Map()
  const byDir = new Map()
  for (const entry of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(ROOT, 'packages', entry.name)
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    byName.set(manifest.name, { dir, manifest })
    byDir.set(resolve(dir), { dir, manifest })
  }
  return { byName, byDir }
}

/** Resolve a patch entry's `name` to a workspace package dir, or undefined for an external package. */
function resolveTarget(workspace, name) {
  if (typeof name !== 'string') return undefined
  if (name.startsWith('.') || name.startsWith('/')) {
    let dir = resolve(ROOT, name)
    while (dir.startsWith(ROOT) && !existsSync(join(dir, 'package.json'))) dir = dirname(dir)
    return workspace.byDir.get(dir)
  }
  return workspace.byName.get(name)
}

/** Collect the config-bearing entries of one patch file, in file order. */
function entriesOf(text) {
  const parsed = YAML.parse(text, { customTags: [JS_TAG] })
  if (!Array.isArray(parsed)) return []
  const entries = []
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue
    const inserted = Array.isArray(entry.insert) ? entry.insert : []
    for (const row of [...inserted, entry]) {
      if (
        row === null ||
        typeof row !== 'object' ||
        row.config === undefined ||
        row.config === null
      ) {
        continue
      }
      entries.push({ id: row.id, name: row.name, config: row.config })
    }
  }
  return entries
}

/** Load one package's Config schema and return its declared top-level keys. */
async function declaredKeys(pkg, cache) {
  if (cache.has(pkg.dir)) return cache.get(pkg.dir)
  const entry = join(pkg.dir, 'lib', 'index.js')
  let keys
  if (!existsSync(entry)) {
    keys = undefined
  } else {
    const module = await import(pathToFileURL(entry).href)
    const schema = module.Config ?? module.ConfigSchema ?? module.default?.Config
    const dict = schema === undefined || schema === null ? undefined : schema.dict
    keys = dict === undefined ? undefined : Object.keys(dict)
  }
  cache.set(pkg.dir, keys)
  return keys
}

const workspace = loadWorkspace()
const schemaCache = new Map()
const violations = []
let checked = 0
let skippedExternal = 0
let skippedUnbuilt = 0

for (const entry of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  for (const file of PATCH_FILES) {
    const path = join(ROOT, 'packages', entry.name, file)
    if (!existsSync(path)) continue
    const relative = join('packages', entry.name, file)
    for (const row of entriesOf(readFileSync(path, 'utf8'))) {
      const label = `${relative}: row ${JSON.stringify(row.id ?? row.name)}`
      if (
        typeof row.name === 'string' &&
        row.name.startsWith('/') &&
        !existsSync(resolve(ROOT, row.name))
      ) {
        violations.push(`${label} points at a missing module ${JSON.stringify(row.name)}`)
        continue
      }
      const target = resolveTarget(workspace, row.name)
      if (target === undefined) {
        skippedExternal += 1
        continue
      }
      const keys = await declaredKeys(target, schemaCache)
      if (keys === undefined) {
        skippedUnbuilt += 1
        continue
      }
      checked += 1
      for (const key of Object.keys(row.config)) {
        if (!keys.includes(key)) {
          violations.push(
            `${label} sets ${JSON.stringify(key)}, which ${target.manifest.name} does not declare (declared: ${keys.join(', ') || 'none'})`,
          )
        }
      }
    }
  }
}

for (const violation of violations) console.error(`check-patch-config: ${violation}`)
const summary = `${checked} row(s) checked, ${skippedExternal} external, ${skippedUnbuilt} unbuilt, ${violations.length} violation(s)`
if (violations.length > 0) {
  console.error(`check-patch-config: ${summary}`)
  process.exit(1)
}
console.log(`check-patch-config: ${summary}`)
