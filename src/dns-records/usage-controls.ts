/**
 * The DNS records App's own controls, recorded as anonymous usage events
 * (`useRecordControl`, `src/mcp-apps/app-shell/record-control.ts`) and checked
 * by the Worker against this list (`controls` in `./tool.ts`). Never a zone, a
 * record's name or value, or anything typed: only which control.
 *
 * Inline cards:
 * - `more`: a "+N more" line, which opens full screen at the first record it hides
 * - `search_zone`: the empty card's Search the zone for the name asked about
 *
 * Both, the card and full screen's inspector:
 * - `copy_value`, `copy_name`: copy a record's value or name
 *
 * Full screen:
 * - `search`: start a search (the first character typed into an empty search box)
 * - `clear_search`: clear the search (its ×, or Escape)
 * - `type`: pick a record type (a chip, or the type select)
 * - `proxy`: pick a proxy status (Any, Proxied, DNS only)
 * - `remove_filter`: remove the answer's name or mail filter
 * - `clear_filters`: Clear search or Clear filters, when nothing matches
 * - `search_all`: Search all of the zone, when the answer's own filter matches nothing
 * - `sort`: sort by a column
 * - `page`: turn a page
 * - `inspect`: open a record in the inspector or its sheet (a click, a tap, Enter or Space)
 * - `close_record`: close the inspector or the sheet
 * - `copy_zone_file`, `copy_csv`: copy the records as a zone file or CSV
 * - `reread`: Try again after full screen's own read failed
 *
 * Full screen, Try again on the card, opening a link, the mail card's Help me
 * add (a message to the chat) and full screen's reads are recorded for every
 * App already (`display_mode`, `retry`, `open_link`, `send_message`, `call_tool`).
 */
export const DNS_RECORDS_CONTROLS = [
  'more',
  'search_zone',
  'copy_value',
  'copy_name',
  'search',
  'clear_search',
  'type',
  'proxy',
  'remove_filter',
  'clear_filters',
  'search_all',
  'sort',
  'page',
  'inspect',
  'close_record',
  'copy_zone_file',
  'copy_csv',
  'reread'
] as const

export type DnsRecordsControl = (typeof DNS_RECORDS_CONTROLS)[number]
