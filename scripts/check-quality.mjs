#!/usr/bin/env node
/** @module scripts/check-quality */

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const LOG_DIR = join(ROOT, '.tmp', 'check-quality')
const STEP_TIMEOUT_MS = 15 * 60_000
const EXCERPT_HEAD_LINES = 15
const EXCERPT_TAIL_LINES = 25

const STEPS = [
  { name: 'format', script: 'format:check', why: 'layout drift, no build needed' },
  { name: 'comments', script: 'check:comments', why: 'source comment placement and budgets' },
  { name: 'comment-tests', script: 'test:comments', why: 'comment parser and policy regressions' },
  { name: 'script-tests', script: 'test:scripts', why: 'acceptance script guards' },
  { name: 'lint', script: 'lint', why: 'single-file rules + typed rules' },
  {
    name: 'suppressions',
    script: 'check:suppressions',
    why: 'every inline lint suppression is on the approved list',
  },
  { name: 'dead-code', script: 'fallow', why: 'cross-file graph and dependency hygiene' },
  { name: 'types', script: 'typecheck', why: 'per-package tsc, host and client configs' },
  { name: 'build', script: 'build', why: 'lib/ output that every later step consumes' },
  {
    name: 'patch-config',
    script: 'check:patch-config',
    why: 'bundle patch config keys match each plugin Config schema',
  },
  { name: 'tests', script: 'test', why: 'per-package Vitest and node:test suites' },
  { name: 'smoke', script: 'check:smoke', why: 'standalone smoke scripts' },
  { name: 'client', script: 'check:client', why: 'client bundle wrapper and slots' },
  { name: 'pack', script: 'check:pack', why: 'what the published bundle ships' },
  { name: 'storybook', script: 'build:storybook', why: 'stories still compile' },
]

const argv = process.argv.slice(2)
const failFast = argv.includes('--fail-fast')
const only = argv
  .filter((arg) => arg.startsWith('--only='))
  .flatMap((arg) => arg.slice('--only='.length).split(','))
  .filter((name) => name !== '')

if (argv.includes('--list')) {
  for (const step of STEPS)
    console.log(`${step.name.padEnd(10)} pnpm ${step.script.padEnd(16)} ${step.why}`)
  process.exit(0)
}

const unknown = only.filter((name) => !STEPS.some((step) => step.name === name))
if (unknown.length > 0) {
  console.error(`check-quality: unknown step(s): ${unknown.join(', ')}`)
  process.exit(2)
}

const selected = only.length > 0 ? STEPS.filter((step) => only.includes(step.name)) : STEPS

function run(step) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn('pnpm', ['run', step.script], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      output += `\n[check-quality] killed after ${STEP_TIMEOUT_MS} ms\n`
    }, STEP_TIMEOUT_MS)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code: signal === null ? code : 1, output, elapsed: Date.now() - started })
    })
  })
}

function writeFailureLog(stepName, output) {
  mkdirSync(LOG_DIR, { recursive: true })
  const logPath = join(LOG_DIR, `${stepName}.log`)
  writeFileSync(logPath, output, 'utf8')
  return logPath
}

function excerpt(text) {
  const all = text.trimEnd().split('\n')
  if (all.length <= EXCERPT_HEAD_LINES + EXCERPT_TAIL_LINES) return all.join('\n')
  const omitted = all.length - EXCERPT_HEAD_LINES - EXCERPT_TAIL_LINES
  return [
    ...all.slice(0, EXCERPT_HEAD_LINES),
    `... (${omitted} line(s) omitted; see full log) ...`,
    ...all.slice(-EXCERPT_TAIL_LINES),
  ].join('\n')
}

console.log(`check-quality: ${selected.length} step(s)${failFast ? ', fail-fast' : ''}\n`)
const results = []
for (const step of selected) {
  const result = await run(step)
  results.push({ step, ...result })
  if (result.code === 0) {
    console.log(`ok    ${step.name.padEnd(10)} ${String(result.elapsed).padStart(6)} ms`)
    continue
  }
  const logPath = writeFailureLog(step.name, result.output)
  console.log(
    `FAIL  ${step.name.padEnd(10)} ${String(result.elapsed).padStart(6)} ms  (pnpm ${step.script})`,
  )
  console.log(`      full log: ${logPath}`)
  console.log(excerpt(result.output).replaceAll(/^/gmu, '      '))
  if (failFast) break
}

const failed = results.filter((result) => result.code !== 0)
const skipped = selected.length - results.length
console.log('\ncheck-quality summary')
for (const result of results) {
  console.log(
    `  ${result.code === 0 ? 'ok  ' : 'FAIL'}  ${result.step.name.padEnd(10)} ${result.step.why}`,
  )
}
for (const step of selected.slice(results.length))
  console.log(`  skip  ${step.name.padEnd(10)} ${step.why}`)
if (failed.length > 0) {
  console.error(
    `\ncheck-quality: ${failed.length} step(s) failed${skipped > 0 ? `, ${skipped} skipped` : ''}`,
  )
  process.exit(1)
}
console.log('\ncheck-quality: all steps passed')
