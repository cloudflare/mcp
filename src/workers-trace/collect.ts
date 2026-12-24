import { z } from 'zod'
import { autoResolvedAccountId, missingAccountMessage } from '../auth/account-access'
import { ApiReadError, apiReader, isUnsupportedRead } from '../mcp-apps/api-read'
import type { AppContext, AppOutcome, ReadPost } from '../mcp-apps/define'
import {
  MAX_WINDOW_MS,
  TRACE_DASHBOARD_META,
  TRACE_EXECUTIONS_META,
  WORKERS_TRACE_TOOL
} from './contract'
import type { WorkersTrace, WorkersTraceInput } from './contract'
import { TRACE_DETAILS_META } from './inspector'
import { buildWorkersTrace } from './model'

/** The telemetry query endpoint, the one POST this App reads with, always with {@link traceQuery}'s body. */
const TELEMETRY_QUERY_TEMPLATE = '/accounts/{account_id}/workers/observability/telemetry/query'

/**
 * The query is a dry read: Cloudflare accepts the read permissions for it, which the spec, listing what a saved
 * query needs, leaves out. A refused read asks for Workers Observability Read, not write access.
 */
export const TRACE_READ_POSTS: ReadonlyArray<ReadPost> = [
  {
    template: TELEMETRY_QUERY_TEMPLATE,
    accepts: ['Observability Read', 'Workers Metadata Read-Only', 'Workers Observability Read'],
    askFor: ['Workers Observability Read']
  }
]

/** Spans read in the one page. */
const TRACE_PAGE_LIMIT = 100

/** A refused read's tool error is cut to this, keeping its status line, explanation and wait. */
const MAX_ERROR_CHARS = 2048

/**
 * The one query this App sends: one trace's spans in the window, as events,
 * not persisted (`dry`). Fixed but for the trace ID and window, as the
 * dashboard's trace details read it (`useTraceDetails`). Logs and span events
 * carry the trace ID too, so the type filter keeps them from filling the page
 * (the dashboard's span performance query filters the same way).
 */
function traceQuery(traceId: string, window: { from: number; to: number }) {
  return {
    queryId: `workers-trace-${traceId}`,
    view: 'events',
    dry: true,
    limit: TRACE_PAGE_LIMIT,
    ignoreSeries: true,
    timeframe: window,
    parameters: {
      datasets: ['otel'],
      filters: [
        { type: 'string', key: '$metadata.traceId', operation: 'eq', value: traceId },
        { type: 'string', key: '$metadata.type', operation: 'eq', value: 'span' }
      ]
    }
  }
}

/** The query's answer, as far as finding its events needs; each event is parsed on its own. */
const QueryAnswer = z.object({
  result: z.object({ events: z.object({ events: z.array(z.unknown()) }) })
})

/** Read one trace's spans: one bounded page of the telemetry query, shaped by {@link buildWorkersTrace}. */
export async function collectWorkersTrace(
  input: WorkersTraceInput,
  context: AppContext,
  signal: AbortSignal
): Promise<AppOutcome<WorkersTrace>> {
  const accountId = (input.account_id ?? autoResolvedAccountId(context.props))?.toLowerCase()
  if (!accountId) {
    return { ok: false, text: missingAccountMessage(context.props, 'Use GET /accounts.') }
  }
  const traceId = input.trace_id.toLowerCase()
  const to = input.to ?? Date.now()
  const window = { from: input.from ?? to - MAX_WINDOW_MS, to }

  const reader = apiReader(context, signal, WORKERS_TRACE_TOOL, { withoutErrorBody: true })
  try {
    const { body } = await reader.postRead(
      `/accounts/${encodeURIComponent(accountId)}/workers/observability/telemetry/query`,
      traceQuery(traceId, window)
    )
    const events = QueryAnswer.parse(body).result.events.events
    const partial =
      events.length >= TRACE_PAGE_LIMIT
        ? `Read ${TRACE_PAGE_LIMIT} spans. Some spans may be missing.`
        : undefined
    const { trace, executions, details } = buildWorkersTrace(
      traceId,
      { events: events.slice(0, TRACE_PAGE_LIMIT), partial },
      window
    )
    return {
      ok: true,
      value: trace,
      meta: context.view
        ? {
            [TRACE_DASHBOARD_META]: { accountId, ...window },
            [TRACE_EXECUTIONS_META]: executions,
            [TRACE_DETAILS_META]: details
          }
        : undefined
    }
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    if (error instanceof ApiReadError) {
      return { ok: false, text: error.text.slice(0, MAX_ERROR_CHARS), meta: error.result._meta }
    }
    if (isUnsupportedRead(error)) {
      return {
        ok: false,
        text: 'Cloudflare returned a trace answer this tool cannot read (over 1 MB, or not the expected shape). Try a narrower from/to window.'
      }
    }
    throw error
  }
}
