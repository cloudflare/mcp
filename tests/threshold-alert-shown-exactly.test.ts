import { describe, expect, it } from 'vitest'
import { shownExactly } from '../src/threshold-alert/units'

describe('shownExactly: whether the card can show a number without “~”', () => {
  it('counts: the round numbers people name are exact, others are not', () => {
    const exact = (v: number) => shownExactly(v, 'count')
    expect(exact(50_000_000)).toBe(true)
    expect(exact(1_250_000)).toBe(true)
    expect(exact(1_234_567)).toBe(false)
  })

  it('bytes: whole TB and GB are exact, a byte more is not', () => {
    const exact = (v: number) => shownExactly(v, 'bytes')
    expect(exact(2e12)).toBe(true)
    expect(exact(1.5e12)).toBe(true)
    expect(exact(2e12 + 1)).toBe(false)
  })
})
