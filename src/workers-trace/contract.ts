import { z } from 'zod'

/** The tool name. A permanent contract. */
export const WORKERS_TRACE_TOOL = 'workers_trace'
export const WORKERS_TRACE_TITLE = 'Workers trace'
/** The App's HTML resource, served as `text/html;profile=mcp-app`. */
export const WORKERS_TRACE_RESOURCE_URI = 'ui://cloudflare/workers-trace.html'

/** The widest window one call reads, and the default window ending now: Workers traces are kept 7 days. */
export const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** The most characters of a span or service name a result carries. */
export const MAX_NAME_CHARS = 120

const HEX_ID = /^[0-9a-fA-F]{32}$/
const HexId = z.string().regex(HEX_ID)
/** A Worker script name, as the dashboard's routes take it. */
export const ScriptName = z.string().regex(/^[a-zA-Z0-9_-]{1,63}$/)

const epochMs = z.number().int().min(0).max(253_402_300_799_999)

export const WorkersTraceInputSchema = z
  .strictObject({
    trace_id: z
      .string()
      .regex(HEX_ID, 'trace_id is 32 hexadecimal characters')
      .describe(
        'The trace ID: 32 hexadecimal characters. From a Workers Observability trace link, the 32-hex path segment after /traces/.'
      ),
    account_id: z
      .string()
      .regex(HEX_ID, 'account_id is 32 hexadecimal characters')
      .optional()
      .describe(
        'Account identifier. Optional when the session has exactly one account. From a dashboard link, the first path segment.'
      ),
    from: epochMs
      .optional()
      .describe(
        'Window start, Unix epoch milliseconds. From a dashboard trace link, its traceFrom query parameter. Pass with to; omit both for the last 7 days.'
      ),
    to: epochMs
      .optional()
      .describe(
        'Window end, Unix epoch milliseconds. From a dashboard trace link, its traceTo query parameter. Pass with from.'
      )
  })
  .refine((input) => (input.from === undefined) === (input.to === undefined), {
    message: 'Pass from and to together, or neither for the last 7 days.',
    path: ['to']
  })
  .refine((input) => input.from === undefined || input.to === undefined || input.from < input.to, {
    message: 'from must be earlier than to.',
    path: ['from']
  })
  .refine(
    (input) =>
      input.from === undefined || input.to === undefined || input.to - input.from <= MAX_WINDOW_MS,
    { message: 'The window from..to is at most 7 days.', path: ['to'] }
  )
export type WorkersTraceInput = z.output<typeof WorkersTraceInputSchema>

/** An unset OpenTelemetry status is unknown, not a successful span. */
const SpanStatusSchema = z.enum(['ok', 'error', 'unknown'])
export type SpanStatus = z.infer<typeof SpanStatusSchema>

/**
 * One span, in preorder. `parentId` is set only when the parent is an earlier
 * span of this result, at `depth - 1`; a root, an orphan whose parent wasn't
 * read, or a span cut out of a cycle has none and `depth` 0. Times are
 * absolute Unix epoch milliseconds (fractional when Cloudflare sent
 * nanoseconds); a child may end after its parent.
 */
const TraceSpanSchema = z.strictObject({
  id: z.string(),
  parentId: z.string().optional(),
  name: z.string().max(MAX_NAME_CHARS + 1),
  service: z
    .string()
    .max(MAX_NAME_CHARS + 1)
    .optional(),
  startMs: z.number(),
  durationMs: z.number().nonnegative(),
  status: SpanStatusSchema,
  depth: z.number().int().nonnegative()
})
export type TraceSpan = z.infer<typeof TraceSpanSchema>

/**
 * What the view draws: a trace's spans as a waterfall. No logs, attributes or
 * URLs. `spans` empty means Cloudflare answered with none in the window; a
 * refused read is a tool error, never an empty trace. `limitations` says, in
 * words, what the spans leave out (partial reads, orphans, cycles, the cap).
 */
export const traceOutput = z.strictObject({
  kind: z.literal('workers_trace'),
  traceId: z.string(),
  spans: z.array(TraceSpanSchema),
  limitations: z.array(z.string())
})
export type WorkersTrace = z.infer<typeof traceOutput>

/** View-only palette indices in the same order as the result's spans. */
export const TRACE_EXECUTIONS_META = 'cloudflare.com/traceExecutions'

export function executionGroups(keys: ReadonlyArray<string | undefined>) {
  const groups = new Map<string, number>()
  return keys.map((key) => {
    if (!key) {
      return null
    }
    const group = groups.get(key) ?? groups.size
    groups.set(key, group)
    return group
  })
}

/** Each span's execution group from the view `_meta`, or grouped by service when that is missing or doesn't fit the spans. */
export function spanExecutions(spans: ReadonlyArray<TraceSpan>, metadata: unknown) {
  const groups = z
    .array(z.int().nonnegative().lt(spans.length).nullable())
    .length(spans.length)
    .safeParse(metadata)
  const indices = groups.success ? groups.data : executionGroups(spans.map((span) => span.service))
  return new Map(spans.map((span, i) => [span.id, indices[i]]))
}

const LINK_GUIDANCE =
  'If the user gives a Workers Observability trace link, take trace_id from the segment after /traces/, account_id from its first path segment, and from and to from its traceFrom and traceTo query parameters.'

export const WORKERS_TRACE_DESCRIPTION = `Use this when the user asks why a Worker request or scheduled run was slow or failed, where the time went, or to see a trace or its waterfall, and gives a trace ID or shares a Workers Observability trace link, such as "why is this request slow?", "where did the time go in this trace?" or "show me trace 0123…". It reads the spans Cloudflare recorded for the trace, which the Worker's code and logs can't show: what ran, in which Worker, when, for how long, and which span failed. Read-only: it changes nothing. ${LINK_GUIDANCE} Omit from and to to search the last 7 days; a window is at most 7 days. In MCP Apps-capable chat it shows the trace as a waterfall the user can read, with each span nested under its parent, and a fullscreen inspector with selected execution details, not logs or raw telemetry. When the waterfall shows, your reply gives the takeaway (where the time went, which span failed), not the spans.`

export const WORKERS_TRACE_DESCRIPTION_WITHOUT_VIEW = `Use this when the user asks why a Worker request or scheduled run was slow or failed, where the time went, or about a trace, and gives a trace ID or shares a Workers Observability trace link, such as "why is this request slow?" or "where did the time go in this trace?". It reads the spans Cloudflare recorded for the trace, for you to summarize to the user: each span's name, Worker, start (Unix epoch ms), duration and error status, in tree order with its depth. Read-only: it changes nothing. ${LINK_GUIDANCE} Omit from and to to search the last 7 days; a window is at most 7 days. It returns no logs or span attributes.`

export const WORKERS_TRACE_ANNOTATIONS = {
  // Code Mode's SDK adds the title here; set it so both tool modes list the same tool.
  title: WORKERS_TRACE_TITLE,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
} as const

/** The result `_meta` key that carries the dashboard destination to the view, never to the model. */
export const TRACE_DASHBOARD_META = 'cloudflare.com/traceDashboard'

const TraceDashboardTargetSchema = z
  .object({ accountId: HexId, from: epochMs, to: epochMs })
  .refine((target) => target.from < target.to && target.to - target.from <= MAX_WINDOW_MS)

/** Worker metrics are a fixed dashboard destination, never a URL from telemetry. */
export function workerMetricsUrl(target: unknown, worker: string | undefined) {
  const parsed = TraceDashboardTargetSchema.safeParse(target)
  const script = ScriptName.safeParse(worker)
  if (!parsed.success || !script.success) {
    return undefined
  }
  return `https://dash.cloudflare.com/${parsed.data.accountId.toLowerCase()}/workers/services/view/${script.data}/production/metrics`
}

/** The dashboard's trace page, or `undefined` unless the trace and `target` (`accountId`, `from`, `to`) are valid. */
export function traceDashboardUrl(traceId: string, target: unknown): string | undefined {
  const trace = HexId.safeParse(traceId)
  const parsed = TraceDashboardTargetSchema.safeParse(target)
  if (!trace.success || !parsed.success) {
    return undefined
  }
  const { accountId, from, to } = parsed.data
  return `https://dash.cloudflare.com/${accountId.toLowerCase()}/observability/traces/${trace.data.toLowerCase()}?traceFrom=${from}&traceTo=${to}`
}
