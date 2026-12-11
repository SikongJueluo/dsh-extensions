import { describe, expect, it } from 'vitest'
import { moveCandidate } from './reorder.js'

describe('moveCandidate', () => {
  it('moves an entry down and up without mutating the source', () => {
    const source = ['a', 'b', 'c']
    expect(moveCandidate(source, 2, 0)).toEqual(['c', 'a', 'b'])
    expect(moveCandidate(source, 0, 2)).toEqual(['b', 'c', 'a'])
    expect(source).toEqual(['a', 'b', 'c'])
  })

  it('returns a copy for an out-of-range move', () => {
    expect(moveCandidate(['a'], 0, 3)).toEqual(['a'])
    expect(moveCandidate([], 0, 0)).toEqual([])
  })
})
