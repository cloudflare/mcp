import { appLocale } from '../../mcp-apps/app-shell/apply-locale'
import type { WorkersTrace } from '../contract'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** Largest first. A Durable Object, WebSocket or alarm trace can run for days (the window allows 7). */
const DURATION_UNITS = [
  [HOUR_MS, 'h'],
  [MINUTE_MS, 'min'],
  [1000, 's'],
  [1, 'ms']
] as const

const format = (value: number) =>
  value.toLocaleString(appLocale().formats, { maximumFractionDigits: 2 })

/** A duration in the host's number format, in the largest unit it reaches once rounded: 59,999 ms is "1 min". */
export function elapsed(ms: number) {
  if (ms > 0 && ms < 0.01) {
    return `${format(ms * 1000)} µs`
  }
  const [scale, unit] = DURATION_UNITS.find(
    ([size]) => Math.round((Math.abs(ms) / size) * 100) >= 100
  ) ?? [1, 'ms']
  return `${format(ms / scale)} ${unit}`
}

type Span = WorkersTrace['spans'][number]

export type TimeRange = { start: number; duration: number }

export function timelineCursor(range: TimeRange, x: number, width: number) {
  if (!range.duration || !width || x < 0 || x > width) {
    return undefined
  }
  const offset = (x / width) * range.duration
  const timestamp = range.start + offset
  return Number.isNaN(new Date(timestamp).getTime()) ? undefined : { offset, timestamp }
}

export function timelineClock(timeZone?: string) {
  const options: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3
  }
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone })
  } catch {
    return new Intl.DateTimeFormat('en-GB', options)
  }
}

/** Clip the bar, never the span's reported duration. A point at either edge is still visible. */
export function spanBar(span: Span, range: TimeRange) {
  const left = span.startMs - range.start
  const right = left + span.durationMs
  if (
    span.durationMs === 0 ? left < 0 || left > range.duration : right <= 0 || left >= range.duration
  ) {
    return undefined
  }
  const scale = 100 / (range.duration || 1)
  const from = Math.max(0, left)
  return {
    left: from * scale,
    width: (Math.min(range.duration, right) - from) * scale,
    startsEarlier: left < 0,
    endsLater: right > range.duration
  }
}

const TICK_INTERVALS_MS = [
  0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500,
  1000, 2000, 2500, 5000, 10_000, 15_000, 20_000, 30_000, 60_000, 120_000, 300_000, 600_000,
  900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000,
  172_800_000
]

export function timelineTicks(duration: number, width: number) {
  const count = Math.min(8, Math.floor(width / 96))
  if (!count || !duration) {
    return [0]
  }
  const target = duration / count
  // Past the longest step, whole hours.
  const step = TICK_INTERVALS_MS.find((ms) => ms >= target) ?? Math.ceil(target / HOUR_MS) * HOUR_MS
  return Array.from({ length: Math.floor(duration / step) + 1 }, (_, index) => index * step)
}

/** A child may finish after its parent. Use all observed spans, even when filtered or folded. */
export function timelineBounds(spans: ReadonlyArray<Span>) {
  const start = Math.min(...spans.map((span) => span.startMs))
  const duration = Math.max(...spans.map((span) => span.startMs - start + span.durationMs))
  return { start, duration }
}

const INLINE_ROWS = 5

export function inlineSpanPage(spans: ReadonlyArray<Span>, page: number | 'preview') {
  if (spans.length <= INLINE_ROWS) {
    return { rows: spans, nextPage: 0 }
  }
  const offset = page !== 'preview' && page * INLINE_ROWS < spans.length ? page * INLINE_ROWS : 0
  const rows = spans.slice(offset, offset + INLINE_ROWS)
  const end = offset + rows.length
  const range = rows.length === 1 ? String(end) : `${offset + 1}–${end}`
  // The card's preview counts the trace, not the rows on screen: View full trace says there's more.
  return {
    rows,
    label: page === 'preview' ? `${spans.length} spans` : `${range} of ${spans.length} spans`,
    nextPage: end === spans.length ? 0 : end / INLINE_ROWS
  }
}

/** Reveal a span without expanding unrelated branches. */
export function revealSpan(spans: ReadonlyArray<Span>, folded: ReadonlySet<string>, id: string) {
  const next = new Set(folded)
  let ancestor = id
  for (let index = spans.length - 1; index >= 0; index--) {
    const span = spans[index]
    if (span.id === ancestor && span.parentId) {
      next.delete(span.parentId)
      ancestor = span.parentId
    }
  }
  return next
}

/** Search includes matches inside collapsed branches without changing the user's folds. */
export function visibleSpans(
  spans: ReadonlyArray<Span>,
  collapsed: ReadonlySet<string>,
  search: string
) {
  const query = search.trim().toLowerCase()
  if (query) {
    return spans.filter((span) =>
      [span.name, span.service, span.id, span.status].some((field) =>
        field?.toLowerCase().includes(query)
      )
    )
  }
  let hiddenBelow = Infinity
  return spans.filter((span) => {
    if (span.depth > hiddenBelow) {
      return false
    }
    hiddenBelow = collapsed.has(span.id) ? span.depth : Infinity
    return true
  })
}

/**
 * What a key does on the focused row (the rows are one Tab stop): move to another row, up into the search, or
 * fold the row's branch. `none` is a key the rows own that has nowhere to go (ArrowDown on the last row);
 * `undefined` is a key they leave alone. `parents` holds every span with children, folded or not. A search shows
 * a flat list, so nothing folds then.
 */
export type RowKeyTarget =
  | { kind: 'row'; id: string }
  | { kind: 'search' }
  | { kind: 'fold'; id: string }
  | { kind: 'none' }

export function rowKeyTarget(
  shown: ReadonlyArray<Span>,
  index: number,
  key: string,
  {
    folded,
    parents,
    query
  }: { folded: ReadonlySet<string>; parents: ReadonlySet<string | undefined>; query: string }
): RowKeyTarget | undefined {
  const span = shown[index]
  const to = new Map([
    ['ArrowDown', index + 1],
    ['ArrowUp', index - 1],
    ['Home', 0],
    ['End', shown.length - 1]
  ]).get(key)
  if (to !== undefined) {
    if (to < 0) {
      return { kind: 'search' }
    }
    return shown[to] ? { kind: 'row', id: shown[to].id } : { kind: 'none' }
  }
  const branch = !query && parents.has(span.id)
  if (key === 'ArrowRight' && branch && folded.has(span.id)) {
    return { kind: 'fold', id: span.id }
  }
  if (key === 'ArrowLeft' && branch && !folded.has(span.id)) {
    return { kind: 'fold', id: span.id }
  }
  if (key === 'ArrowLeft' && span.parentId && shown.some((s) => s.id === span.parentId)) {
    return { kind: 'row', id: span.parentId }
  }
  return undefined
}
