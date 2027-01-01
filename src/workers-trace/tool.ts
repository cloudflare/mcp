import { defineMcpApp } from '../mcp-apps/define'
import { appHtml } from './app-html.generated'
import { collectWorkersTrace, TRACE_READ_POSTS } from './collect'
import {
  traceOutput,
  WORKERS_TRACE_ANNOTATIONS,
  WORKERS_TRACE_DESCRIPTION,
  WORKERS_TRACE_DESCRIPTION_WITHOUT_VIEW,
  WORKERS_TRACE_RESOURCE_URI,
  WORKERS_TRACE_TITLE,
  WORKERS_TRACE_TOOL,
  WorkersTraceInputSchema
} from './contract'
import { WORKERS_TRACE_CONTROLS } from './usage-controls'

/** workers_trace: one Workers distributed trace's spans, drawn as a waterfall. Read-only, no appTools. */
export const workersTraceApp = defineMcpApp({
  name: WORKERS_TRACE_TOOL,
  title: WORKERS_TRACE_TITLE,
  description: WORKERS_TRACE_DESCRIPTION,
  descriptionWithoutView: WORKERS_TRACE_DESCRIPTION_WITHOUT_VIEW,
  annotations: WORKERS_TRACE_ANNOTATIONS,
  input: WorkersTraceInputSchema,
  output: traceOutput,
  resource: {
    uri: WORKERS_TRACE_RESOURCE_URI,
    name: WORKERS_TRACE_TITLE,
    html: appHtml,
    prefersBorder: false
  },
  readPosts: TRACE_READ_POSTS,
  controls: WORKERS_TRACE_CONTROLS,
  modelText: ({ spans, limitations }) => {
    const longest = [...spans].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)
    const errors = spans.filter((span) => span.status === 'error')
    return `The user sees the waterfall. Summarize the main finding without listing the spans. A child can outlive its parent; do not assume it blocked the request.\n\n${JSON.stringify({ spanCount: spans.length, longest, errorCount: errors.length, errors: errors.slice(0, 5), limitations })}`
  },
  textResult: (value) => JSON.stringify(value),
  run: collectWorkersTrace
})
