/**
 * The threshold alert card's own controls (every threshold App shares the
 * view, `src/workers-usage-alert/app`), recorded as anonymous usage events
 * (`useRecordControl`, `src/mcp-apps/app-shell/record-control.ts`) and checked
 * by the Worker against this list (`controls` in `./define.ts`). Never the
 * threshold, the email or any account value: only which control.
 *
 * - `drag_line`: drag the line, or press on the chart to move it there
 * - `key_line`: move the line with the keyboard (once each time the line has focus)
 * - `type_limit`: type a number for the line (once each time typing starts)
 * - `email`: fill in the email (on leaving the field with an address in it)
 * - `submit`: press Create or Save, whether or not it sends
 * - `edit`: change an alert the card made
 *
 * Undo and Create's write are server tool calls, and the dashboard link is a
 * link, recorded for every App already (`call_tool`, `open_link`).
 */
export const THRESHOLD_ALERT_CONTROLS = [
  'drag_line',
  'key_line',
  'type_limit',
  'email',
  'submit',
  'edit'
] as const

export type ThresholdAlertControl = (typeof THRESHOLD_ALERT_CONTROLS)[number]
