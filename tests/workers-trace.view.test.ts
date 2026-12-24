import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyLocale } from '../src/mcp-apps/app-shell/apply-locale'
import { resolveLocale } from '../src/mcp-apps/app-shell/locale'
import { inspectorStatus, traceDetails } from '../src/workers-trace/inspector'
import { spanExecutions, workerMetricsUrl } from '../src/workers-trace/contract'
import {
  elapsed,
  revealSpan,
  spanBar,
  timelineBounds,
  timelineCursor,
  timelineClock,
  timelineTicks,
  inlineSpanPage,
  rowKeyTarget,
  visibleSpans
} from '../src/workers-trace/app/timeline'

const root = {
  id: 'r',
  depth: 0,
  name: 'scheduled',
  startMs: 100,
  durationMs: 551,
  status: 'ok' as const
}
const spans = [
  root,
  { ...root, id: 'a', depth: 1, name: 'fetch' },
  { ...root, id: 'b', depth: 2, name: 'POST', startMs: 150, durationMs: 46_260 },
  { ...root, id: 'c', depth: 1, name: 'r2_get' }
]

// applyLocale sets lang and dir on the document, which this runtime doesn't have.
function useLocale(tag: string | undefined) {
  vi.stubGlobal('document', { documentElement: {} })
  applyLocale(resolveLocale(tag, ['en']))
}

afterEach(() => {
  useLocale(undefined)
  vi.unstubAllGlobals()
})

describe('Workers trace waterfall', () => {
  it('distinguishes an invocation outcome from HTTP errors and unset span status', () => {
    const unset = { ...root, status: 'unknown' as const }
    expect(inspectorStatus(unset, {}).label).toBe('Unknown')
    expect(inspectorStatus(unset, { 'cloudflare.outcome': 'exception' })).toEqual({
      tone: 'error',
      label: 'exception'
    })
    expect(inspectorStatus(unset, { 'cloudflare.outcome': 'ok' }).label).toBe('OK')
    expect(inspectorStatus({ ...root, status: 'error' }, { 'cloudflare.outcome': 'ok' }).tone).toBe(
      'error'
    )
    expect(
      inspectorStatus(unset, { 'cloudflare.outcome': 'ok', 'http.response.status_code': 503 })
    ).toEqual({ tone: 'error', label: 'HTTP 503 · Worker OK' })
  })

  it('ignores absent details and strips unrecognized fields from view metadata', () => {
    expect(traceDetails(undefined).size).toBe(0)
    expect(
      traceDetails([{ id: 'r', fields: { raw: 'secret', 'cloudflare.colo': 'LHR' } }]).get('r')
    ).toEqual({ 'cloudflare.colo': 'LHR' })
  })

  it('opens only a validated Worker metrics route', () => {
    const accountId = 'b'.repeat(32)
    const target = { accountId, from: 1000, to: 2000 }
    expect(workerMetricsUrl(target, 'shop-api')).toBe(
      `https://dash.cloudflare.com/${accountId}/workers/services/view/shop-api/production/metrics`
    )
    for (const invalid of ['..', 'bad/name', 'bad?query', 'https://example.com', 'a%2fb', ''])
      expect(workerMetricsUrl(target, invalid)).toBeUndefined()
    expect(workerMetricsUrl({ ...target, accountId: 'other' }, 'shop-api')).toBeUndefined()
  })

  it('keeps execution colors tied to span IDs when rows are filtered or folded', () => {
    const groups = spanExecutions(spans, [0, 1, 1, null])
    expect(visibleSpans(spans, new Set(), 'POST').map((span) => groups.get(span.id))).toEqual([1])
    expect(groups.get('c')).toBeNull()
  })

  it('falls back to services for missing, misaligned or invalid execution metadata', () => {
    const trace = [
      root,
      { ...spans[1], service: 'a' },
      { ...spans[2], service: 'b' },
      { ...spans[3], service: 'a' }
    ]
    for (const meta of [undefined, [0], [0, -1, 2, 3], [0, 1, 2, 4], ['a', 0, 0, 0]]) {
      expect([...spanExecutions(trace, meta).values()]).toEqual([null, 0, 1, 0])
    }
  })
  it('shows a child that outlives the root without extending the root', () => {
    expect(timelineBounds(spans)).toEqual({ start: 100, duration: 46_310 })
    expect(spans[0].durationMs).toBe(551)
  })
  it('zooms to the request while keeping the long child’s duration intact', () => {
    const window = { start: 100, duration: 551 }
    const bar = spanBar(spans[2], window)
    expect(bar?.left).toBeCloseTo((50 / 551) * 100)
    expect(bar?.width).toBeCloseTo((501 / 551) * 100)
    expect(bar?.endsLater).toBe(true)
    expect(spans[2].durationMs).toBe(46_260)
  })

  it('distinguishes overlapping spans, adjacent spans and instantaneous events at the edges', () => {
    const window = { start: 120, duration: 50 }
    expect(spanBar(root, window)).toEqual({
      left: 0,
      width: 100,
      startsEarlier: true,
      endsLater: true
    })
    expect(spanBar({ ...root, durationMs: 20 }, window)).toBeUndefined()
    expect(spanBar({ ...root, startMs: 170 }, window)).toBeUndefined()
    const point = { ...root, startMs: 170, durationMs: 0 }
    expect(spanBar(point, window)).toMatchObject({ left: 100, width: 0 })
    expect(spanBar(point, timelineBounds([point]))).toMatchObject({ left: 0, width: 0 })
  })

  it('reads the padded time axis and keeps the wall clock aligned when zooming', () => {
    const full = { start: 1000, duration: 1050 }
    const zoom = { start: 1400, duration: 100 }
    expect(timelineCursor(full, 0, 210)).toEqual({ offset: 0, timestamp: 1000 })
    expect(timelineCursor(full, 210, 210)).toEqual({ offset: 1050, timestamp: 2050 })
    expect(timelineCursor(full, 85, 210)).toEqual({ offset: 425, timestamp: 1425 })
    expect(timelineCursor(zoom, 50, 200)).toEqual({ offset: 25, timestamp: 1425 })
    expect(timelineCursor(zoom, -1, 200)).toBeUndefined()
    expect(timelineCursor(zoom, 201, 200)).toBeUndefined()
    expect(timelineCursor(zoom, 0, 0)).toBeUndefined()
    expect(timelineCursor({ start: 0, duration: 0 }, 50, 200)).toBeUndefined()
    expect(timelineCursor({ start: 1e20, duration: 100 }, 50, 200)).toBeUndefined()
  })

  it('uses the host time zone and milliseconds, falling back to local time', () => {
    const instant = Date.parse('2026-01-02T00:00:00.125Z')
    expect(timelineClock('UTC').format(instant)).toBe('00:00:00.125')
    expect(timelineClock('America/New_York').format(instant)).toBe('19:00:00.125')
    expect(timelineClock('bad/zone').format(instant)).toBe(timelineClock().format(instant))
  })

  it('fits the time scale to the available width and handles an instantaneous trace', () => {
    expect(timelineTicks(46_505 * 1.05, 420)).toEqual([0, 15_000, 30_000, 45_000])
    expect(timelineTicks(0, 640)).toEqual([0])
    expect(timelineTicks(0.004, 400)).toEqual([0, 0.001, 0.002, 0.003, 0.004])
  })
  it('steps a long trace by minutes, hours and days', () => {
    const MINUTE = 60_000
    const HOUR = 60 * MINUTE
    expect(timelineTicks(2 * HOUR * 1.05, 640)).toEqual([0, 0.5, 1, 1.5, 2].map((h) => h * HOUR))
    expect(timelineTicks(12 * MINUTE, 640)).toEqual([0, 2, 4, 6, 8, 10, 12].map((m) => m * MINUTE))
    expect(timelineTicks(7 * 24 * HOUR * 1.05, 640)).toEqual([0, 48, 96, 144].map((h) => h * HOUR))
    // Past the longest step, whole hours.
    expect(timelineTicks(7 * 24 * HOUR * 1.05, 100).every((t) => t % HOUR === 0)).toBe(true)
  })
  it('reads durations from microseconds to hours, rounding up to the next unit', () => {
    expect(elapsed(0.004)).toBe('4 µs')
    expect(elapsed(42)).toBe('42 ms')
    expect(elapsed(1130)).toBe('1.13 s')
    expect(elapsed(999.999)).toBe('1 s')
    expect(elapsed(125_000)).toBe('2.08 min')
    expect(elapsed(59_999)).toBe('1 min')
    expect(elapsed(7_200_000)).toBe('2 h')
    expect(elapsed(7 * 24 * 3_600_000)).toBe('168 h')
    expect(elapsed(0)).toBe('0 ms')
  })
  it('formats durations in the host’s locale', () => {
    useLocale('de-DE')
    expect(elapsed(1130)).toBe('1,13 s')
    expect(elapsed(1_234_567 * 60_000)).toBe('20.576,12 h')
  })
  it('shows the first five spans in order, then the remainder when paging inline', () => {
    const first = [...spans, { ...root, id: 'd' }]
    const failure = { ...root, id: 'e', status: 'error' as const, durationMs: 50_000 }
    const trace = [...first, failure]
    const page = inlineSpanPage(trace, 0)
    expect(page.rows).toEqual(first)
    expect(inlineSpanPage(trace, page.nextPage)).toEqual({
      rows: [failure],
      label: '6 of 6 spans',
      nextPage: 0
    })
    expect(inlineSpanPage(first, 0).nextPage).toBe(0)
    expect(inlineSpanPage(trace, 'preview').label).toBe('6 spans')
    expect(inlineSpanPage(trace, 0).label).toBe('1–5 of 6 spans')
    expect(inlineSpanPage(spans, 1).rows).toEqual(spans)
  })
  it('omits the count when the whole trace fits on the card', () => {
    for (const trace of [[root], spans, [...spans, root]]) {
      expect(inlineSpanPage(trace, 'preview').label).toBeUndefined()
      expect(inlineSpanPage(trace, 0).label).toBeUndefined()
    }
  })
  it('opens a span inside folded ancestors and keeps the other branch folded', () => {
    const trace = [
      root,
      { ...spans[1], parentId: 'r' },
      { ...spans[2], parentId: 'a' },
      { ...spans[3], parentId: 'r' },
      { ...spans[2], parentId: 'c', id: 'other' }
    ]
    const folded = revealSpan(trace, new Set(['r', 'a', 'c']), 'b')
    expect(visibleSpans(trace, folded, '').map((span) => span.id)).toEqual(['r', 'a', 'b', 'c'])
  })

  it('search finds folded descendants and clearing it restores the fold', () => {
    const folded = new Set(['a'])
    expect(visibleSpans(spans, folded, 'post')).toEqual([spans[2]])
    expect(visibleSpans(spans, folded, '').map((span) => span.id)).toEqual(['r', 'a', 'c'])
  })

  describe('row keys', () => {
    const tree: Parameters<typeof rowKeyTarget>[0] = [
      root,
      { ...spans[1], parentId: 'r' },
      { ...spans[2], parentId: 'a' },
      { ...spans[3], parentId: 'r' }
    ]
    const parents = new Set(tree.map((span) => span.parentId))
    const key = (
      shown: typeof tree,
      id: string,
      name: string,
      folded = new Set<string>(),
      query = ''
    ) =>
      rowKeyTarget(
        shown,
        shown.findIndex((span) => span.id === id),
        name,
        { folded, parents, query }
      )

    it('moves between rows with the arrows, Home and End, and stays on the last row', () => {
      expect(key(tree, 'a', 'ArrowDown')).toEqual({ kind: 'row', id: 'b' })
      expect(key(tree, 'a', 'ArrowUp')).toEqual({ kind: 'row', id: 'r' })
      expect(key(tree, 'b', 'Home')).toEqual({ kind: 'row', id: 'r' })
      expect(key(tree, 'a', 'End')).toEqual({ kind: 'row', id: 'c' })
      expect(key(tree, 'c', 'ArrowDown')).toEqual({ kind: 'none' })
    })

    it('goes up into the search from the first row', () => {
      expect(key(tree, 'r', 'ArrowUp')).toEqual({ kind: 'search' })
    })

    it('folds an open branch on ArrowLeft and opens a folded one on ArrowRight', () => {
      expect(key(tree, 'a', 'ArrowLeft')).toEqual({ kind: 'fold', id: 'a' })
      const shown = visibleSpans(tree, new Set(['a']), '')
      expect(key(shown, 'a', 'ArrowRight', new Set(['a']))).toEqual({ kind: 'fold', id: 'a' })
      expect(key(tree, 'a', 'ArrowRight')).toBeUndefined()
    })

    it('goes to the parent on ArrowLeft from a leaf or a folded branch', () => {
      expect(key(tree, 'b', 'ArrowLeft')).toEqual({ kind: 'row', id: 'a' })
      const shown = visibleSpans(tree, new Set(['a']), '')
      expect(key(shown, 'a', 'ArrowLeft', new Set(['a']))).toEqual({ kind: 'row', id: 'r' })
      expect(key(tree, 'r', 'ArrowLeft', new Set(['r']))).toBeUndefined()
    })

    it('folds nothing while a search shows a flat list, and leaves other keys alone', () => {
      const found = visibleSpans(tree, new Set(), 'fetch')
      expect(key(found, 'a', 'ArrowLeft', new Set(), 'fetch')).toBeUndefined()
      expect(key(found, 'a', 'ArrowRight', new Set(['a']), 'fetch')).toBeUndefined()
      expect(key(tree, 'a', 'Enter')).toBeUndefined()
      expect(key(tree, 'a', 'x')).toBeUndefined()
    })
  })
})
