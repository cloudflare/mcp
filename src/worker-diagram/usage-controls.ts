/**
 * The Worker diagram's own controls, recorded as anonymous usage events
 * (`useRecordControl`, `src/mcp-apps/app-shell/record-control.ts`) and checked
 * by the Worker against this list (`controls` in `./tool.ts`). Never a
 * Worker's, binding's or domain's name: only which control.
 *
 * - `inspect_worker`, `inspect_group`, `inspect_bindings`, `inspect_outputs`,
 *   `inspect_coverage`: open what was clicked on the map in the inspector,
 *   named by the kind of thing (a group's or an item's click is its group's)
 * - `inspector`: show or hide the inspector
 * - `draft`: open a draft (Add binding, and the like) to send to the chat
 * - `expand_urls`, `expand_triggers`, `expand_bindings`, `expand_coverage`,
 *   `expand_traffic`: open a list's or a section's rest (on opening only)
 *
 * Full map, Open in Cloudflare, sending a draft and Try again are recorded
 * for every App already (`display_mode`, `open_link`, `send_message`, `retry`).
 */
export const WORKER_DIAGRAM_CONTROLS = [
  'inspect_worker',
  'inspect_group',
  'inspect_bindings',
  'inspect_outputs',
  'inspect_coverage',
  'inspector',
  'draft',
  'expand_urls',
  'expand_triggers',
  'expand_bindings',
  'expand_coverage',
  'expand_traffic'
] as const

export type WorkerDiagramControl = (typeof WORKER_DIAGRAM_CONTROLS)[number]
