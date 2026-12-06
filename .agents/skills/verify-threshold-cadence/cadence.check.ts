/**
 * The threshold alert's cadence (src/threshold-alert/model.ts, history.ts) on
 * generated histories, against oracles stated differently from the code.
 *
 *   npx tsx .agents/skills/verify-threshold-cadence/cadence.check.ts [--seed N] [--cases N]
 *
 * C0 fillDays: one entry per UTC day from the first with traffic to yesterday,
 *    each the sum of that day's rows, 0 where none.
 * C1 measured: rolling, the sum of the 7 calendar days ending that day, from the
 *    7th day on; month, the total since the 1st of that month.
 * C2 replayEmails, rolling: within each unbroken run of days at or over the
 *    line, an email on the run's first day and every 7th day after it.
 * C3 replayEmails, month: one email in each month whose total reaches the line,
 *    on the first day it does.
 * C4 deriveModel: by month the typical period is never above the busiest month;
 *    the suggested line is within the slider's range and, unless clamped, above
 *    every bar.
 *
 * It also reports, without failing, how often the replay would differ if
 * Cloudflare's alert_interval (168h) suppressed a repeat even after a dip under
 * the line (assumption A1 in SKILL.md).
 */
import {
  CALENDAR_MONTH,
  ROLLING_7_DAYS,
  deriveModel,
  measured,
  replayEmails
} from '../../../src/threshold-alert/model'
import type { Cadence, Day } from '../../../src/threshold-alert/model'
import { fillDays, historyWindows } from '../../../src/threshold-alert/history'

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? Number(process.argv[i + 1]) : fallback
}
const SEED = arg('--seed', 20261127)
const CASES = arg('--cases', 3000)
let state = SEED >>> 0
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const DAY = 864e5
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`)
const failures: Array<string> = []
const fail = (rule: string, what: string) => {
  if (failures.length < 15) console.log(`FAIL ${rule}: ${what}`)
  failures.push(rule)
}

/** Rows as GraphQL returns them: some days missing, some split across aliases, bursts and idle weeks. */
function rows(today: string): Array<Day> {
  const out: Array<Day> = []
  const start = ms(today) - (60 + Math.floor(rand() * 60)) * DAY
  const base = 10 ** Math.floor(rand() * 7)
  const idleFrom = rand() < 0.3 ? Math.floor(rand() * 90) : -1
  for (let t = start; t < ms(today) + DAY; t += DAY) {
    const i = (t - start) / DAY
    if (rand() < 0.15 || (idleFrom >= 0 && i >= idleFrom && i < idleFrom + 10)) continue
    const weekend = [0, 6].includes(new Date(t).getUTCDay()) ? 0.3 : 1
    const burst = rand() < 0.05 ? 5 + rand() * 20 : 1
    const n = Math.round(base * weekend * burst * (0.5 + rand()))
    if (rand() < 0.2) out.push([iso(t), Math.floor(n / 2)], [iso(t), n - Math.floor(n / 2)])
    else out.push([iso(t), n])
  }
  return out
}

let differA1 = 0
let seriesA1 = 0

for (let n = 0; n < CASES; n++) {
  const today = iso(Date.UTC(2026, Math.floor(rand() * 12), 1 + Math.floor(rand() * 28)))
  const raw = rows(today)
  const windows = historyWindows(today)
  const days = fillDays(raw, windows)

  // C0
  const sums = new Map<string, number>()
  for (const [d, c] of raw) sums.set(d, (sums.get(d) ?? 0) + c)
  const firstTraffic = [...sums]
    .filter(([, c]) => c > 0)
    .map(([d]) => d)
    .sort()[0]
  const firstWindow = windows[0]!.start
  const yesterday = iso(ms(today) - DAY)
  if (firstTraffic && firstTraffic >= firstWindow) {
    const wantFirst = firstTraffic
    if (days[0]?.[0] !== wantFirst || days.at(-1)?.[0] !== yesterday)
      fail('C0', `range ${days[0]?.[0]}..${days.at(-1)?.[0]}, want ${wantFirst}..${yesterday}`)
    days.forEach(([d, c], i) => {
      if (i > 0 && ms(d) - ms(days[i - 1]![0]) !== DAY) fail('C0', `gap before ${d}`)
      if (c !== (sums.get(d) ?? 0)) fail('C0', `${d} is ${c}, rows sum to ${sums.get(d) ?? 0}`)
    })
  }
  if (days.length === 0) continue
  const count = new Map(days)

  for (const cadence of [ROLLING_7_DAYS, CALENDAR_MONTH] as Array<Cadence>) {
    // C1
    const got = measured(days, cadence)
    for (const [d] of days) {
      let want: number | undefined
      if (cadence.kind === 'rolling') {
        const window = Array.from({ length: 7 }, (_, k) => iso(ms(d) - k * DAY))
        want = window.every((w) => count.has(w))
          ? window.reduce((s, w) => s + count.get(w)!, 0)
          : undefined
      } else {
        want = days
          .filter(([x]) => x.slice(0, 7) === d.slice(0, 7) && x <= d)
          .reduce((s, [, c]) => s + c, 0)
      }
      if (got.get(d) !== want) fail('C1', `${cadence.kind} ${d}: ${got.get(d)}, want ${want}`)
    }

    // A line somewhere in the data's range, so it is crossed in some periods and not others.
    const values = [...got.values()].sort((a, b) => a - b)
    if (!values.length) continue
    const limit = Math.max(1, values[Math.floor(rand() * values.length)]!)
    const emails = replayEmails(days, got, limit, cadence).map(
      (e) => `${e.date}${e.first ? '*' : ''}`
    )

    let want: Array<string> = []
    if (cadence.kind === 'rolling') {
      // C2: runs of consecutive over-the-line days; an email on day 0, 7, 14… of each.
      let runStart: string | null = null
      for (const [d] of days) {
        const v = got.get(d)
        if (v === undefined) continue
        if (v < limit) {
          runStart = null
          continue
        }
        runStart ??= d
        const k = (ms(d) - ms(runStart)) / DAY
        if (k % 7 === 0) want.push(`${d}${k === 0 ? '*' : ''}`)
      }
      // A1: Cloudflare's alert_interval as a cooldown that a dip doesn't reset.
      const cooldown: Array<string> = []
      let last: string | null = null
      for (const [d] of days) {
        const v = got.get(d)
        if (v !== undefined && v >= limit && (last === null || (ms(d) - ms(last)) / DAY >= 7)) {
          cooldown.push(d)
          last = d
        }
      }
      seriesA1++
      if (cooldown.length !== emails.length) differA1++
    } else {
      // C3: per month, the first day whose month-to-date reaches the line.
      const months = new Set(days.map(([d]) => d.slice(0, 7)))
      want = [...months].flatMap((m) => {
        const hit = days.find(([d]) => d.slice(0, 7) === m && got.get(d)! >= limit)
        return hit ? [`${hit[0]}*`] : []
      })
    }
    if (emails.join() !== want.join())
      fail(
        cadence.kind === 'rolling' ? 'C2' : 'C3',
        `limit ${limit}: ${emails.join(' ')} ≠ ${want.join(' ')}`
      )

    // C4
    const m = deriveModel(days, today, cadence)
    if (cadence.kind === 'month' && m.typical !== null && m.peak > 0 && m.typical > m.peak)
      fail('C4', `typical ${m.typical} above the busiest month ${m.peak}`)
    if (m.suggested !== null) {
      if (m.suggested < m.minLimit || m.suggested > m.maxLimit)
        fail('C4', `suggested ${m.suggested} outside ${m.minLimit}..${m.maxLimit}`)
      const tallest = Math.max(m.peak, ...m.weeks.map((w) => w.total))
      if (m.suggested < m.maxLimit && m.suggested <= tallest)
        fail('C4', `suggested ${m.suggested} not above the tallest bar ${tallest}`)
    }
  }
}

console.log(
  `${CASES} histories (seed ${SEED}); ${failures.length ? `${failures.length} failure(s): ${[...new Set(failures)].join(', ')}` : 'C0–C4 hold'}`
)
console.log(
  `A1 (informational): a 168h cooldown that a dip doesn't reset would change the rolling replay's email count on ${differA1} of ${seriesA1} series`
)
process.exit(failures.length ? 1 : 0)
