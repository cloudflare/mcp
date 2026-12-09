import { describe, expect, it } from 'vitest'
import {
  LIMIT_TEXT_MAX,
  parseLimitText,
  placeTypedLimit,
  shownByteUnit
} from '../src/threshold-alert/limit-text'
import { ROLLING_7_DAYS, deriveModel, type Day } from '../src/threshold-alert/model'

const days = (values: number[], from: string): Day[] =>
  values.map((n, i) => [new Date(Date.parse(from) + i * 864e5).toISOString().slice(0, 10), n])

describe('parseLimitText: a threshold as the user types it', () => {
  it.each([
    ['50M', 50e6],
    ['50 m', 50e6],
    ['1.5k', 1500],
    ['1,5K', 1500],
    ['2B', 2e9],
    ['50,000,000', 50e6],
    ['50.000.000', 50e6],
    ['1 250 000', 1_250_000],
    ['25000', 25_000],
    ['0.5M', 500_000],
    ['18.274K', 18_274],
    ['1.500', 1500]
  ])('count %s → %d', (text, want) => {
    expect(parseLimitText(text, 'count')).toBe(want)
  })

  it.each([
    ['2 TB', 2e12],
    ['2tb', 2e12],
    ['500 GB', 500e9],
    ['1.5T', 1.5e12],
    ['750 MB', 750e6]
  ])('bytes %s → %d', (text, want) => {
    expect(parseLimitText(text, 'bytes')).toBe(want)
  })

  it('reads nothing from a number followed by other words, such as a chat prompt typed into the field', () => {
    for (const text of [
      '523 list my alerts',
      '523 requests please',
      '50M then email me',
      '2 TB or so'
    ]) {
      expect(parseLimitText(text, 'count')).toBeNull()
      expect(parseLimitText(text, 'bytes')).toBeNull()
    }
  })

  it('reads the field’s own text back, “about” sign and all, as its value', () => {
    expect(parseLimitText('~540', 'count')).toBe(540)
    expect(parseLimitText('≈ 1.2M', 'count')).toBe(1_200_000)
    expect(parseLimitText('~2.1 MB', 'bytes')).toBe(2_100_000)
  })

  it('reads a bare number of bytes in the unit the field showed', () => {
    expect(parseLimitText('3', 'bytes', shownByteUnit(2e12))).toBe(3e12)
    expect(parseLimitText('3', 'bytes', shownByteUnit(500e9))).toBe(3e9)
  })

  it.each(['', 'abc', '5 apples', '$50', '-5M', '5MB'])('refuses %j for a count', (text) => {
    expect(parseLimitText(text, 'count')).toBeNull()
  })

  it.each(['2 XB', 'TB'])('refuses %j for bytes', (text) => {
    expect(parseLimitText(text, 'bytes')).toBeNull()
  })
})

describe('placeTypedLimit: where a typed threshold lands on the line', () => {
  // About 30 requests a day: a typical week near 210, the line's range up to a few thousand.
  const m = deriveModel(days(Array(60).fill(30), '2026-09-20'), '2026-11-19', ROLLING_7_DAYS)

  it('keeps the number exactly as typed, never snapped as a drag is (C-07)', () => {
    // ChatGPT: 250 typed became 260, and 523 became 500, with no message.
    expect(placeTypedLimit(253, m)).toEqual({ ok: true, value: 253 })
    expect(placeTypedLimit(250, m)).toEqual({ ok: true, value: 250 })
    expect(placeTypedLimit(523, m)).toEqual({ ok: true, value: 523 })
    // Only rounded to a whole request.
    expect(placeTypedLimit(253.4, m)).toEqual({ ok: true, value: 253 })
  })

  it('refuses a number under the lowest the line goes, naming it', () => {
    expect(placeTypedLimit(m.minLimit / 2, m)).toEqual({
      ok: false,
      reason: 'low',
      bound: m.minLimit
    })
  })

  it('never refuses a number at or over the lowest, nor rounds one under it', () => {
    expect(placeTypedLimit(m.minLimit, m)).toEqual({ ok: true, value: m.minLimit })
    expect(placeTypedLimit(m.minLimit * 1.4, m)).toEqual({
      ok: true,
      value: Math.round(m.minLimit * 1.4)
    })
  })

  it('keeps a number past the line’s range exactly, above the chart, like a named one', () => {
    expect(placeTypedLimit(50e6, m)).toEqual({ ok: true, value: 50e6 })
  })

  it('refuses nothing to read, zero, and more than a policy holds exactly', () => {
    expect(placeTypedLimit(null, m)).toEqual({ ok: false, reason: 'unreadable' })
    expect(placeTypedLimit(0, m)).toEqual({ ok: false, reason: 'unreadable' })
    expect(placeTypedLimit(LIMIT_TEXT_MAX * 10, m)).toMatchObject({ ok: false, reason: 'high' })
  })
})
