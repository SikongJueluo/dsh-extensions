import { describe, expect, it } from 'vitest'
import { isMainUserSession, RecentTurnTracker } from '../src/recent.js'

describe('RecentTurnTracker', () => {
  it('allows only a committed user message in a current main-session turn', () => {
    const tracker = new RecentTurnTracker()
    tracker.start('main', true)
    expect(tracker.allows('main')).toBe(false)

    tracker.userMessage('main', true, 'user')
    expect(tracker.allows('main')).toBe(true)

    tracker.end('main')
    expect(tracker.allows('main')).toBe(false)
  })

  it('keeps user-authored forks eligible when their header has a parent but no subagent origin', () => {
    const tracker = new RecentTurnTracker()
    const forkHeader = { parentSession: 'parent-session' }
    tracker.start('fork', isMainUserSession(forkHeader))
    tracker.userMessage('fork', isMainUserSession(forkHeader), 'user')

    expect(tracker.allows('fork')).toBe(true)
  })

  it('excludes scheduled delivery to a new or existing main session', () => {
    const tracker = new RecentTurnTracker()
    tracker.start('new-scheduled-session', true)
    tracker.userMessage('new-scheduled-session', true, 'schedule')
    expect(tracker.allows('new-scheduled-session')).toBe(false)

    tracker.start('existing-session', true)
    tracker.userMessage('existing-session', true, 'user')
    expect(tracker.allows('existing-session')).toBe(true)
    tracker.end('existing-session')

    tracker.start('existing-session', true)
    tracker.userMessage('existing-session', true, 'schedule')
    expect(tracker.allows('existing-session')).toBe(false)
  })

  it('excludes child sessions, internal messages, and turns predating observation', () => {
    const tracker = new RecentTurnTracker()
    tracker.start('child', false)
    tracker.userMessage('child', false, 'user')
    expect(tracker.allows('child')).toBe(false)

    tracker.start('internal', true)
    tracker.userMessage('internal', true, 'runtime-context')
    expect(tracker.allows('internal')).toBe(false)
    expect(tracker.allows('not-observed')).toBe(false)
  })
})
