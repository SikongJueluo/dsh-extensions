import { describe, expect, it } from 'vitest'
import { briefInstruction, continueInstruction } from '../src/brief.js'
import { bootstrapPrompt } from '../src/prompt.js'

const CJK = /[\u4E00-\u9FFF]/u

const BRIEF_PATH = '/tmp/handoff-20261210-160000.md'
const TASK = 'fix the flaky build'

function pendingFor(overrides = {}) {
  return {
    agent: { id: 'origin-session' },
    briefPath: BRIEF_PATH,
    task: TASK,
    ...overrides,
  }
}

describe('brief instruction', () => {
  it('speaks English only and carries the matt requirements', () => {
    const text = briefInstruction(BRIEF_PATH, TASK, 65_536)
    expect(text).not.toMatch(CJK)
    expect(text).toContain('Written at')
    expect(text).toContain('Suggested skills')
    expect(text).toContain('may have moved on')
    expect(text).toContain('Do not duplicate')
    expect(text).toContain('Redact sensitive information')
    expect(text).toContain('Tailor the brief to the Task')
    expect(text).toContain(BRIEF_PATH)
    expect(text).toContain('## Task')
    expect(text).toContain(TASK)
    expect(text).toContain('<!-- handoff:complete -->')
  })

  it('keeps the retry variant English and in place', () => {
    const text = continueInstruction(BRIEF_PATH, TASK, 65_536)
    expect(text).not.toMatch(CJK)
    expect(text).toContain('finish it in place')
    expect(text).toContain('already written and still accurate')
  })

  it('warns an English-only cross-workspace note', () => {
    const text = briefInstruction(BRIEF_PATH, TASK, 65_536, { title: 'other-workspace' })
    expect(text).not.toMatch(CJK)
    expect(text).toContain('other-workspace')
    expect(text).toContain('read-only')
  })
})

describe('bootstrap prompt', () => {
  it('hands the brief to the successor in English with the matt reminders', () => {
    const text = bootstrapPrompt(pendingFor(), '# Goal\nship it', undefined)
    expect(text).not.toMatch(CJK)
    expect(text).toContain('[handoff] You are a fresh session')
    expect(text).toContain(BRIEF_PATH)
    expect(text).toContain('# Goal\nship it')
    expect(text).not.toContain('[triggers]')
    expect(text).toContain('Written at')
    expect(text).toContain('may have moved on')
    expect(text).toContain('Suggested skills')
    expect(text).toContain('Do not duplicate')
    expect(text).toContain('secrets it redacted')
  })

  it('carries the review contract when the handoff binds one', () => {
    const text = bootstrapPrompt(pendingFor(), 'brief body', { runId: 'run-7', maxRounds: 4 })
    expect(text).not.toMatch(CJK)
    expect(text).toContain('[triggers]')
    expect(text).toContain('runId=run-7')
    expect(text).toContain('4 rounds')
  })

  it('marks a cross-workspace handoff without leaving Chinese behind', () => {
    const text = bootstrapPrompt(
      pendingFor({ crossWorkspace: true, cwd: '/tmp/origin-workspace' }),
      'brief body',
      undefined,
    )
    expect(text).not.toMatch(CJK)
    expect(text).toContain('/tmp/origin-workspace')
    expect(text).toContain('read-only')
  })
})
