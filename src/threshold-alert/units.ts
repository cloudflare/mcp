/**
 * What a threshold counts, and how to write one of it. Pure: the view, the
 * presets and the collector all format with it, so the card, the policy's
 * stored name and the model's text agree.
 */

/** `count`: a plain number (requests). `bytes`: decimal bytes (1 GB is 10⁹), as R2 bills. */
export type UnitFormat = 'count' | 'bytes'

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const

/**
 * A byte count as the unit it reads best in: `[1.5, 'terabyte']`. A value that
 * three decimals round to 1,000 moves up a unit (999,999,999 B is `[~1, 'gigabyte']`,
 * written "1 GB", not "1,000 MB"); past PB the number just grows.
 */
export function byteScale(bytes: number): [number, (typeof BYTE_UNITS)[number]] {
  const top = BYTE_UNITS.length - 1
  let exp = bytes > 0 ? Math.max(0, Math.min(top, Math.floor(Math.log10(bytes) / 3))) : 0
  if (exp < top && Math.round((bytes / 1000 ** exp) * 1000) / 1000 >= 1000) {
    exp += 1
  }
  return [bytes / 1000 ** exp, BYTE_UNITS[exp]]
}

const POLICY_COUNT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 3 })

/**
 * The threshold in a policy's stored name ("over 1.35B", "over 1.5 TB"): stored in Cloudflare and read by everyone on the account, so
 * never localized.
 */
export function policyNumber(value: number, format: UnitFormat): string {
  if (format === 'count') {
    return POLICY_COUNT.format(value)
  }
  const [x, unit] = byteScale(value)
  return new Intl.NumberFormat('en', {
    style: 'unit',
    unit,
    unitDisplay: 'short',
    maximumFractionDigits: 3
  }).format(x)
}

/** An exact value for the model: "1,500,000,000,000 bytes (1.5 TB)" or "1,350,000,000". */
export function exactNumber(value: number, format: UnitFormat): string {
  const exact = Math.round(value).toLocaleString('en')
  if (format === 'count') {
    return exact
  }
  return `${exact} bytes (${policyNumber(value, format)})`
}

/** At most three decimals: what the card's `fmt` (three fraction digits) shows whole. */
const threeDecimals = (x: number) => Math.abs(Math.round(x * 1000) - x * 1000) < 1e-11

/**
 * Whether the card shows `v` exactly in its unit (compact thousands, millions…
 * for a count; KB, GB, TB… for bytes), so it needs no "about" sign.
 */
export function shownExactly(v: number, format: UnitFormat): boolean {
  if (format === 'bytes') {
    return threeDecimals(byteScale(v)[0])
  }
  return threeDecimals(v / 10 ** (v >= 1000 ? Math.floor(Math.log10(v) / 3) * 3 : 0))
}
