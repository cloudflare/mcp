/**
 * Which generated tools Code Mode serves the DNS Records view. App-only
 * visibility hides them from the model but doesn't limit them, so this keeps
 * them to the reads the view makes: one zone's records, a page at a time with
 * the filters, search and sort the view offers (`dns_records_list`), and that
 * zone's BIND export with the same filters (`dns_records_export`, Copy as zone
 * file). Server-only.
 */
import { z } from 'zod'
import type { AppToolArguments } from '../mcp-apps/define'
import {
  DNS_RECORDS_EXPORT_TOOL,
  DNS_RECORDS_LIST_TOOL,
  DnsRecordTypeSchema,
  MAX_RECORDS
} from './contract'

/** A name or content filter: at most a domain name's length, or a TXT value's. */
const Filter = z.string().min(1).max(4096)

/** The record filters the view sends: a list page and an export take the same ones. */
const ViewFilters = {
  type: DnsRecordTypeSchema.optional(),
  name: Filter.optional(),
  'name.exact': Filter.optional(),
  'name.contains': Filter.optional(),
  'name.startswith': Filter.optional(),
  'name.endswith': Filter.optional(),
  search: Filter.optional(),
  content: Filter.optional(),
  'content.exact': Filter.optional(),
  'content.contains': Filter.optional(),
  'content.startswith': Filter.optional(),
  'content.endswith': Filter.optional(),
  proxied: z.boolean().optional(),
  match: z.enum(['any', 'all']).optional()
}

/**
 * A list page. `per_page` is at most {@link MAX_RECORDS}, the tool's own page,
 * which keeps a page well under the 1 MB an App reads (`MAX_READ_BYTES`), as
 * Code Mode caps the view's reads.
 */
const ListQuery = z.strictObject({
  ...ViewFilters,
  page: z.number().int().min(1).max(25_000).optional(),
  per_page: z.number().int().min(1).max(MAX_RECORDS).optional(),
  order: z
    .enum(['type', 'name', 'content', 'ttl', 'proxied', 'created_on', 'modified_on'])
    .optional(),
  direction: z.enum(['asc', 'desc']).optional()
})

/**
 * An export: the filters, and whether Cloudflare adds the zone's SOA and apex
 * NS records (the whole zone's file) or exports only the matching records (a
 * filtered view's). Not paged; the 1 MB an App reads caps it.
 */
const ExportQuery = z.strictObject({
  ...ViewFilters,
  include_generated_records: z.boolean().optional()
})

/** One zone by its ID. No headers or body. */
const ZonePath = z.strictObject({ zone_id: z.string().regex(/^[0-9a-f]{32}$/i) })
const ListRead = z.strictObject({ path: ZonePath, query: ListQuery.optional() })
const ExportRead = z.strictObject({ path: ZonePath, query: ExportQuery.optional() })

/**
 * Why Code Mode refuses this call from the view, or `undefined` to serve it:
 * only `dns_records_list` and `dns_records_export`, for one zone ID, with the
 * query parameters the view uses.
 */
export async function viewReadRefusal(
  tool: string,
  args: AppToolArguments
): Promise<string | undefined> {
  if (tool === DNS_RECORDS_LIST_TOOL) {
    const parsed = ListRead.safeParse(args)
    return parsed.success
      ? undefined
      : `The DNS records view reads one zone's records by zone ID, with page, per_page (at most ${MAX_RECORDS}), type, name and content filters, search, proxied, order, direction and match; ${where(parsed.error)} is refused. Use execute for any other read.`
  }
  if (tool === DNS_RECORDS_EXPORT_TOOL) {
    const parsed = ExportRead.safeParse(args)
    return parsed.success
      ? undefined
      : `The DNS records view exports one zone's records by zone ID, with type, name and content filters, search, proxied, match and include_generated_records; ${where(parsed.error)} is refused. Use execute for any other read.`
  }
  return `The DNS records view reads only with ${DNS_RECORDS_LIST_TOOL} and ${DNS_RECORDS_EXPORT_TOOL}; ${tool} is refused.`
}

const where = (error: z.ZodError) => error.issues[0]?.path.join('.') || 'arguments'
