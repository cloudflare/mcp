/**
 * D1 Studio's own controls, recorded as anonymous usage events
 * (`useRecordControl`, `src/mcp-apps/app-shell/record-control.tsx`) and
 * checked by the Worker against this list (`controls` in `./tool.ts`). Never
 * the SQL, the rows or anything typed: only which control.
 *
 * - `rows`: show or hide the result's rows
 * - `more_rows`: show the rows past the first ten
 * - `page`: turn a page of rows
 * - `sort`: sort by a column
 * - `edit`: open the SQL to edit it
 * - `run`: run the SQL (the button or ⌘↵), when it is a read Run takes
 * - `revert`: go back to the agent's SQL
 * - `use_fix`: take a fix offered under the SQL (`Use starts_at`, `Remove it`)
 * - `copy_markdown`, `copy_csv`, `copy_json`: copy the rows in that format
 * - `copy_sql`: copy the SQL
 * - `console_query`: open a query from the fullscreen console's history
 * - `console_table`: run a table's first rows from the console's table list
 *
 * Fullscreen, Try again, opening a link, sending to the chat and D1's reads
 * are recorded for every App already (`display_mode`, `retry`, `open_link`,
 * `send_message`, `call_tool`).
 */
export const D1_STUDIO_CONTROLS = [
  'rows',
  'more_rows',
  'page',
  'sort',
  'edit',
  'run',
  'revert',
  'use_fix',
  'copy_markdown',
  'copy_csv',
  'copy_json',
  'copy_sql',
  'console_query',
  'console_table'
] as const

export type D1StudioControl = (typeof D1_STUDIO_CONTROLS)[number]
