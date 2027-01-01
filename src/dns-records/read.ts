/**
 * The DNS Records App's reads: the zone by name or ID, its records with
 * Cloudflare's own filters, the zone-wide counts and mail mode's role reads.
 * Every read is a GET through the App's `apiReader`, so a refusal is the
 * direct tools' explained error with its step-up.
 */
import { z } from 'zod'
import { ApiReadError } from '../mcp-apps/api-read'
import type { ApiReader } from '../mcp-apps/api-read'
import { DNS_RECORD_TYPES, MAIL_ROLES, MAX_RECORDS } from './contract'
import type { DnsReadStop, DnsRecord, DnsRecordsResult, MailRole } from './contract'
import { DnsListBody, isSpf, toDnsRecord } from './records'

/** A zone ID: 32 hex characters. A zone name always has a dot. */
const ZONE_ID = /^[0-9a-f]{32}$/i

const Zone = z.object({
  id: z.string(),
  name: z.string(),
  account: z.object({ id: z.string(), name: z.string().optional() }).optional()
})
type Zone = z.infer<typeof Zone>

/**
 * The most extra reads the zone-wide counts take: one per record type and one
 * for proxied. Each is `per_page=1`, read for its `total_count`.
 */
export const MAX_COUNT_READS = DNS_RECORD_TYPES.length + 1
/** How many counting reads run at once. */
export const COUNT_CONCURRENCY = 4

/**
 * The types a zone most often holds, first: the counts stop once the types
 * counted add up to the zone's total, which proves the rest absent.
 */
const COUNT_ORDER: ReadonlyArray<string> = [
  'A',
  'CNAME',
  'TXT',
  'AAAA',
  'MX',
  'NS',
  'SRV',
  'CAA',
  'HTTPS',
  'SVCB',
  'PTR',
  'DS',
  'DNSKEY',
  'TLSA',
  'SSHFP',
  'NAPTR',
  'LOC',
  'CERT',
  'SMIMEA',
  'OPENPGPKEY',
  'URI'
]

/** Lower-case DNS labels joined by dots: letters, digits, `-`, `_` (`_dmarc`) and `*` (a wildcard). */
const DNS_NAME = /^[a-z0-9_*-]+(?:\.[a-z0-9_*-]+)*$/

/**
 * A domain name in lower-case ASCII, as Cloudflare stores it: punycode for a
 * Unicode label, no trailing dot. `undefined` when it isn't a domain name: a
 * URL's parts (`/`, `?`, `#`, `:`, `@`), an empty label (`..`) or anything
 * else outside a DNS label, checked after IDNA so a full-width `。` counts as
 * the dot it maps to.
 */
export function asciiName(name: string): string | undefined {
  const trimmed = name.trim().toLowerCase()
  // The URL parser would read these as a path, query, port or user rather than refuse them.
  if (!trimmed || /[\s/?#:@\\%[\]]/.test(trimmed)) {
    return undefined
  }
  let ascii = trimmed
  // Printable ASCII needs no IDNA conversion.
  if (!/^[\u0021-\u007e]+$/.test(trimmed)) {
    try {
      // The URL parser applies IDNA (UTS #46), as a browser does to a typed host.
      ascii = new URL(`http://${trimmed}/`).hostname
    } catch {
      return undefined
    }
  }
  ascii = ascii.replace(/\.$/, '')
  return DNS_NAME.test(ascii) ? ascii : undefined
}

/**
 * A record name filter in full: `@` is the apex, a name in the zone stays as
 * it is, and anything else is a label below the zone (`shop` →
 * `shop.example.com`). `undefined` when it isn't a domain name.
 */
export function fullRecordName(name: string, zoneName: string): string | undefined {
  if (name.trim() === '@') {
    return zoneName
  }
  const ascii = asciiName(name)
  if (!ascii) {
    return undefined
  }
  return ascii === zoneName || ascii.endsWith(`.${zoneName}`) ? ascii : `${ascii}.${zoneName}`
}

/** A records list path with its query: the zone's own records, filtered by Cloudflare. */
const recordsPath = (zoneId: string, query: Record<string, string>) =>
  `/zones/${encodeURIComponent(zoneId)}/dns_records?${new URLSearchParams(query).toString()}`

/** How a zone lookup ended: the zone, or the tool error that tells the model what to do. */
export type ZoneLookup = { ok: true; zone: Zone } | { ok: false; text: string }

/**
 * Find the zone by ID or by name. A name in more than one of the session's
 * accounts needs `account_id`.
 *
 * @throws {ApiReadError} for a refusal (a missing Zone Read empties the list, which is reported as one) or a failure.
 */
export async function lookupZone(
  reader: ApiReader,
  zone: string,
  accountId: string | undefined,
  explicitAccount: boolean
): Promise<ZoneLookup> {
  if (ZONE_ID.test(zone.trim())) {
    const id = zone.trim().toLowerCase()
    let found: Zone
    try {
      found = (await reader.get(`/zones/${id}`, z.object({ result: Zone }))).result
    } catch (error) {
      if (error instanceof ApiReadError && (error.status === 404 || error.status === 400)) {
        return {
          ok: false,
          text: `No zone with ID ${id} is visible to this connection. Pass the zone's domain name instead, or list the zones with GET /zones.`
        }
      }
      throw error
    }
    if (explicitAccount && accountId && found.account && found.account.id !== accountId) {
      return {
        ok: false,
        text: `Zone ${found.name} (${found.id}) is in account ${found.account.id}, not ${accountId}. Omit account_id when passing a zone ID.`
      }
    }
    return { ok: true, zone: found }
  }
  const name = asciiName(zone)
  if (!name || !name.includes('.')) {
    return {
      ok: false,
      text: `"${zone}" is not a domain name or zone ID. Pass zone as the domain, such as example.com, or the 32-character zone ID.`
    }
  }
  const query = new URLSearchParams({ name, per_page: '50' })
  if (accountId) {
    query.set('account.id', accountId)
  }
  const zones = (
    await reader.get(`/zones?${query.toString()}`, z.object({ result: z.array(Zone) }))
  ).result.filter((z) => z.name.toLowerCase() === name)
  if (zones.length === 0) {
    const parent = name.split('.').length > 2 ? name.slice(name.indexOf('.') + 1) : undefined
    const record = parent
      ? ` If ${name} is a record rather than a zone, pass its zone (such as ${parent}) as zone and ${name} as name.`
      : ''
    return {
      ok: false,
      text: `No zone named ${name} is visible to this connection${accountId ? ` in account ${accountId}` : ''}.${record} GET /zones lists the zones it can read.`
    }
  }
  if (zones.length > 1) {
    const accounts = zones
      .map((z) => `- ${z.account?.id ?? 'unknown'}${z.account?.name ? ` (${z.account.name})` : ''}`)
      .join('\n')
    return {
      ok: false,
      text: `${name} is a zone in ${zones.length} accounts. Pass account_id with one of them, or pass the zone ID:\n${accounts}`
    }
  }
  return { ok: true, zone: zones[0] }
}

/** One page of records and how many match. */
type Page = { records: Array<DnsRecord>; totalCount: number; read: number }

/**
 * Read up to {@link MAX_RECORDS} records with `query`, in Cloudflare's order.
 *
 * @throws {ApiReadError} for a refusal or a failure.
 */
async function readPage(
  reader: ApiReader,
  zoneId: string,
  query: Record<string, string>
): Promise<Page> {
  const body = await reader.get(
    recordsPath(zoneId, { ...query, per_page: String(MAX_RECORDS) }),
    DnsListBody
  )
  return {
    records: body.result.map(toDnsRecord),
    totalCount: body.result_info?.total_count ?? body.result.length,
    read: body.result.length
  }
}

/** The filters a records read sends, in Cloudflare's query names. */
export interface RecordFilter {
  readonly type?: string
  /** The full ASCII name. */
  readonly name?: string
  readonly search?: string
  readonly proxied?: boolean
}

/**
 * The records matching `filter`: one request for up to {@link MAX_RECORDS}.
 *
 * @throws {ApiReadError} for a refusal or a failure.
 */
export function readRecords(reader: ApiReader, zoneId: string, filter: RecordFilter) {
  return readPage(reader, zoneId, {
    ...(filter.type && { type: filter.type }),
    ...(filter.name && { 'name.exact': filter.name }),
    ...(filter.search && { search: filter.search }),
    ...(filter.proxied !== undefined && { proxied: String(filter.proxied) })
  })
}

/** How many records match `query`, from one `per_page=1` read. */
async function countOf(
  reader: ApiReader,
  zoneId: string,
  query: Record<string, string>
): Promise<number> {
  const body = await reader.get(recordsPath(zoneId, { ...query, per_page: '1' }), DnsListBody)
  const total = body.result_info?.total_count
  if (total === undefined) {
    throw new Error('Cloudflare sent no total_count')
  }
  return total
}

/** The counts of records held: exact when they are the whole zone. */
export function countsOf(
  records: ReadonlyArray<DnsRecord>
): NonNullable<DnsRecordsResult['counts']> {
  const byType: Record<string, number> = {}
  for (const record of records) {
    byType[record.type] = (byType[record.type] ?? 0) + 1
  }
  return { byType, proxied: records.filter((r) => r.proxied).length }
}

/** How long a 429's tool error says Cloudflare asked to wait (`rateLimitHint`), when it said. */
export function retryAfterOf(error: unknown): number | undefined {
  if (!(error instanceof ApiReadError)) {
    return undefined
  }
  const seconds = error.text.match(/asks to wait (\d+) seconds/)?.[1]
  return seconds === undefined ? undefined : Number(seconds)
}

const isRateLimited = (error: unknown) => error instanceof ApiReadError && error.status === 429

/**
 * The whole zone's counts by type and proxied, when it holds more records
 * than one result: a `per_page=1` read per type for its `total_count`, the
 * types the held page shows first, then the common ones, at most
 * {@link COUNT_CONCURRENCY} at once. Once the counted types add up to the
 * zone's total the rest are proven absent and not read, so a typical zone
 * takes a handful of reads; at most {@link MAX_COUNT_READS}. Any read that
 * fails leaves every count out, with the reason: never partial counts.
 */
export async function readZoneCounts(
  reader: ApiReader,
  zoneId: string,
  held: ReadonlyArray<DnsRecord>,
  totalCount: number,
  signal: AbortSignal
): Promise<{ counts: NonNullable<DnsRecordsResult['counts']> } | { limitation: string }> {
  const seen = Object.entries(countsOf(held).byType)
    .sort(([, a], [, b]) => b - a)
    .map(([type]) => type)
    .filter((type) => (DNS_RECORD_TYPES as ReadonlyArray<string>).includes(type))
  const order = [...new Set([...seen, ...COUNT_ORDER])]
  const byType: Record<string, number> = {}
  let proxied: number | undefined
  let sum = 0
  const left = 'Counts by type for the whole zone are left out'
  try {
    for (let at = 0; at < order.length && sum < totalCount; at += COUNT_CONCURRENCY) {
      const batch = order.slice(at, at + COUNT_CONCURRENCY)
      const [proxiedCount, ...counts] = await Promise.all([
        proxied === undefined ? countOf(reader, zoneId, { proxied: 'true' }) : proxied,
        ...batch.map((type) => countOf(reader, zoneId, { type }))
      ])
      proxied = proxiedCount
      batch.forEach((type, i) => {
        if (counts[i] > 0) {
          byType[type] = counts[i]
        }
        sum += counts[i]
      })
    }
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    return {
      limitation: isRateLimited(error)
        ? `${left}: Cloudflare rate limited the reads that count them.`
        : `${left}: a read that counts them failed.`
    }
  }
  if (sum !== totalCount || proxied === undefined) {
    return {
      limitation:
        sum > totalCount
          ? `${left}: the zone's records changed while they were counted.`
          : `${left}: the counts by type add up to ${sum}, not the zone's ${totalCount}, so the zone changed while they were counted or holds a type this tool doesn't count.`
    }
  }
  return { counts: { byType, proxied } }
}

/** A record mail mode reads in a role: DMARC and DKIM are TXT, or a CNAME that delegates them. */
const isTextOrAlias = (record: DnsRecord) => record.type === 'TXT' || record.type === 'CNAME'

/** Each role's read and which of its records are the role's. */
function mailReads(
  zoneName: string
): Record<MailRole, { query: Record<string, string>; keep: (record: DnsRecord) => boolean }> {
  return {
    MX: { query: { type: 'MX', 'name.exact': zoneName }, keep: () => true },
    SPF: {
      query: { type: 'TXT', 'name.exact': zoneName },
      keep: (record) => isSpf(record.content)
    },
    DMARC: { query: { 'name.exact': `_dmarc.${zoneName}` }, keep: isTextOrAlias },
    DKIM: {
      query: { 'name.endswith': `._domainkey.${zoneName}` },
      keep: (record) =>
        isTextOrAlias(record) && record.name.toLowerCase().endsWith(`._domainkey.${zoneName}`)
    }
  }
}

/** Mail mode's records, by role, with what it could and couldn't read. */
export type MailRead =
  | { ok: false; error: unknown }
  | {
      ok: true
      records: Array<DnsRecord>
      totalCount: number
      complete: boolean
      mail: NonNullable<DnsRecordsResult['mail']>
      stopped?: DnsReadStop
      limitations: Array<string>
    }

/**
 * Read the zone's mail records: MX at the apex (by priority), the apex TXT
 * that is SPF, the DMARC record at `_dmarc` and DKIM records under
 * `_domainkey` (TXT, or a CNAME delegating them), one read each, at once.
 * A refusal, or every read failing, is the call's error. Otherwise a read
 * that fails stops the result: the roles read are held, the rest are unread.
 */
export async function readMail(
  reader: ApiReader,
  zone: { id: string; name: string },
  signal: AbortSignal
): Promise<MailRead> {
  const reads = mailReads(zone.name)
  const settled = await Promise.allSettled(
    MAIL_ROLES.map((role) => readPage(reader, zone.id, reads[role].query))
  )
  if (signal.aborted) {
    throw signal.reason
  }
  const failures = settled.flatMap((s) => (s.status === 'rejected' ? [s.reason as unknown] : []))
  const refusal = failures.find(
    (error) => error instanceof ApiReadError && (error.status === 401 || error.status === 403)
  )
  if (refusal || failures.length === MAIL_ROLES.length) {
    return { ok: false, error: refusal ?? failures[0] }
  }

  const roles: NonNullable<DnsRecordsResult['mail']>['roles'] = {
    MX: [],
    SPF: [],
    DMARC: [],
    DKIM: []
  }
  const missing: Array<MailRole> = []
  const unread: Array<MailRole> = []
  const limitations: Array<string> = []
  const all: Array<DnsRecord> = []
  let unheld = 0
  MAIL_ROLES.forEach((role, i) => {
    const answer = settled[i]
    if (answer.status === 'rejected') {
      unread.push(role)
      return
    }
    const page = answer.value
    const kept = page.records.filter(reads[role].keep)
    if (role === 'MX') {
      kept.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    }
    if (page.totalCount > page.read) {
      unheld += page.totalCount - page.read
      limitations.push(
        `The ${role} read matched ${page.totalCount} records; the first ${page.read} were checked.`
      )
    }
    if (kept.length === 0 && page.totalCount <= page.read) {
      missing.push(role)
    }
    roles[role] = kept.map((r) => r.id)
    all.push(...kept)
  })
  const records = all.slice(0, MAX_RECORDS)
  if (all.length > records.length) {
    limitations.push(`Holds the first ${MAX_RECORDS} of the ${all.length} mail records found.`)
    const heldIds = new Set(records.map((r) => r.id))
    for (const role of MAIL_ROLES) {
      roles[role] = roles[role].filter((id) => heldIds.has(id))
    }
  }
  let stopped: DnsReadStop | undefined
  if (unread.length) {
    const limited = failures.find(isRateLimited)
    const wait = retryAfterOf(limited)
    const what = `the ${unread.join(', ')} ${unread.length === 1 ? 'read' : 'reads'}`
    stopped = limited
      ? {
          reason: 'rate_limited',
          ...(wait !== undefined && { retryAfterSeconds: wait }),
          text: `Cloudflare rate limited ${what}${wait !== undefined ? ` and asks to wait ${wait} seconds` : ''}, so ${unread.length === 1 ? 'that role is' : 'those roles are'} not shown.`
        }
      : {
          reason: 'failed',
          text: `${what[0].toUpperCase()}${what.slice(1)} failed, so ${unread.length === 1 ? 'that role is' : 'those roles are'} not shown.`
        }
    limitations.push(
      `Not read: ${unread.join(', ')}. Whether the zone holds those records is unknown.`
    )
  }
  return {
    ok: true,
    records,
    totalCount: all.length + unheld,
    complete: !stopped && unheld === 0 && all.length === records.length,
    mail: { missing, unread, roles },
    ...(stopped && { stopped }),
    limitations
  }
}
