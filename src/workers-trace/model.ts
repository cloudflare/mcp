import { z } from 'zod'
import { sliceWholeCharacters } from '../truncate'
import { inspectorFields, SpanSource } from './inspector'
import type { SpanFields } from './inspector'
import { executionGroups, MAX_NAME_CHARS } from './contract'
import type { SpanStatus, TraceSpan, WorkersTrace } from './contract'

/** What one read of the trace returned: the raw events, and why it stopped early, if it did. */
interface TraceRead {
  readonly events: ReadonlyArray<unknown>
  /** Set when more events may exist than were read: a limitation, in words. */
  readonly partial?: string
}

/** The execution key stays in the collector. Only its palette index goes to the view. */
type SpanRecord = Omit<TraceSpan, 'depth'> & {
  readonly executionKey?: string
  readonly fields: SpanFields
}

/** A field kept only when it has the expected type: a malformed one counts as missing, not a malformed span. */
const optionalString = z.preprocess(
  (value) => (typeof value === 'string' ? value : undefined),
  z.string().optional()
)
const optionalNumber = z.preprocess(
  (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined),
  z.number().optional()
)

const SpanId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const EventType = z.object({ $metadata: z.object({ type: z.string() }) })
const SpanEvent = z.object({
  $metadata: z.object({
    traceId: z.string().min(1),
    spanId: SpanId,
    parentSpanId: optionalString,
    spanName: optionalString,
    service: optionalString,
    spanStatus: optionalString,
    statusCode: optionalNumber,
    error: optionalString,
    startTime: optionalNumber,
    endTime: optionalNumber,
    startTimeNs: optionalString,
    endTimeNs: optionalString
  }),
  source: SpanSource
})

function nanoseconds(value: string | undefined): bigint | undefined {
  if (!value || !/^\d{1,30}$/.test(value)) {
    return undefined
  }
  const ns = BigInt(value)
  return ns > 0n ? ns : undefined
}

/** HTTP spans can include a full URL or just the request path after the verb. */
function cleanName(value: string | undefined): string | undefined {
  const name = value
    ?.replaceAll(/\s+/g, ' ')
    .trim()
    .replace(
      /^(fetch|GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH) (?:\/|https?:\/\/).*$/i,
      '$1'
    )
    .replaceAll(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[URL]')
  if (!name) {
    return undefined
  }
  return name.length > MAX_NAME_CHARS ? `${sliceWholeCharacters(name, MAX_NAME_CHARS)}…` : name
}

function statusOf(spanStatus: string | undefined, error: string | undefined): SpanStatus {
  const status = spanStatus?.toLowerCase()
  if (error || status === 'error') {
    return 'error'
  }
  return status === 'ok' ? 'ok' : 'unknown'
}

/** One event as a span, `undefined` when it isn't a span of this trace, `'malformed'` when it is but can't be drawn. */
function toSpan(event: unknown, traceId: string): SpanRecord | 'malformed' | undefined {
  if (EventType.safeParse(event).data?.$metadata.type !== 'span') {
    return undefined
  }
  const parsed = SpanEvent.safeParse(event)
  if (!parsed.success) {
    return 'malformed'
  }
  const meta = parsed.data.$metadata
  if (meta.traceId.toLowerCase() !== traceId) {
    return undefined
  }
  const source = parsed.data.source
  const nsStart = nanoseconds(meta.startTimeNs)
  const nsEnd = nanoseconds(meta.endTimeNs)
  const precise = nsStart !== undefined && nsEnd !== undefined && nsEnd >= nsStart
  const startMs = precise ? Number(nsStart) / 1_000_000 : (meta.startTime ?? source?.startTime)
  const endMs = meta.endTime ?? source?.endTime
  if (startMs === undefined || startMs < 0) {
    return 'malformed'
  }
  const parentId = SpanId.safeParse(meta.parentSpanId).data
  const service = cleanName(meta.service)
  const script =
    optionalString.parse(source?.['cloudflare.script_name'] ?? source?.cloudflare?.script_name) ||
    meta.service
  const entrypoint = optionalString.parse(
    source?.['cloudflare.entrypoint'] ?? source?.cloudflare?.entrypoint
  )
  return {
    id: meta.spanId,
    fields: inspectorFields(source, meta.statusCode),
    executionKey:
      script || entrypoint ? JSON.stringify([script || null, entrypoint || null]) : undefined,
    ...(parentId && { parentId }),
    name: cleanName(meta.spanName) ?? '(unnamed span)',
    ...(service && { service }),
    startMs,
    durationMs: precise
      ? Number(nsEnd - nsStart) / 1_000_000
      : Math.max(0, (endMs ?? startMs) - startMs),
    status: statusOf(meta.spanStatus, meta.error)
  }
}

const byStart = (a: SpanRecord, b: SpanRecord) => a.startMs - b.startMs || a.id.localeCompare(b.id)

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * The trace's spans in preorder, each nested under its parent when that
 * parent was read. Malformed spans are dropped, orphans and spans in a parent
 * cycle start their own subtree at depth 0, and anything left out is named in
 * `limitations`. Iterative, so a deep or cyclic trace can't overflow the stack.
 */
export function buildWorkersTrace(
  traceId: string,
  read: TraceRead,
  window: { readonly from: number; readonly to: number }
) {
  const byId = new Map<string, SpanRecord>()
  let malformed = 0
  for (const event of read.events) {
    const span = toSpan(event, traceId)
    if (span === 'malformed') {
      malformed++
    } else if (span && !byId.has(span.id)) {
      byId.set(span.id, span)
    }
  }

  const children = new Map<string, Array<SpanRecord>>()
  const roots: Array<SpanRecord> = []
  let orphans = 0
  for (const span of byId.values()) {
    if (span.parentId && byId.has(span.parentId)) {
      const siblings = children.get(span.parentId) ?? []
      siblings.push(span)
      children.set(span.parentId, siblings)
    } else {
      roots.push(span)
      if (span.parentId) {
        orphans++
      }
    }
  }

  const spans: Array<TraceSpan> = []
  const details: Array<{ id: string; fields: SpanFields }> = []
  const placed = new Set<string>()
  const walk = (root: SpanRecord) => {
    const stack: Array<{ span: SpanRecord; depth: number; parentId?: string }> = [
      { span: root, depth: 0 }
    ]
    for (let next = stack.pop(); next; next = stack.pop()) {
      const { span, depth, parentId } = next
      if (placed.has(span.id)) {
        continue
      }
      placed.add(span.id)
      const { parentId: _declared, executionKey: _key, fields, ...summary } = span
      if (Object.values(fields).some((value) => value !== undefined)) {
        details.push({ id: span.id, fields })
      }
      spans.push({ ...summary, ...(parentId && { parentId }), depth })
      const kids = [...(children.get(span.id) ?? [])].sort(byStart)
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push({ span: kids[i], depth: depth + 1, parentId: span.id })
      }
    }
  }
  for (const root of [...roots].sort(byStart)) {
    walk(root)
  }
  // Whatever no root reached sits in a parent cycle: each cycle starts at its earliest span.
  let cycles = 0
  for (const span of [...byId.values()].sort(byStart)) {
    if (!placed.has(span.id)) {
      cycles++
      walk(span)
    }
  }

  const limitations: Array<string> = []
  if (read.partial) {
    limitations.push(read.partial)
  }
  if (!byId.size) {
    limitations.push(
      `No spans found for this trace between ${new Date(window.from).toISOString()} and ${new Date(window.to).toISOString()}. It may be outside this window, not sampled, or not yet ingested.`
    )
  } else if (!roots.some((span) => !span.parentId)) {
    limitations.push("The trace's root span wasn't read; its spans start at the top level.")
  }
  if (orphans) {
    limitations.push(
      `${plural(orphans, 'span whose parent was', 'spans whose parents were')} not read ${orphans === 1 ? 'is' : 'are'} shown at the top level.`
    )
  }
  if (cycles) {
    limitations.push(
      `${plural(cycles, 'parent cycle was', 'parent cycles were')} cut: each starts at its earliest span, at the top level.`
    )
  }
  if (malformed) {
    limitations.push(
      `${plural(malformed, 'span was', 'spans were')} left out: no usable span ID or start time.`
    )
  }
  return {
    trace: { kind: 'workers_trace', traceId, spans, limitations } satisfies WorkersTrace,
    details,
    executions: executionGroups(spans.map((span) => byId.get(span.id)?.executionKey))
  }
}
