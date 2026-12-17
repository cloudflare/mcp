/**
 * The Workers trace App's own controls, recorded as anonymous usage events
 * (`useRecordControl`, `src/mcp-apps/app-shell/record-control.ts`) and checked
 * by the Worker against this list (`controls` in `./tool.ts`). Never a span's
 * name, an ID, a field or anything typed: only which control.
 *
 * Inline card:
 * - `next_spans`: page through the spans, when the host can't show fullscreen
 *
 * Fullscreen:
 * - `search`: start a search (the first character typed into an empty search box)
 * - `fold`: fold or unfold a span's children (the caret, or ArrowLeft and ArrowRight)
 * - `inspect`: open a span in the inspector (a click, Enter or Space)
 * - `close_span`: close the inspector (its Close button, or Escape where it covers the rows)
 * - `related`: open the span's parent or a child from the inspector
 * - `zoom`, `reset_zoom`: zoom the time axis to a span, and back to the whole trace
 * - `search_fields`: start a search of the span's fields
 * - `copy_id`: copy a span, parent, trace, Ray or invocation ID
 * - `copy_field`: copy one field's value
 * - `copy_attributes`: copy all the span's fields
 *
 * View full trace, Try again and opening a link are recorded for every App
 * already (`display_mode`, `retry`, `open_link`).
 */
export const WORKERS_TRACE_CONTROLS = [
  'next_spans',
  'search',
  'fold',
  'inspect',
  'close_span',
  'related',
  'zoom',
  'reset_zoom',
  'search_fields',
  'copy_id',
  'copy_field',
  'copy_attributes'
] as const

export type WorkersTraceControl = (typeof WORKERS_TRACE_CONTROLS)[number]
