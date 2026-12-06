/**
 * The threshold as the user types it in the card's limit field ("50M",
 * "1.5k", "2 TB"): read into a number, then placed on the line as a drag
 * would place it. Pure, so the field and its tests agree.
 */
import { clamp, fitTop, snapTo, stepOf } from './model'
import type { Model } from './model'
import { byteScale } from './units'
import type { UnitFormat } from './units'

const COUNT_SUFFIX = new Map<string, number>([
  ['', 1],
  ['k', 1e3],
  ['thousand', 1e3],
  ['m', 1e6],
  ['mn', 1e6],
  ['million', 1e6],
  ['b', 1e9],
  ['bn', 1e9],
  ['g', 1e9],
  ['billion', 1e9],
  ['t', 1e12],
  ['trillion', 1e12]
])
const BYTE_SUFFIX = new Map<string, number>([
  ['b', 1],
  ['byte', 1],
  ['bytes', 1],
  ['k', 1e3],
  ['kb', 1e3],
  ['m', 1e6],
  ['mb', 1e6],
  ['g', 1e9],
  ['gb', 1e9],
  ['t', 1e12],
  ['tb', 1e12],
  ['p', 1e15],
  ['pb', 1e15]
])

/** The most the field takes: past this a policy's number stops being exact. */
export const LIMIT_TEXT_MAX = 1e15

/**
 * Digits with either decimal mark: "1,5" and "1.5" are one and a half,
 * "1,500" and "1.500.000" are thousands (a group of exactly three digits
 * after the only kind of mark there is, with no unit after it). Spaces and underscores group too.
 */
function readNumber(raw: string, scaled: boolean): number | null {
  const s = raw.replaceAll(/[\s_\u00a0\u202f']/g, '')
  if (!/^\d[\d.,]*$|^[.,]\d+$/.test(s)) {
    return null
  }
  const dots = s.split('.').length - 1
  const commas = s.split(',').length - 1
  let t = s
  if (dots && commas) {
    // Both marks: the last one is the decimal mark.
    const dec = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ','
    t = s.replaceAll(dec === '.' ? ',' : '.', '').replace(dec, '.')
  } else if (dots + commas > 0) {
    const mark = dots ? '.' : ','
    const parts = s.split(mark)
    // With a unit after it ("18.274K", "1,5 TB") one mark is the decimal mark; bare, "1.500" is thousands.
    const grouped =
      parts.length > 2 || (!scaled && parts[1]?.length === 3 && parts[0] !== '0' && parts[0] !== '')
    t = grouped ? parts.join('') : parts.join('.')
  }
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

/**
 * A typed threshold in the unit's base (requests or bytes), or `null` when it
 * isn't one. A count takes K, M, B (or G) and T; bytes take B, KB, MB, GB, TB
 * and PB, decimal as R2 bills, and a bare number is in `bareUnit` (the unit
 * the field showed, so "3" after "2 TB" is 3 TB).
 */
export function parseLimitText(text: string, format: UnitFormat, bareUnit = 1): number | null {
  // The field shows the card's suggestion with the locale's "about" sign ("~540"): it isn't part of the number.
  text = text.replace(/^\s*[~≈∼]\s*/, '')
  const m = /^\s*([\d\s_.,'\u00a0\u202f]+?)\s*([a-z]*)\s*$/i.exec(text)
  if (!m) {
    return null
  }
  const suffix = m[2].toLowerCase()
  const n = readNumber(m[1], suffix !== '')
  const scale =
    format === 'bytes'
      ? suffix === ''
        ? bareUnit
        : BYTE_SUFFIX.get(suffix)
      : COUNT_SUFFIX.get(suffix)
  return n === null || scale === undefined ? null : n * scale
}

/** The scale a byte count is shown in, for {@link parseLimitText}'s bare numbers. */
export const shownByteUnit = (bytes: number) => bytes / byteScale(bytes)[0] || 1

export type TypedLimit =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: 'unreadable' | 'low' | 'high'; readonly bound?: number }

/**
 * Where a typed threshold lands: snapped to the step the line has at that
 * height, as a drag snaps, no lower than the line goes, and kept above the
 * chart like a named number when it is past the line's range.
 */
export function placeTypedLimit(value: number | null, model: Model): TypedLimit {
  if (value === null || value <= 0) {
    return { ok: false, reason: 'unreadable' }
  }
  if (value > LIMIT_TEXT_MAX) {
    return { ok: false, reason: 'high', bound: LIMIT_TEXT_MAX }
  }
  if (value < model.minLimit) {
    return { ok: false, reason: 'low', bound: model.minLimit }
  }
  if (value > model.maxLimit) {
    return { ok: true, value: Math.round(value) }
  }
  // A number at or over the lowest never comes back refused: one that snaps under it lands on it.
  const snapped = snapTo(value, stepOf(fitTop(model, value)))
  return { ok: true, value: clamp(snapped, model.minLimit, model.maxLimit) }
}
