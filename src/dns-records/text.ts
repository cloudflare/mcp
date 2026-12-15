/**
 * The DNS Records App's text: for a client without the view (`textResult`),
 * everything the card says as plain text, and for one with it (`modelText`),
 * the same facts with fewer records and a note that the card shows them.
 */
import { MAIL_ROLES } from './contract'
import type { DnsRecord, DnsRecordsResult } from './contract'
import { ttlText } from './records'
import { truncateResponse } from '../truncate'

/** The most records the model text lists when the view shows them all. */
export const MODEL_RECORDS = 50
/** The most of one value (content, comment) a text line carries; structuredContent keeps them whole. */
export const TEXT_VALUE_CHARS = 300

const clip = (text: string) =>
  text.length > TEXT_VALUE_CHARS
    ? `${text.slice(0, TEXT_VALUE_CHARS)}…(${text.length} chars)`
    : text

const count = (n: number) => n.toLocaleString('en-US')
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`

/** A value on one line: its own line breaks become spaces, so a TXT value or comment can't pass for lines of its own. */
const oneLine = (v: string) => v.replaceAll(/[\r\n]+/g, ' ')

/** One record on one line: name, type, content, priority, proxy status, TTL, then comment and tags when set. */
export function recordLine(record: DnsRecord): string {
  return [
    `${oneLine(record.name)} ${record.type} ${oneLine(clip(record.content))}`,
    ...(record.priority !== undefined ? [`priority ${record.priority}`] : []),
    record.proxied ? 'proxied' : 'DNS only',
    `TTL ${ttlText(record.ttl)}`,
    ...(record.comment ? [`comment: ${oneLine(clip(record.comment))}`] : []),
    ...(record.tags.length ? [`tags: ${oneLine(record.tags.join(', '))}`] : [])
  ].join(' · ')
}

/** What the result was read with, in words. */
function filterText(result: DnsRecordsResult): string {
  const f = result.filter
  if (f.mail) {
    return 'Mail records: MX at the apex, the SPF TXT at the apex, DMARC at _dmarc, DKIM under _domainkey.'
  }
  const parts = [
    ...(f.type ? [`type ${f.type}`] : []),
    ...(f.name ? [`name ${f.name}`] : []),
    ...(f.search ? [`search "${f.search}"`] : []),
    ...(f.proxied !== undefined ? [f.proxied ? 'proxied only' : 'DNS only'] : [])
  ]
  return parts.length ? `Filter: ${parts.join(', ')}.` : 'Whole zone, no filter.'
}

/** How much of the matching records the result holds. */
function coverageText(result: DnsRecordsResult): string {
  const held = result.records.length
  if (result.complete) {
    return held === 0
      ? 'No records match.'
      : `All ${plural(result.totalCount, 'matching record')} are held.`
  }
  return `Holds ${count(held)} of ${plural(result.totalCount, 'matching record')}.`
}

/** The zone-wide counts, by type, most first. */
function countsText(counts: NonNullable<DnsRecordsResult['counts']>): string {
  const types = Object.entries(counts.byType)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([type, n]) => `${type} ${count(n)}`)
  return `Whole zone by type: ${types.join(', ') || 'none'}. Proxied: ${count(counts.proxied)}.`
}

/** Mail mode's roles: how many records each holds, and the absences as facts. */
function mailText(mail: NonNullable<DnsRecordsResult['mail']>): Array<string> {
  const held = MAIL_ROLES.filter((role) => !mail.unread.includes(role))
    .map((role) => `${role} ${mail.roles[role].length}`)
    .join(', ')
  return [
    `By role: ${held}.`,
    ...(mail.missing.length
      ? [
          `The zone holds no ${mail.missing.join(', ')} record${mail.missing.length === 1 ? '' : 's'}.`
        ]
      : []),
    ...(mail.unread.length ? [`Not read: ${mail.unread.join(', ')}.`] : [])
  ]
}

/** The records' lines: mail mode under each role, any other in the result's order. */
function recordLines(result: DnsRecordsResult, records: ReadonlyArray<DnsRecord>): Array<string> {
  const { mail } = result
  if (!mail) {
    return records.map(recordLine)
  }
  const byId = new Map(records.map((r) => [r.id, r]))
  return MAIL_ROLES.flatMap((role) => {
    const listed = mail.roles[role].flatMap((id) => {
      const record = byId.get(id)
      return record ? [recordLine(record)] : []
    })
    return listed.length ? [`${role}:`, ...listed.map((line) => `  ${line}`)] : []
  })
}

/** Everything but the note: the zone, filter, coverage, counts, mail roles, stop, records and limitations. */
function factsText(result: DnsRecordsResult, maxRecords: number): Array<string> {
  const listed = result.records.slice(0, maxRecords)
  const more = result.records.length - listed.length
  return [
    `DNS records for ${result.zone.name} (zone ${result.zone.id}), read at ${result.readAt}.`,
    filterText(result),
    coverageText(result),
    ...(result.counts ? [countsText(result.counts)] : []),
    ...(result.mail ? mailText(result.mail) : []),
    ...(result.stopped ? [`Stopped: ${result.stopped.text}`] : []),
    ...(listed.length ? ['', 'Records (name · type · content · proxy · TTL):'] : []),
    ...recordLines(result, listed),
    ...(more > 0 ? [`…and ${plural(more, 'more record')} held.`] : []),
    ...(result.limitations.length
      ? ['', 'Limitations:', ...result.limitations.map((l) => `- ${l}`)]
      : [])
  ]
}

/** The text for a client without the view: every fact the card shows, as plain text, every record held. */
export function textResult(result: DnsRecordsResult): string {
  return factsText(result, result.records.length).join('\n')
}

/** What the card shows, for the model: so it answers rather than redrawing the records. */
export function shownNote(result: DnsRecordsResult): string {
  const unheld = result.totalCount - result.records.length
  const rest = result.filter.mail
    ? ''
    : unheld > 0
      ? ` The result holds ${count(result.records.length)} of ${count(result.totalCount)}; the other ${count(unheld)} are in the zone but not here: the card's full screen view pages through and searches them all, or call dns_records again with type, name or search.`
      : ' Full screen, the card pages through and searches every record in the zone.'
  return `The user sees these records in the card above your reply.${rest} Answer the question in a sentence or two; the records are already on screen, so a table or list of them repeats the card.`
}

/** The text for a client that renders the view: the note, then the facts with at most {@link MODEL_RECORDS} records. */
export function modelText(result: DnsRecordsResult): string {
  const listed = Math.min(result.records.length, MODEL_RECORDS)
  const sample =
    result.records.length > MODEL_RECORDS
      ? [
          `This text lists the first ${MODEL_RECORDS} of the ${count(result.records.length)} records the card holds.`
        ]
      : []
  // The model re-reads this on every later turn: past Code Mode's cap (long TXT values) it is cut the same way.
  return truncateResponse(
    [shownNote(result), ...sample, '', ...factsText(result, listed)].join('\n')
  )
}
