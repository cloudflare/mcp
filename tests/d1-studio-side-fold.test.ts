import { describe, expect, it } from 'vitest'
import { queriesFoldLabel, toggleFold } from '../src/d1-studio/app/side-fold'

describe('toggleFold', () => {
  it.each([
    ['closed', 'queries', 'queries'],
    ['closed', 'tables', 'tables'],
    ['queries', 'queries', 'closed'],
    ['tables', 'tables', 'closed'],
    ['queries', 'tables', 'tables'],
    ['tables', 'queries', 'queries']
  ] as const)('from %s, pressing %s leaves %s open', (open, list, next) => {
    expect(toggleFold(open, list)).toBe(next)
  })
})

describe('queriesFoldLabel', () => {
  it('says which query is open, of all the history’s', () => {
    expect(queriesFoldLabel(5, 6, 0)).toBe('Query 6 of 6')
    expect(queriesFoldLabel(1, 6, 0)).toBe('Query 2 of 6')
  })

  it('counts the queries run here, and says how many reads are still on their way', () => {
    expect(queriesFoldLabel(6, 7, 0)).toBe('Query 7 of 7')
    expect(queriesFoldLabel(1, 7, 2)).toBe('Query 2 of 7 · 2 reading')
  })
})
