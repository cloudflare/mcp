import { describe, expect, it } from 'vitest'
import { toggleFold } from '../src/d1-studio/app/side-fold'

describe('toggleFold', () => {
  it.each([
    ['closed', 'tables', 'tables'],
    ['tables', 'tables', 'closed']
  ] as const)('from %s, pressing %s leaves %s open', (open, list, next) => {
    expect(toggleFold(open, list)).toBe(next)
  })
})
