/**
 * What the DNS records view says and how it groups a zone, as pure functions
 * of the tool result: the names map, mail roles, coverage and count wording,
 * and the full screen's plan for a query (from the answer, or a read).
 */
import { MAIL_ROLES } from '../contract'
import type { DnsRecord, DnsRecordsResult, MailRole } from '../contract'
import { isSpf, ttlText } from '../records'

export const count = (n: number) => n.toLocaleString('en-US')
export const plural = (n: number, one: string, many = `${one}s`) =>
  `${count(n)} ${n === 1 ? one : many}`

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
const p2 = (n: number) => String(n).padStart(2, '0')

/** "read 13 Dec, 14:05 UTC", or "read 14:05 UTC" where a line is short. */
export function readText(iso: string, short = false): string {
  const d = new Date(iso)
  const time = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`
  return short ? `read ${time}` : `read ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${time}`
}

/** "9 Nov 2026". */
export function dateText(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? '—'
    : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

/** One punycode label (RFC 3492) as Unicode. @throws {Error} when it isn't punycode. */
function decodeLabel(input: string): string {
  const out: Array<number> = []
  const b = input.lastIndexOf('-')
  for (let j = 0; j < Math.max(b, 0); j++) {
    out.push(input.charCodeAt(j))
  }
  let i = 0
  let n = 128
  let bias = 72
  for (let idx = b > 0 ? b + 1 : 0; idx < input.length;) {
    const old = i
    for (let w = 1, k = 36; ; k += 36) {
      const c = input.charCodeAt(idx++)
      // Both ends of each range, so a character outside them (_, *) is no digit and the label stays as it is.
      const digit =
        c >= 48 && c <= 57
          ? c - 22
          : c >= 65 && c <= 90
            ? c - 65
            : c >= 97 && c <= 122
              ? c - 97
              : 36
      if (Number.isNaN(c) || digit >= 36) {
        throw new Error('not punycode')
      }
      i += digit * w
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
      if (digit < t) {
        break
      }
      w *= 36 - t
    }
    let delta = old === 0 ? Math.floor((i - old) / 700) : (i - old) >> 1
    delta += Math.floor(delta / (out.length + 1))
    let k = 0
    for (; delta > 455; k += 36) {
      delta = Math.floor(delta / 35)
    }
    bias = Math.floor(k + (36 * delta) / (delta + 38))
    n += Math.floor(i / (out.length + 1))
    i %= out.length + 1
    out.splice(i++, 0, n)
  }
  return String.fromCodePoint(...out)
}

/** A name as people read it: each `xn--` label decoded. */
export function toUnicode(name: string): string {
  return name
    .split('.')
    .map((label) => {
      if (!/^xn--/i.test(label)) {
        return label
      }
      try {
        return decodeLabel(label.slice(4))
      } catch {
        return label
      }
    })
    .join('.')
}

export const isIdn = (name: string) => /(^|\.)xn--/i.test(name)

/** A record name under the zone: the apex, or its label below the zone (Unicode). */
export function relativeName(name: string, zone: string) {
  const lower = name.toLowerCase()
  const z = zone.toLowerCase()
  if (lower === z) {
    return { apex: true, label: toUnicode(zone) }
  }
  return {
    apex: false,
    label: toUnicode(lower.endsWith(`.${z}`) ? name.slice(0, -(z.length + 1)) : name)
  }
}

/** Whether a name's own labels (not the zone's) are internationalised: the zone's mark is said once, in the head. */
export const ownIdn = (name: string, zone: string) =>
  isIdn(name.toLowerCase().endsWith(`.${zone.toLowerCase()}`) ? name.slice(0, -zone.length) : name)

/** The mail role a record plays, the way mail mode reads them: DMARC and DKIM as TXT or a delegating CNAME. */
export function mailRoleOf(record: DnsRecord, zone: string): MailRole | undefined {
  const name = record.name.toLowerCase()
  const z = zone.toLowerCase()
  const textOrAlias = record.type === 'TXT' || record.type === 'CNAME'
  if (record.type === 'MX') {
    return name === z ? 'MX' : undefined
  }
  if (record.type === 'TXT' && name === z && isSpf(record.content)) {
    return 'SPF'
  }
  if (textOrAlias && name === `_dmarc.${z}`) {
    return 'DMARC'
  }
  return textOrAlias && name.endsWith(`._domainkey.${z}`) ? 'DKIM' : undefined
}

export const hasPriority = (r: DnsRecord) =>
  (r.type === 'MX' || r.type === 'SRV') && r.priority !== undefined

/** Cloudflare's order, with one name's MX or SRV records by priority. */
function sortForDisplay(records: ReadonlyArray<DnsRecord>): Array<DnsRecord> {
  return records
    .map((r, i) => ({ r, i }))
    .sort(({ r: x, i: a }, { r: y, i: b }) =>
      x.type === y.type && x.name === y.name && hasPriority(x) && hasPriority(y)
        ? (x.priority ?? 0) - (y.priority ?? 0) || a - b
        : a - b
    )
    .map(({ r }) => r)
}

/** What a record points to as people read it: host names decoded. */
export function valueText(r: DnsRecord): string {
  if (r.type === 'CNAME' || r.type === 'MX' || r.type === 'NS') {
    return toUnicode(r.content)
  }
  if (r.type === 'SRV') {
    return r.content
      .split(/\s+/)
      .map((part, i) => (i === 2 ? toUnicode(part) : part))
      .join(' ')
  }
  return r.content
}

/** The lengths of a TXT value's quoted strings, when it has more than one. */
export function txtStrings(content: string): Array<number> {
  const strings = content.match(/"(?:[^"\\]|\\.)*"/g) ?? []
  return strings.length > 1 ? strings.map((s) => s.length - 2) : []
}

/** "757 characters · 3 strings (255 + 255 + 239)". */
export function lengthLine(r: DnsRecord): string {
  const strings = r.type === 'TXT' ? txtStrings(r.content) : []
  return [
    plural(r.content.length, 'character'),
    ...(strings.length ? [`${strings.length} strings (${strings.join(' + ')})`] : [])
  ].join(' · ')
}

/**
 * Values at least this long say their length when cut: a shorter one cut by a
 * few characters only lost room to its own mark, and its ellipsis says enough.
 */
export const LONG_VALUE = 64

/** The mark a long value carries when cut: how long it is whole; nothing for a shorter one. */
export const lengthMark = (r: DnsRecord) =>
  r.content.length >= LONG_VALUE ? `${count(r.content.length)} chars` : ''

/** A run of base64 this long marks a key: it gets no break points, and fills each line instead. */
const KEY_RUN = /[A-Za-z0-9+/]{32}/

/**
 * Where a hostname, SPF or TXT value may wrap besides its spaces: the parts it
 * breaks into, each after a dot, a comma, an @ or a slash that a letter
 * follows. Never inside a number such as `192.0.2.0/24`, after a colon or an
 * equals sign, which would leave `include:` or `aspf=` alone at a line's end,
 * nor anywhere in a key.
 */
export function breakParts(text: string): Array<string> {
  const parts = ['']
  for (const token of text.split(/(\s+)/)) {
    const [first = '', ...rest] = KEY_RUN.test(token)
      ? [token]
      : token.split(/(?<=[.,@/])(?=[^\s\d])/)
    parts[parts.length - 1] += first
    parts.push(...rest)
  }
  return parts
}

/** Proxied, DNS only, or a delegation (no cloud to show). */
export type ProxyState = 'on' | 'off' | 'delegated'
export const proxyState = (records: ReadonlyArray<DnsRecord>): ProxyState =>
  records.every((r) => r.type === 'NS')
    ? 'delegated'
    : records.some((r) => r.proxied)
      ? 'on'
      : 'off'

/** A name in the map, with its records. */
export interface MapName {
  readonly kind: 'name'
  readonly name: string
  readonly label: string
  readonly records: ReadonlyArray<DnsRecord>
}
/** Three or more held names that share the label under the apex (`node-0004.ap-south`), one row. */
export interface MapBranch {
  readonly kind: 'branch'
  readonly label: string
  readonly names: ReadonlyArray<MapName>
  readonly records: ReadonlyArray<DnsRecord>
}
export type MapNode = MapName | MapBranch

/** The records as the card reads them: names (apex first), mail by role, and the rest. */
export interface ZoneMap {
  readonly apex: ReadonlyArray<DnsRecord>
  readonly nodes: ReadonlyArray<MapNode>
  readonly mail: ReadonlyArray<DnsRecord>
  readonly also: ReadonlyArray<DnsRecord>
}

const POINTS = new Set(['A', 'AAAA', 'CNAME'])

/** www first, then proxied, delegated and DNS-only names; underscore names (verification, services) last. */
function nodeRank(node: MapNode): number {
  if (node.label.startsWith('_')) {
    return 4
  }
  if (node.label === 'www') {
    return 0
  }
  return { on: 1, delegated: 2, off: 3 }[proxyState(node.records)]
}

export function zoneMap(records: ReadonlyArray<DnsRecord>, zone: string): ZoneMap {
  const hosts = new Map<string, Array<DnsRecord>>()
  const mail: Array<DnsRecord> = []
  const also: Array<DnsRecord> = []
  for (const r of sortForDisplay(records)) {
    if (mailRoleOf(r, zone)) {
      mail.push(r)
    } else if (POINTS.has(r.type) || (r.type === 'NS' && r.name !== zone)) {
      hosts.set(r.name, [...(hosts.get(r.name) ?? []), r])
    } else {
      also.push(r)
    }
  }
  const singles: Array<MapName> = []
  const shared = new Map<string, Array<MapName>>()
  for (const [name, recs] of hosts) {
    const { apex, label } = relativeName(name, zone)
    if (apex) {
      continue
    }
    const node: MapName = { kind: 'name', name, label, records: recs }
    const dot = label.lastIndexOf('.')
    const under = name.toLowerCase().endsWith(`.${zone.toLowerCase()}`)
    if (under && dot > 0) {
      const top = label.slice(dot + 1)
      shared.set(top, [...(shared.get(top) ?? []), node])
    } else {
      singles.push(node)
    }
  }
  const nodes: Array<MapNode> = [...singles]
  for (const [label, names] of shared) {
    if (names.length >= 3) {
      nodes.push({ kind: 'branch', label, names, records: names.flatMap((n) => n.records) })
    } else {
      nodes.push(...names)
    }
  }
  nodes.sort((a, b) => nodeRank(a) - nodeRank(b) || (a.label < b.label ? -1 : 1))
  return { apex: hosts.get(zone) ?? [], nodes, mail, also }
}

/**
 * The rows a map of `cap` names shows. Every name when there is at most one
 * more than the cap (a "+1 more" row would take the same line); otherwise the
 * kinds of names in turn (www, proxied, delegated, DNS only, then underscore
 * names), so a capped map still shows what the zone is made of.
 */
export function shownNodes(nodes: ReadonlyArray<MapNode>, cap: number) {
  if (nodes.length <= cap + 1) {
    return { shown: [...nodes], hidden: [] }
  }
  const byRank = [0, 1, 2, 3, 4].map((rank) => nodes.filter((n) => nodeRank(n) === rank))
  const pick = new Set<MapNode>()
  for (let round = 0; pick.size < cap && round < nodes.length; round++) {
    for (const list of byRank.slice(0, 4)) {
      if (list[round] && pick.size < cap) {
        pick.add(list[round])
      }
    }
    if (byRank.slice(0, 4).every((list) => !list[round + 1])) {
      for (const node of byRank[4]) {
        if (pick.size < cap) {
          pick.add(node)
        }
      }
    }
  }
  return {
    shown: nodes.filter((n) => pick.has(n)),
    hidden: nodes.filter((n) => !pick.has(n))
  }
}

/** A value longer than this wraps in a names column beside mail and the other records (12.5em, in the CSS). */
const COLUMN_VALUE_CHARS = 32

/**
 * Whether the zone card's names (each shown name's records) may be a column
 * beside mail and the other records: at most one value is longer than
 * {@link COLUMN_VALUE_CHARS}, so one long target (an ELB CNAME) wraps there.
 * With more, the values keep the card's width and the sections stack.
 */
export const namesFitColumn = (rows: ReadonlyArray<ReadonlyArray<DnsRecord>>) =>
  rows.filter((records) => records.map(valueText).join(' · ').length > COLUMN_VALUE_CHARS).length <=
  1

/** A branch in words: how many names, how many proxied, and the first and last (`node-0004 … 0199`). */
export function branchSummary(branch: MapBranch) {
  const short = branch.names
    .map((n) => n.label.slice(0, -(branch.label.length + 1)))
    .sort((a, b) => (a < b ? -1 : 1))
  const first = short[0] ?? ''
  const last = short.at(-1) ?? ''
  let k = 0
  while (k < first.length && first[k] === last[k]) {
    k++
  }
  const cut = Math.max(first.lastIndexOf('-', k - 1), first.lastIndexOf('.', k - 1)) + 1
  return {
    names: branch.names.length,
    proxied: branch.names.filter((n) => n.records.some((r) => r.proxied)).length,
    span: `${first} … ${last.slice(cut)}`
  }
}

/** A role's records, in the result's order for mail mode, else as the zone holds them. */
export interface MailGroup {
  readonly role: MailRole
  readonly records: ReadonlyArray<DnsRecord>
}

export function mailGroups(result: DnsRecordsResult): Array<MailGroup> {
  const byId = new Map(result.records.map((r) => [r.id, r]))
  return MAIL_ROLES.map((role) => ({
    role,
    records: result.mail
      ? result.mail.roles[role].flatMap((id) => byId.get(id) ?? [])
      : sortForDisplay(result.records).filter((r) => mailRoleOf(r, result.zone.name) === role)
  }))
}

/** A mail slot's count: "3 servers", "2 selectors", "1 record", or "none". */
export function slotText({ role, records }: MailGroup): string {
  if (!records.length) {
    return 'none'
  }
  return plural(records.length, role === 'MX' ? 'server' : role === 'DKIM' ? 'selector' : 'record')
}

/** "SPF, DMARC and DKIM". */
export const joinRoles = (roles: ReadonlyArray<string>) =>
  roles.length > 1 ? `${roles.slice(0, -1).join(', ')} and ${roles.at(-1)}` : roles[0]

const isFiltered = (f: DnsRecordsResult['filter']) =>
  !!(f.type || f.name || f.search || f.proxied !== undefined)

/** The whole zone is in this answer: its mail slots and counts are facts about the zone. */
export const isWholeZone = (result: DnsRecordsResult) =>
  result.complete && !result.filter.mail && !isFiltered(result.filter)

/**
 * The card's one line: how many records, and words only where the answer
 * isn't the whole zone (a filter, mail mode, the first records of a large
 * zone). When it was read is the line's tooltip ({@link readTitle}), not text.
 */
export function coverageLine(result: DnsRecordsResult): string {
  const f = result.filter
  if (f.mail) {
    return `${plural(result.totalCount, 'mail record')}${result.mail?.unread.length ? `; ${joinRoles(result.mail.unread)} not read` : ''}`
  }
  if (isFiltered(f)) {
    return filteredCount(result.totalCount, f)
  }
  return result.complete
    ? plural(result.totalCount, 'record')
    : `First ${count(result.records.length)} of ${plural(result.totalCount, 'record')}`
}

/**
 * The card's band, for the user: only what the card can't show itself. A whole
 * zone, held in full, says nothing (the card shows it); a filter says what it
 * read, without the count the rows already show; mail mode, only the roles it
 * couldn't read; a large zone's first records keep "First 100 of 1,284
 * records", since the list is partial. {@link coverageLine} stays for the model.
 */
export function bandCaption(result: DnsRecordsResult): string {
  const f = result.filter
  if (f.mail) {
    return result.mail?.unread.length ? `${joinRoles(result.mail.unread)} not read` : ''
  }
  if (!result.complete) {
    return coverageLine(result)
  }
  return isFiltered(f) ? filterWords(f) : plural(result.totalCount, 'record')
}

/** "CNAME records named shop.example.com matching “mail”, DNS only". */
const filterWords = (f: DnsRecordsResult['filter']) =>
  `${f.type ? `${f.type} ` : ''}records${f.name ? ` named ${toUnicode(f.name)}` : ''}${f.search ? ` matching “${f.search}”` : ''}${f.proxied === undefined ? '' : f.proxied ? ', proxied' : ', DNS only'}`

/** "6 CNAME records named shop.example.com matching “mail”, DNS only". */
const filteredCount = (n: number, f: DnsRecordsResult['filter']) =>
  `${plural(n, `${f.type ? `${f.type} ` : ''}record`)}${f.name ? ` named ${toUnicode(f.name)}` : ''}${f.search ? ` matching “${f.search}”` : ''}${f.proxied === undefined ? '' : f.proxied ? ', proxied' : ', DNS only'}`

/** A line's tooltip: the line, then when the records were read. */
export const readTitle = (line: string, readAt: string) =>
  [line, `${readText(readAt).replace(/^read/, 'Read')} from Cloudflare`].filter(Boolean).join(' · ')

/** "981 A, 320 CNAME, …": what the zone holds beyond the records held, by type, most first. */
export function hiddenByType(
  byType: Readonly<Record<string, number>>,
  held: ReadonlyArray<DnsRecord>
): string {
  const left = { ...byType }
  for (const r of held) {
    left[r.type] = (left[r.type] ?? 0) - 1
  }
  return Object.entries(left)
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .map(([type, n]) => `${count(n)} ${type}`)
    .join(', ')
}

export const typeCounts = (records: ReadonlyArray<DnsRecord>) => {
  const counts: Record<string, number> = {}
  for (const r of records) {
    counts[r.type] = (counts[r.type] ?? 0) + 1
  }
  return counts
}

/* ---------- full screen ---------- */

/** What full screen shows: the answer's own filter to begin with, then what the user types and picks. */
export interface Query {
  readonly search: string
  readonly type: string
  readonly proxied?: boolean
  readonly name: string
  readonly mail: boolean
  readonly order: '' | 'name' | 'type' | 'content' | 'proxied' | 'ttl'
  readonly direction: 'asc' | 'desc'
  readonly page: number
}

/** Records a full-screen page shows. */
export const PAGE_SIZE = 50

/** The narrowest the records table reads well: name 160, type 64, content 200, proxy 112, TTL 64. */
const TABLE_MIN = 600
/** The inspector beside the table: 300 px, a 16 px gap and the 20 px margins. */
const INSPECTOR_ROOM = 356

/**
 * Full screen's layout for the view's width (the host's panel or screen, at
 * 14 px text): the table with the inspector beside it once both fit, the table
 * with the inspector docked under it from the table's own minimum (a host's
 * side panel, ChatGPT's ~820 px), and cards with a sheet below that.
 */
export function workspaceLayout(width: number): 'wide' | 'medium' | 'phone' {
  if (width >= TABLE_MIN + INSPECTOR_ROOM) {
    return 'wide'
  }
  return width >= TABLE_MIN ? 'medium' : 'phone'
}

export const initialQuery = (result: DnsRecordsResult): Query => ({
  search: result.filter.search ?? '',
  type: result.filter.type ?? '',
  proxied: result.filter.proxied,
  name: result.filter.name ?? '',
  mail: !!result.filter.mail,
  order: '',
  direction: 'asc',
  page: 1
})

/**
 * Where a query is answered: `local` from the records held (a complete
 * answer, or mail mode, within its own filter; or a host that can't read),
 * `held` for a default page of a large answer's first records, else `server`,
 * a read through `dns_records_list`.
 */
export function planOf(
  result: DnsRecordsResult,
  q: Query,
  canRead: boolean
): 'local' | 'held' | 'server' {
  const f = result.filter
  const within =
    (!f.type || q.type === f.type) &&
    (!f.name || q.name === f.name) &&
    (f.proxied === undefined || q.proxied === f.proxied) &&
    (!f.mail || q.mail) &&
    !f.search
  if (((result.complete || f.mail) && within) || !canRead) {
    return 'local'
  }
  const isDefault =
    !q.search &&
    !q.type &&
    q.proxied === undefined &&
    !q.name &&
    !q.order &&
    !isFiltered(f) &&
    !f.mail
  return isDefault && q.page * PAGE_SIZE <= result.records.length ? 'held' : 'server'
}

export function matches(r: DnsRecord, q: Query, zone: string): boolean {
  const s = q.search.toLowerCase()
  return (
    (!q.mail || !!mailRoleOf(r, zone)) &&
    (!q.type || r.type === q.type) &&
    (!q.name || r.name.toLowerCase() === q.name.toLowerCase()) &&
    (q.proxied === undefined || r.proxied === q.proxied) &&
    (!s ||
      r.name.toLowerCase().includes(s) ||
      toUnicode(r.name).toLowerCase().includes(s) ||
      r.content.toLowerCase().includes(s))
  )
}

function sortRows(rows: ReadonlyArray<DnsRecord>, q: Query): Array<DnsRecord> {
  const key = q.order
  if (!key) {
    return sortForDisplay(rows)
  }
  const dir = q.direction === 'desc' ? -1 : 1
  return rows
    .map((r, i) => ({ r, i }))
    .sort(({ r: x, i: a }, { r: y, i: b }) => {
      const [u, v] = [x[key], y[key]]
      return (u < v ? -dir : u > v ? dir : 0) || a - b
    })
    .map(({ r }) => r)
}

/**
 * The records held that match, sorted: what a local query pages through. The
 * answer's own search was Cloudflare's, which matches more than {@link matches}
 * does (a comment, say), so its rows are trusted rather than searched again; a
 * host that can't read keeps every record the tool returned.
 */
export const localRows = (result: DnsRecordsResult, q: Query) => {
  const own = !!result.filter.search && q.search === result.filter.search
  return sortRows(
    result.records.filter((r) => matches(r, own ? { ...q, search: '' } : q, result.zone.name)),
    q
  )
}

/**
 * Where full screen opens for a "+N more" line: the record and the page of the
 * answer's own query that holds it, counted in the order that page shows (as
 * full screen sorts a local page; the answer's own order on a large answer's
 * held or read pages, which is Cloudflare's).
 */
export function jumpTarget(
  result: DnsRecordsResult,
  id: string,
  canRead: boolean
): { record: DnsRecord; query: Query } | undefined {
  const start = initialQuery(result)
  const all = planOf(result, start, canRead) === 'local' ? localRows(result, start) : result.records
  const i = all.findIndex((r) => r.id === id)
  const record = all[i]
  return record && { record, query: { ...start, page: Math.floor(i / PAGE_SIZE) + 1 } }
}

/** The `dns_records_list` call for a server-side page (what `guard.ts` serves). */
export function listArguments(result: DnsRecordsResult, q: Query) {
  return {
    path: { zone_id: result.zone.id },
    query: {
      page: q.page,
      per_page: PAGE_SIZE,
      ...(q.type && { type: q.type }),
      ...(q.name && { 'name.exact': q.name }),
      ...(q.search && { search: q.search }),
      ...(q.proxied !== undefined && { proxied: q.proxied }),
      ...(q.order && { order: q.order, direction: q.direction })
    }
  }
}

/** The user narrowed full screen past "every record": a search, a type, a proxy status, a name or mail. */
export const isViewFiltered = (q: Query) =>
  !!(q.search || q.type || q.proxied !== undefined || q.name || q.mail)

/**
 * The `dns_records_export` call for Copy as zone file (what `guard.ts` serves):
 * the view's filters, exporting only the matching records; with none, the
 * whole zone's file, with the SOA and apex NS records Cloudflare adds. The
 * mail filter has no export filter, so a mail view exports the whole zone.
 */
export function exportArguments(result: DnsRecordsResult, q?: Query) {
  const filtered = !!q && !q.mail && isViewFiltered(q)
  return {
    path: { zone_id: result.zone.id },
    query:
      q && filtered
        ? {
            ...(q.type && { type: q.type }),
            ...(q.name && { 'name.exact': q.name }),
            ...(q.search && { search: q.search }),
            ...(q.proxied !== undefined && { proxied: q.proxied }),
            include_generated_records: false
          }
        : {}
  }
}

/** The records in a BIND zone file: its lines that aren't blank, a comment or a directive ($ORIGIN, $TTL). */
export const zoneFileRecords = (text: string) =>
  text.split('\n').filter((line) => /^[^\s;$]/.test(line) || /^\s+[^\s;]/.test(line)).length

/** One line per record: a value's own line breaks become spaces, so a TXT value can't pass for lines of its own. */
export const oneLine = (v: string) => v.replaceAll(/[\r\n]+/g, ' ')

/** One record as a line of text: name, type, value (cut at {@link CONTEXT_VALUE}), priority, proxy status, TTL. */
const recordLine = (r: DnsRecord) =>
  [
    oneLine(r.name),
    r.type,
    oneLine(r.content.length > CONTEXT_VALUE ? `${r.content.slice(0, CONTEXT_VALUE)}…` : r.content),
    ...(hasPriority(r) ? [`priority ${r.priority}`] : []),
    r.proxied ? 'proxied' : 'DNS only',
    `TTL ${ttlText(r.ttl)}`
  ].join('  ')

/** A sort's column, as the table heads it. */
const SORT_NAMES = {
  name: 'name',
  type: 'type',
  content: 'content',
  proxied: 'proxy status',
  ttl: 'TTL'
} as const

/** The most of a value the chat is told per record: a long TXT is cut, the user can pick it for the whole. */
const CONTEXT_VALUE = 160

/** The view's query in words: "every record", or the filter and sort ("CNAME records matching “mail”, DNS only"). */
function shownText(q: Query): string {
  const what = [
    `${q.mail ? 'mail ' : ''}${q.type ? `${q.type} ` : ''}records`,
    ...(q.name ? [`named ${toUnicode(q.name)}`] : []),
    ...(q.search ? [`matching “${q.search}”`] : [])
  ].join(' ')
  const facets = [
    ...(q.proxied === undefined ? [] : [q.proxied ? 'proxied' : 'DNS only']),
    ...(q.order
      ? [`sorted by ${SORT_NAMES[q.order]}, ${q.direction === 'desc' ? 'descending' : 'ascending'}`]
      : [])
  ]
  return isViewFiltered(q)
    ? `${what}${facets.length ? `, ${facets.join(', ')}` : ''}`
    : `every record${facets.length ? `, ${facets.join(', ')}` : ''}`
}

/**
 * What the chat is told about full screen once the user changes it: the
 * search and filters, which page of how many, and the rows on that page (at
 * most a page, {@link PAGE_SIZE}), so "these" in the next question means them.
 */
export function viewContext(
  result: DnsRecordsResult,
  q: Query,
  rows: ReadonlyArray<DnsRecord>,
  total: number
): string {
  const shown = shownText(q)
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const page = Math.min(q.page, pages)
  const where = !total
    ? 'nothing matches'
    : pages > 1
      ? `page ${count(page)} of ${count(pages)}, records ${count((page - 1) * PAGE_SIZE + 1)}–${count((page - 1) * PAGE_SIZE + rows.length)} of ${count(total)}`
      : plural(total, 'record')
  const zone = toUnicode(result.zone.name)
  return [
    `The user is looking at ${zone} in the DNS records view: ${shown}; ${where}.${rows.length ? ' On screen:' : ''}`,
    ...rows.map(recordLine),
    ...(rows.length ? ['"These records" means them.'] : [])
  ].join('\n')
}

/**
 * What the chat is told (pushed, and the view tool's answer) while full
 * screen's page is being read, or after its read failed: no records are on
 * screen, so none are listed.
 */
export function readingContext(
  result: DnsRecordsResult,
  q: Query,
  read: { readonly status: 'loading' } | { readonly status: 'error'; readonly text: string }
): string {
  const where = `The user is looking at ${toUnicode(result.zone.name)} in the DNS records view: ${shownText(q)}.`
  return read.status === 'loading'
    ? `${where} The view is still reading this page from Cloudflare, so no records are on screen yet.`
    : `${where} Reading this page from Cloudflare failed (${oneLine(read.text)}), so no records are on screen; the view offers Try again.`
}

/** What the inline card shows, for the view tool: the answer as the tool returned it. */
export function cardContext(result: DnsRecordsResult): string {
  return `The user is looking at the DNS records card for ${toUnicode(result.zone.name)}. It shows the dns_records result you have: ${coverageLine(result)}. Full screen isn't open, and no record is selected.`
}

/**
 * A CSV cell, quoted when it holds a quote, a comma or a line break. A record's
 * value, comment and tags come from whoever can edit the zone, so a cell a
 * spreadsheet would read as a formula (one starting with =, +, -, @, a tab or a
 * CR) is prefixed with ' first, as CSV-injection guidance recommends.
 */
export const csvCell = (v: string) => {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

/** CSV of records, one per line: name, type, content, priority, proxied, TTL, comment, tags (RFC 4180 quoting). */
export function recordsCsv(rows: ReadonlyArray<DnsRecord>): string {
  return [
    'name,type,content,priority,proxied,ttl,comment,tags',
    ...rows.map((r) =>
      [
        r.name,
        r.type,
        r.content,
        hasPriority(r) ? String(r.priority) : '',
        String(r.proxied),
        String(r.ttl),
        r.comment ?? '',
        r.tags.join(' ')
      ]
        .map(csvCell)
        .join(',')
    )
  ].join('\r\n')
}

/**
 * The full screen's head line: the card's band ({@link bandCaption}), or a
 * large zone's total, which the pager's own total (of what's read) can't say.
 * Once the view reads past the answer's own filter, the pager's total says how
 * many match, so the line says nothing.
 */
export function countLine(result: DnsRecordsResult, plan: 'local' | 'held' | 'server'): string {
  const f = result.filter
  // Complete or not, the answer's count is its own filter's: stale once the user clears it.
  if (plan === 'server' && (f.mail || isFiltered(f))) {
    return ''
  }
  if (result.complete && !f.mail && !isFiltered(f)) {
    // The whole zone: the pager's own total says how many.
    return ''
  }
  return result.complete || f.mail ? bandCaption(result) : plural(result.totalCount, 'record')
}
