import type { WorkersTrace } from '../contract'

export function elapsed(ms: number) {
  const scale = ms >= 1000 ? 1000 : 1
  if (ms > 0 && ms < 0.01) {
    return (ms * 1000).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' µs'
  }
  return (
    (ms / scale).toLocaleString(undefined, { maximumFractionDigits: 2 }) +
    (scale === 1 ? ' ms' : ' s')
  )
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
  1000, 2000, 2500, 5000, 10_000, 15_000, 20_000, 30_000, 60_000, 120_000, 300_000
]

export function timelineTicks(duration: number, width: number) {
  const count = Math.min(8, Math.floor(width / 96))
  if (!count || !duration) {
    return [0]
  }
  const target = duration / count
  const step = TICK_INTERVALS_MS.find((ms) => ms >= target) ?? target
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
  const label = page === 'preview' ? `First ${INLINE_ROWS}` : range
  return {
    rows,
    label: `${label} of ${spans.length} spans`,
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
