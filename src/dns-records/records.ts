/**
 * Cloudflare's DNS records list body as the App's records, for the tool and
 * for the view's own reads (which get the same body through the generated
 * `dns_records_list`). Pure: no Worker or DOM imports.
 */
import { z } from 'zod'
import type { DnsRecord } from './contract'

const ApiRecord = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string(),
  content: z.string().nullish(),
  proxied: z.boolean().nullish(),
  proxiable: z.boolean().nullish(),
  ttl: z.number(),
  priority: z.number().nullish(),
  data: z.record(z.string(), z.unknown()).nullish(),
  comment: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  modified_on: z.string().nullish()
})

/** A DNS records list, as far as the App reads it. */
export const DnsListBody = z.object({
  result: z.array(ApiRecord),
  result_info: z.object({ total_count: z.number().int().nonnegative().optional() }).nullish()
})
export type DnsListBody = z.infer<typeof DnsListBody>

/** A scalar as it is; anything else as JSON text, so a record's parts stay whole. */
const scalar = (v: unknown): string | number | boolean | null =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    ? v
    : JSON.stringify(v)

/** One API record as the App's record: values whole, `comment` only when set. */
export function toDnsRecord(record: z.infer<typeof ApiRecord>): DnsRecord {
  return {
    id: record.id,
    type: record.type,
    name: record.name,
    content: record.content ?? '',
    proxied: record.proxied ?? false,
    proxiable: record.proxiable ?? false,
    ttl: record.ttl,
    ...(typeof record.priority === 'number' && { priority: record.priority }),
    ...(record.data && {
      data: Object.fromEntries(Object.entries(record.data).map(([k, v]) => [k, scalar(v)]))
    }),
    ...(record.comment && { comment: record.comment }),
    tags: record.tags ?? [],
    modifiedOn: record.modified_on ?? ''
  }
}

/** One page of records and how many match. */
export interface DnsListPage {
  readonly records: Array<DnsRecord>
  readonly totalCount: number
}

/**
 * The records of a list body and how many match. Without `total_count`
 * (cursor pagination), the records held are all that is known.
 *
 * @throws {z.ZodError} when the body isn't a DNS records list.
 */
export function dnsListPage(body: unknown): DnsListPage {
  const parsed = DnsListBody.parse(body)
  return {
    records: parsed.result.map(toDnsRecord),
    totalCount: parsed.result_info?.total_count ?? parsed.result.length
  }
}

/** Whether a TXT value is an SPF record: `v=spf1` first, quoted or not. */
export const isSpf = (content: string) => /^\s*"?v=spf1(?:[\s"]|$)/i.test(content)

/** A TTL as people read it: Auto for 1, else seconds, minutes, hours or days when exact. */
export function ttlText(ttl: number): string {
  if (ttl === 1) {
    return 'Auto'
  }
  for (const [size, unit] of [
    [86_400, 'd'],
    [3600, 'h'],
    [60, 'min']
  ] as const) {
    if (ttl >= size && ttl % size === 0) {
      return `${ttl / size} ${unit}`
    }
  }
  return `${ttl} s`
}
