/**
 * The DNS records view's own tool, `dns_records_view`, which the host's model
 * calls to read what the user sees: the card, or full screen's filters, rows
 * and picked record. Claude reads a view this way, and only for a remote
 * connector; it doesn't give the model `updateModelContext` (December 2026).
 * ChatGPT gets the same text pushed through `updateModelContext` instead.
 */
import type { App } from '@modelcontextprotocol/ext-apps'

export const DNS_RECORDS_VIEW_TOOL = 'dns_records_view'

// What the view shows now, in words. One view per frame, so one value.
let onScreen = ''

/** Records what the view shows now, for the next call of the view tool. */
export function showing(text: string): void {
  onScreen = text
}

/** Registers `dns_records_view` (a read of the view itself: no Cloudflare request). */
export function registerViewTool(app: App): void {
  app.registerTool(
    DNS_RECORDS_VIEW_TOOL,
    {
      title: 'Read the DNS records view',
      description:
        'What the user sees in the DNS records view right now: the zone, the search, filters, sort and page they chose, the records on screen, and the record they selected. Call it when the user refers to "these records", "this record", "the selected one" or anything else on screen. It reads the view only, not Cloudflare.',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
    },
    () => ({
      content: [
        { type: 'text', text: onScreen || 'The DNS records view has nothing on screen yet.' }
      ]
    })
  )
}
