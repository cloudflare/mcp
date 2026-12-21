/**
 * The DNS records view. Inline, a zone at a glance: its names as a map (the
 * apex, the names under it and where each points, the proxied ones with the
 * orange cloud), mail as four slots, then whatever else the zone holds; one
 * record, mail mode and an empty lookup each get their own card. Everything
 * inline comes from the tool result. Full screen (`workspace.tsx`) pages,
 * searches and filters the zone through `dns_records_list`.
 */
import { Fragment, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { App } from '@modelcontextprotocol/ext-apps'
import {
  CaretRightIcon,
  ChatTextIcon,
  CopyIcon,
  CornersOutIcon,
  MagnifyingGlassIcon,
  WarningIcon
} from '@phosphor-icons/react'
import { askFullscreenOnce } from '../../mcp-apps/app-shell/fullscreen'
import { mountMcpApp } from '../../mcp-apps/app-shell/mount'
import { ShortState } from '../../mcp-apps/app-shell/short-state'
import { DnsRecordsResultSchema } from '../contract'
import type { DnsRecord, DnsRecordsResult, MailRole } from '../contract'
import { ttlText } from '../records'
import {
  branchSummary,
  cardContext,
  count,
  bandCaption,
  breakParts,
  dateText,
  hasPriority,
  hiddenByType,
  initialQuery,
  isIdn,
  isWholeZone,
  joinRoles,
  lengthMark,
  mailGroups,
  mailRoleOf,
  namesFitColumn,
  plural,
  proxyState,
  readTitle,
  relativeName,
  shownNodes,
  slotText,
  toUnicode,
  txtStrings,
  typeCounts,
  valueText,
  zoneMap
} from './model'
import type { MailGroup, MapBranch, MapName } from './model'
import {
  Breakable,
  Cloud,
  Content,
  copyStatus,
  copyText,
  EmptyArt,
  layoutWidth,
  Proxy,
  selectText,
  useBalancedColumns,
  useCutMarks,
  useLayoutWidth
} from './parts'
import type { Host, WorkspaceState } from './parts'
import { registerViewTool, showing } from './view-tool'
import { Workspace } from './workspace'
import './dns-records.css'
import { useDnsControl } from './controls'

/** The card's one header row: the title and a quieter word on it. */
function Head({ title, sub }: { title: ReactNode; sub?: ReactNode }) {
  return (
    <div className="dns-head">
      <h2 className="dns-title">{title}</h2>
      {sub && <span className="dns-sub">{sub}</span>}
    </div>
  )
}

/** The card's way into full screen: the ⛶, always the band's last control. */
function Expand({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="dns-ex"
      data-trigger="expand"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <CornersOutIcon size={16} aria-hidden="true" />
    </button>
  )
}

/**
 * The card's last line, as in the family's other cards (D1 Studio's band): what
 * the card holds on the left, on one line, then at most one ghost action and
 * the ⛶ last on the right. When both don't fit on one line the actions take
 * the next, so the summary never wraps around them.
 */
function Band({
  caption,
  title,
  status,
  action,
  expand
}: {
  caption: ReactNode
  /** The caption's tooltip, when it says more than the caption (when the records were read). */
  title?: string
  status?: 'ok' | 'bad'
  action?: ReactNode
  expand?: ReactNode
}) {
  // Nothing at all: no band. A band with only the ⛶ stays, as the family's cards keep it as the band's last control.
  if (!caption && !action && !expand) {
    return null
  }
  return (
    // data-bare: only the ⛶, which ChatGPT doesn't show (it draws its own ⤢), so there the band isn't drawn.
    <div className="dns-band" data-bare={!caption && !action ? '' : undefined}>
      <p
        className="dns-cap"
        data-status={status}
        aria-live="polite"
        title={title ?? (typeof caption === 'string' ? caption : undefined)}
      >
        {caption}
      </p>
      {(action || expand) && (
        <span className="dns-acts">
          {action}
          {action && expand && <span className="dns-bsep" aria-hidden="true" />}
          {expand}
        </span>
      )}
    </div>
  )
}

/**
 * A "+N more" line, the same wherever the card holds more than it shows: the
 * count in bold, what it hides in the quiet tone, and, when it opens full
 * screen there, a chevron at the line's end.
 */
function MoreText({ n, hidden, go }: { n: number; hidden: string; go: boolean }) {
  return (
    <>
      <span className="dns-more-t">
        <b>+{count(n)} more</b> <span className="dns-subtle">{hidden}</span>
      </span>
      {go && <CaretRightIcon className="dns-more-go" size={14} aria-hidden="true" />}
    </>
  )
}

const typesOf = (records: ReadonlyArray<DnsRecord>) => [...new Set(records.map((r) => r.type))]

/** A name's TTL when it isn't Auto. */
function ttlOf(records: ReadonlyArray<DnsRecord>): string {
  const ttls = [...new Set(records.map((r) => r.ttl))]
  return ttls.length === 1 && ttls[0] === 1 ? '' : ttls.map(ttlText).join(', ')
}

/**
 * Where a name points. Several values (A and AAAA, two name servers) wrap
 * between values and never hide one; one value takes two lines, one on
 * phones, and says its length when cut short; in a column beside the other
 * sections it wraps after a dot. A TTL other than Auto trails it.
 */
function Points({
  records,
  narrow,
  inColumn
}: {
  records: ReadonlyArray<DnsRecord>
  narrow: boolean
  inColumn: boolean
}) {
  const delegated = records.every((r) => r.type === 'NS')
  const values = records.map(valueText)
  const many = values.length > 1
  const mark = !many && records[0] ? lengthMark(records[0]) : ''
  const ttl = ttlOf(records)
  const ttlEl = ttl && (
    <span className="dns-ttl">
      <span className="sr-only">TTL </span>
      {ttl}
    </span>
  )
  return (
    <span className="dns-val" data-fit={many ? 'wrap' : narrow ? 'line' : 'clamp'}>
      <span className="dns-ct" title={values.join(delegated ? ', ' : ' · ')}>
        {delegated ? (
          <span className="dns-subtle">→ delegated to </span>
        ) : (
          records.every((r) => r.type === 'CNAME') && <span aria-hidden="true">→ </span>
        )}
        {many
          ? values.map((v, i) => (
              <Fragment key={i}>
                <span className="dns-v">
                  {v}
                  {i < values.length - 1 ? (delegated ? ',' : '\u00a0·') : ttlEl && <> {ttlEl}</>}
                </span>{' '}
              </Fragment>
            ))
          : inColumn
            ? breakParts(values[0] ?? '').map((part, i) => (
                <Fragment key={i}>
                  {i > 0 && <wbr />}
                  {part}
                </Fragment>
              ))
            : values[0]}
      </span>
      {mark && <span className="dns-len">{mark}</span>}
      {!many && ttlEl}
    </span>
  )
}

/** The apex in the map: `@`, as a zone file and the dashboard's record form write it; the title above names the zone. */
const Apex = ({ name }: { name: string }) => (
  <>
    <span aria-hidden="true">@</span>
    <span className="sr-only">{toUnicode(name)}, the zone apex</span>
  </>
)

function NameRow({
  node,
  apex,
  last,
  narrow,
  inColumn
}: {
  node: MapName
  apex?: boolean
  last?: boolean
  narrow: boolean
  inColumn: boolean
}) {
  const state = proxyState(node.records)
  return (
    <li className="dns-row" data-apex={apex || undefined} data-last={last || undefined}>
      {!apex && <span className="dns-tree" aria-hidden="true" />}
      {narrow && state !== 'delegated' && (
        <span className="dns-key">
          <Proxy state={state} words={false} />
        </span>
      )}
      <span
        className="dns-name"
        title={toUnicode(node.name)}
        data-wide={state === 'delegated' || undefined}
      >
        {apex ? <Apex name={node.name} /> : node.label}
      </span>
      <span className="dns-types">{typesOf(node.records).join(' · ')}</span>
      <Points records={node.records} narrow={narrow} inColumn={inColumn} />
      {!narrow && state !== 'delegated' && <Proxy state={state} />}
    </li>
  )
}

/** Held names that share a label, grouped for reading within this answer only: the zone may hold others under it. */
function BranchRow({ node, last }: { node: MapBranch; last: boolean }) {
  const { names, proxied, span } = branchSummary(node)
  return (
    <li className="dns-row" data-branch data-last={last || undefined}>
      <span className="dns-tree" aria-hidden="true" />
      <span className="dns-name" data-wide>
        .{node.label}
      </span>
      <span className="dns-types">{typesOf(node.records).join(' · ')}</span>
      <span className="dns-val">
        <span className="dns-ct">
          <b>{plural(names, 'name')}</b> <span className="dns-subtle">{span}</span>
        </span>
      </span>
      {/* All or none proxied reads as a name row's cloud; only a mix needs the count. Names delegated elsewhere have
          no proxy status, as their own rows show none. */}
      {node.names.every((n) => proxyState(n.records) === 'delegated') ? null : proxied === 0 ||
        proxied === names ? (
        <Proxy state={proxied ? 'on' : 'off'} />
      ) : (
        <span className="dns-px">
          <Cloud on />
          {count(proxied)} of {count(names)} proxied
        </span>
      )}
    </li>
  )
}

/** The names map: the apex, then up to `cap` names under it, and the rest named in one last row. */
function Names({
  result,
  map,
  narrow,
  inColumn,
  cap,
  all,
  onMore
}: {
  result: DnsRecordsResult
  map: ReturnType<typeof zoneMap>
  narrow: boolean
  /** A column beside mail and the other records (`.dns-box[data-columns]`). */
  inColumn: boolean
  cap: number
  /** Every name, groups opened into their names: a host refused full screen. */
  all?: boolean
  /** Open full screen at a record: the first one "+N more" hides. */
  onMore?: (id: string) => void
}) {
  const recordControl = useDnsControl()
  const zone = result.zone.name
  const nodes = all ? map.nodes.flatMap((n) => (n.kind === 'branch' ? n.names : [n])) : map.nodes
  const { shown, hidden } = shownNodes(nodes, all ? nodes.length : cap)
  const firstHidden = hidden[0]
  // A group reads as in the map: `.eu-west-1`, with its count.
  const hiddenText = hidden
    .map((n) => (n.kind === 'branch' ? `.${n.label} (${n.names.length})` : n.label))
    .join(', ')
  const firstId = firstHidden?.records[0]?.id
  const more = hidden.length > 0 && (
    <>
      <span className="dns-tree" aria-hidden="true" />
      <MoreText n={hidden.length} hidden={hiddenText} go={!!(onMore && firstId)} />
    </>
  )
  return (
    <div className="dns-sec dns-names">
      <ul
        className="dns-map"
        aria-label={`Names in ${toUnicode(zone)} and where each points`}
        tabIndex={all ? -1 : undefined}
        data-opened={all || undefined}
      >
        {map.apex.length ? (
          <NameRow
            node={{ kind: 'name', name: zone, label: toUnicode(zone), records: map.apex }}
            apex
            last={!shown.length && !hidden.length}
            narrow={narrow}
            inColumn={inColumn}
          />
        ) : (
          <li className="dns-row" data-apex>
            <span className="dns-name" title={toUnicode(zone)}>
              <Apex name={zone} />
            </span>
            <span className="dns-subtle dns-span">no A, AAAA or CNAME at the apex</span>
          </li>
        )}
        {shown.map((node, i) => {
          const last = i === shown.length - 1 && !hidden.length
          return node.kind === 'branch' ? (
            <BranchRow key={node.label} node={node} last={last} />
          ) : (
            <NameRow key={node.name} node={node} last={last} narrow={narrow} inColumn={inColumn} />
          )
        })}
        {more &&
          (onMore && firstHidden && firstId ? (
            <li className="dns-contents">
              <button
                type="button"
                className="dns-row dns-more"
                data-last
                data-trigger="more"
                aria-label={`${hidden.length} more names: ${hiddenText}. Open full screen at ${firstHidden.label}`}
                onClick={() => {
                  recordControl('more')
                  onMore(firstId)
                }}
              >
                {more}
              </button>
            </li>
          ) : (
            <li className="dns-row dns-more" data-last>
              {more}
            </li>
          ))}
      </ul>
    </div>
  )
}

function MailSlots({ groups }: { groups: ReadonlyArray<MailGroup> }) {
  return (
    <div className="dns-sec dns-line dns-mail">
      <span className="dns-label">Mail</span>
      <ul className="dns-slots" aria-label="Mail records by role">
        {groups.map((g) => (
          <li key={g.role} className="dns-slot" data-empty={!g.records.length || undefined}>
            <b>{g.role}</b>
            <span>
              {!g.records.length && <span className="sr-only">no {g.role} record, </span>}
              {slotText(g)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** What else the zone holds: a few records with their values, then the rest by type in one "+N more" line. */
function Also({
  records,
  zone,
  label,
  narrow,
  all,
  onMore
}: {
  records: ReadonlyArray<DnsRecord>
  zone: string
  label: string
  narrow: boolean
  /** Every record: a host refused full screen. */
  all?: boolean
  onMore?: (id: string) => void
}) {
  const recordControl = useDnsControl()
  const cap = all ? records.length : narrow ? 2 : 3
  const shown = records.length <= cap + 1 ? records : records.slice(0, cap)
  const rest = records.slice(shown.length)
  const restText = hiddenByType(typeCounts(rest), [])
  const first = rest[0]
  return (
    <div className="dns-sec dns-line">
      <span className="dns-label">{label}</span>
      <div
        className="dns-also"
        tabIndex={all ? -1 : undefined}
        data-opened={all || undefined}
        aria-label={all ? `${label}: every record` : undefined}
      >
        {shown.map((r) => (
          <Fragment key={r.id}>
            <span className="dns-subtle">{r.type}</span>
            <span className="dns-name" title={toUnicode(r.name)}>
              {relativeName(r.name, zone).apex ? (
                <Apex name={r.name} />
              ) : (
                relativeName(r.name, zone).label
              )}
            </span>
            <Content record={r} />
          </Fragment>
        ))}
        {rest.length > 0 &&
          (onMore && first ? (
            <button
              type="button"
              className="dns-more dns-also-more"
              data-trigger="more-also"
              aria-label={`${count(rest.length)} more records: ${restText}. Open full screen at ${first.type} ${relativeName(first.name, zone).label}`}
              onClick={() => {
                recordControl('more')
                onMore(first.id)
              }}
            >
              <MoreText n={rest.length} hidden={restText} go />
            </button>
          ) : (
            <span className="dns-more dns-also-more">
              <MoreText n={rest.length} hidden={restText} go={false} />
            </span>
          ))}
      </div>
    </div>
  )
}

function ZoneCard({
  result,
  width,
  open,
  opened
}: {
  result: DnsRecordsResult
  width: number
  open?: (trigger: string, change?: Partial<WorkspaceState>) => void
  /** Everything the card holds, opened in place: the host refused full screen. */
  opened?: boolean
}) {
  const zone = result.zone.name
  const narrow = width < 480
  const map = zoneMap(result.records, zone)
  const whole = isWholeZone(result)
  const hasNames = map.apex.length > 0 || map.nodes.length > 0
  const namesCap = narrow ? (result.complete ? 4 : 3) : width < 540 ? 5 : 6
  // Sections as columns (.dns-box[data-columns] in the CSS) on a card 600 px or wider, unless a host refused full
  // screen and everything is opened in place.
  const columns =
    width >= 600 &&
    !opened &&
    namesFitColumn([
      map.apex,
      ...shownNodes(map.nodes, namesCap).shown.flatMap((n) =>
        n.kind === 'name' ? [n.records] : []
      )
    ])
  const box = useRef<HTMLDivElement>(null)
  useBalancedColumns(box)
  // Without the whole zone, mail records are listed as they are: an empty slot would claim more than was read.
  const rest = whole ? map.also : [...map.mail, ...map.also]
  return (
    <section className="dns-card">
      <div className="dns-layer">
        <Head title={toUnicode(zone)} sub={isIdn(zone) ? `stored as ${zone}` : undefined} />
        <div ref={box} className="dns-box" data-columns={columns || undefined}>
          {hasNames && (
            <Names
              result={result}
              map={map}
              narrow={narrow}
              inColumn={columns}
              all={opened}
              cap={namesCap}
              onMore={open ? (id) => open('more', { jump: id }) : undefined}
            />
          )}
          {(whole || rest.length > 0) && (
            <div className="dns-side">
              {whole && <MailSlots groups={mailGroups(result)} />}
              {rest.length > 0 && (
                <Also
                  records={rest}
                  zone={zone}
                  label={hasNames || whole ? 'Also' : 'Records'}
                  narrow={narrow}
                  all={opened}
                  onMore={open ? (id) => open('more-also', { jump: id }) : undefined}
                />
              )}
            </div>
          )}
        </div>
      </div>
      <Band
        caption={bandCaption(result)}
        title={readTitle(bandCaption(result), result.readAt)}
        expand={
          open && (
            <Expand
              label={
                result.complete
                  ? 'Open in full screen'
                  : `Browse all ${count(result.totalCount)} records in full screen`
              }
              onClick={() => open('expand')}
            />
          )
        }
      />
    </section>
  )
}

const WHERE = {
  MX: (zone) => `MX at ${zone}`,
  SPF: (zone) => `TXT at ${zone}`,
  DMARC: () => 'TXT at _dmarc',
  DKIM: () => 'TXT under _domainkey'
} satisfies Record<MailRole, (zone: string) => string>
const ABSENT = {
  MX: 'No MX record',
  SPF: 'No SPF record (v=spf1)',
  DMARC: 'No DMARC record',
  DKIM: 'No DKIM record under _domainkey'
} satisfies Record<MailRole, string>

/** Its TTL, when not Auto, on the record's own line. */
const RecordTtl = ({ record }: { record: DnsRecord }) =>
  record.ttl === 1 ? null : <span className="dns-ttl">TTL {ttlText(record.ttl)}</span>

/** The most records a mail tile lists, every role alike (five MX, five DKIM selectors); the rest is "+N more". */
const MAIL_TILE_RECORDS = 5

function MailTile({ group, zone }: { group: MailGroup; zone: string }) {
  const records = group.records.slice(0, MAIL_TILE_RECORDS)
  const extra = group.records.length - records.length
  const selector = (name: string) => relativeName(name, zone).label.replace(/\._domainkey$/, '')
  // One TTL for every record in the tile is said once, in its head, not on every line.
  const ttls = new Set(records.map((r) => r.ttl))
  const sharedTtl = records.length > 1 && ttls.size === 1 ? records[0] : undefined
  const head = [
    // MX lines carry their priority, and DKIM lists its selectors: the head says only where the records live.
    group.role === 'MX'
      ? ''
      : group.role === 'DKIM'
        ? 'under _domainkey'
        : WHERE[group.role](toUnicode(zone)),
    sharedTtl && sharedTtl.ttl !== 1 ? `TTL ${ttlText(sharedTtl.ttl)}` : ''
  ]
    .filter(Boolean)
    .join(' · ')
  const ttl = (r: DnsRecord) => (sharedTtl ? null : <RecordTtl record={r} />)
  return (
    <li className="dns-tile">
      <div className="dns-tile-h">
        <b>{group.role}</b>
        <span>{head}</span>
      </div>
      {records.map((r) => {
        const mark = lengthMark(r)
        return group.role === 'MX' ? (
          <div key={r.id} className="dns-mx">
            <span className="dns-prio">{r.priority}</span>
            <span className="dns-wrap">
              <Breakable text={valueText(r)} />
            </span>
            {ttl(r)}
          </div>
        ) : group.role === 'DKIM' || r.content.length > 180 ? (
          <div key={r.id} className="dns-dk">
            <div className="dns-dk-1">
              {group.role === 'DKIM' && <span className="dns-name">{selector(r.name)}</span>}
              {r.type === 'CNAME' && <span className="dns-subtle">CNAME</span>}
              {mark && (
                <span className="dns-len" data-on>
                  {mark}
                </span>
              )}
              {ttl(r)}
            </div>
            {/* A key is cut to one line (its length said above); a shorter value, such as a CNAME's target, is shown whole. */}
            <div className={`dns-mono ${mark ? 'dns-cut' : 'dns-wrap'}`}>
              {r.type === 'CNAME' ? '→ ' : ''}
              {mark ? valueText(r) : <Breakable text={valueText(r)} />}
            </div>
          </div>
        ) : (
          <div key={r.id} className="dns-mono dns-wrap">
            {r.type === 'CNAME' ? 'CNAME → ' : ''}
            <Breakable text={valueText(r)} /> {ttl(r)}
          </div>
        )
      })}
      {extra > 0 && <span className="dns-subtle dns-small">+{count(extra)} more</span>}
    </li>
  )
}

/** Clicks on "Help me add" this soon after one are ignored: ChatGPT sends each one as a message. */
const ASK_AGAIN_MS = 2000

function MailCard({
  result,
  width,
  host,
  open,
  ask
}: {
  result: DnsRecordsResult
  width: number
  host: Host
  open?: (trigger: string) => void
  ask: (text: string) => void
}) {
  const zone = result.zone.name
  const zoneU = toUnicode(zone)
  const missing = result.mail?.missing ?? []
  const unread = result.mail?.unread ?? []
  const text = `Help me add ${joinRoles(missing)} records for ${zoneU}`
  const askedAt = useRef(0)
  return (
    <section className="dns-card">
      <div className="dns-layer">
        <Head
          title={
            <>
              {zoneU} <span className="dns-subtle dns-normal">mail</span>
            </>
          }
        />
        <div className="dns-pad">
          {result.stopped && (
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An explicit live region is announced in every screen reader; <output>'s implicit one isn't.
            <p className="dns-note" role="status">
              <WarningIcon size={16} aria-hidden="true" />
              <span>
                <b>Stopped early.</b> {result.stopped.text}
              </span>
            </p>
          )}
          <ul className="dns-tiles" aria-label={`Mail records in ${zoneU}`}>
            {mailGroups(result).map((g) => {
              if (!g.records.length) {
                const why = unread.includes(g.role)
                  ? 'Not read'
                  : missing.includes(g.role)
                    ? ABSENT[g.role]
                    : ''
                return (
                  why && (
                    <li key={g.role} className="dns-tile" data-empty>
                      <div className="dns-tile-h">
                        <b>{g.role}</b>
                        <span>{WHERE[g.role](zoneU)}</span>
                      </div>
                      <p className="dns-subtle">{why}</p>
                    </li>
                  )
                )
              }
              return <MailTile key={g.role} group={g} zone={zone} />
            })}
          </ul>
        </div>
      </div>
      <Band
        caption={bandCaption(result)}
        title={readTitle(bandCaption(result), result.readAt)}
        action={
          missing.length > 0 &&
          host.send && (
            // The host decides what a view's message becomes: Claude puts it in the composer for the user to send,
            // ChatGPT sends it. Neither answer says which, so the card claims nothing afterwards.
            <button
              type="button"
              className="dns-btn"
              title={`Puts “${text}” in the chat`}
              onClick={() => {
                if (Date.now() - askedAt.current >= ASK_AGAIN_MS) {
                  askedAt.current = Date.now()
                  ask(text)
                }
              }}
            >
              <ChatTextIcon size={16} aria-hidden="true" />
              Help me add {joinRoles(missing)}
            </button>
          )
        }
        expand={open && <Expand label="Open in full screen" onClick={() => open('expand')} />}
      />
    </section>
  )
}

function SingleCard({
  record,
  result,
  width,
  open
}: {
  record: DnsRecord
  result: DnsRecordsResult
  width: number
  open?: (trigger: string) => void
}) {
  const recordControl = useDnsControl()
  const [status, setStatus] = useState<{ ok: boolean; text: string }>()
  const valueRef = useRef<HTMLPreElement>(null)
  const zone = result.zone.name
  const role = mailRoleOf(record, zone)
  const { label } = relativeName(record.name, zone)
  const box = record.type === 'TXT' || record.content.length > 60
  const strings = record.type === 'TXT' ? txtStrings(record.content) : []
  const state = proxyState([record])
  const copy = async () => {
    const ok = await copyText(record.content)
    if (!ok) {
      selectText(valueRef.current)
    }
    setStatus({ ok, text: copyStatus(ok, 'value', record.content.length) })
  }
  const facts: Array<[string, ReactNode]> = [
    ['TTL', ttlText(record.ttl)],
    ...(hasPriority(record) ? [['Priority', record.priority] as [string, ReactNode]] : []),
    ...(isIdn(record.name)
      ? [['Stored as', <code key="a">{record.name}</code>] as [string, ReactNode]]
      : []),
    ...(record.comment ? [['Comment', record.comment] as [string, ReactNode]] : []),
    ...(record.tags.length
      ? [
          [
            'Tags',
            record.tags.map((t) => (
              <span key={t} className="dns-tag">
                {t}
              </span>
            ))
          ] as [string, ReactNode]
        ]
      : []),
    ['Modified', dateText(record.modifiedOn)]
  ]
  return (
    <section className="dns-card">
      <div className="dns-layer">
        <Head
          title={
            <span className="dns-break">
              <Breakable text={toUnicode(record.name)} />
            </span>
          }
          sub={`${record.type} record${role ? ` · ${role}${role === 'DKIM' ? ' key' : ''}` : ''}`}
        />
        <div className="dns-box">
          {box ? (
            <div className="dns-sheet-top">
              {/* How a long TXT value is split, which matters when it's moved elsewhere; its length is no use. */}
              {strings.length > 1 && (
                <span className="dns-sub">{`${strings.length} strings (${strings.join(' + ')})`}</span>
              )}
              <pre ref={valueRef} className="dns-value">
                <Breakable text={record.content} />
              </pre>
            </div>
          ) : (
            <div className="dns-route" data-narrow={width < 480 || undefined}>
              <span className="dns-node">
                <span className="dns-subtle dns-small">name</span>
                <b>{label}</b>
              </span>
              <span className="dns-link">
                {state === 'delegated' ? 'DNS only' : <Proxy state={state} />}
                <span className="dns-arrow" aria-hidden="true" />
              </span>
              <span className="dns-node" data-to>
                <span className="dns-subtle dns-small">
                  {record.type === 'CNAME'
                    ? 'points to'
                    : record.type === 'A' || record.type === 'AAAA'
                      ? 'address'
                      : 'value'}
                </span>
                <pre ref={valueRef} className="dns-break">
                  <b>
                    <Breakable text={valueText(record)} />
                  </b>
                </pre>
              </span>
            </div>
          )}
          <dl className="dns-facts">
            {facts.map(([k, v]) => (
              <Fragment key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
      </div>
      <Band
        // The record says everything: the band holds only its action, and when it was read is the tooltip.
        caption={status?.text ?? ''}
        title={status ? undefined : readTitle('', result.readAt)}
        status={status ? (status.ok ? 'ok' : 'bad') : undefined}
        action={
          <button
            type="button"
            className="dns-btn"
            onClick={() => {
              recordControl('copy_value')
              void copy()
            }}
          >
            <CopyIcon size={16} aria-hidden="true" />
            Copy value
          </button>
        }
        expand={open && <Expand label="Open in full screen" onClick={() => open('expand')} />}
      />
    </section>
  )
}

/** A complete read that found nothing: where the name would be, empty, and the one search that helps. */
function EmptyCard({
  result,
  width,
  open,
  search
}: {
  result: DnsRecordsResult
  width: number
  open?: (trigger: string, change?: Partial<WorkspaceState>) => void
  /** Search the zone for a name: in full screen, or by asking the chat when full screen isn't there. */
  search?: (term: string) => void
}) {
  const recordControl = useDnsControl()
  const f = result.filter
  const zoneU = toUnicode(result.zone.name)
  const name = f.name ? relativeName(f.name, result.zone.name) : undefined
  const term = name ? (name.apex ? name.label : name.label.split('.')[0]) : ''
  const map = name && !name.apex
  // The title names the name looked up: the line says only what was read. A whole zone's sentence already says
  // it holds none, so its line says nothing ("0 records" under "No DNS records in this zone." is filler).
  const line = map
    ? '' // The name's row already says "no records".
    : f.name
      ? `No ${f.type ? `${f.type} ` : ''}records`
      : Object.keys(f).length
        ? `No ${bandCaption(result)}`
        : ''
  const head = <Head title={f.name ? toUnicode(f.name) : zoneU} />
  // Only an empty zone needs a sentence (the title is the zone, so it isn't named again): a name's or filter's title
  // and line already say what was looked up, and the Search button is the way on.
  const para = !f.name && !Object.keys(f).length && (
    <p className="dns-para">No DNS records in this zone.</p>
  )
  return (
    <section className="dns-card">
      <div className="dns-layer">
        {map ? (
          <>
            {head}
            <div className="dns-box">
              <ul className="dns-map">
                <li className="dns-row" data-apex>
                  <span className="dns-name" title={zoneU}>
                    <Apex name={result.zone.name} />
                  </span>
                </li>
                <li className="dns-row" data-last>
                  <span className="dns-tree" aria-hidden="true" />
                  <span className="dns-name">{name.label}</span>
                  <span className="dns-gap">{f.type ? `no ${f.type} records` : 'no records'}</span>
                </li>
              </ul>
            </div>
          </>
        ) : (
          // Without the map, the card is a title and a sentence: the short states' cloud fills the room beside them.
          <div className="dns-empty-body">
            {head}
            {para && <div className="dns-box">{para}</div>}
            <EmptyArt />
          </div>
        )}
      </div>
      <Band
        caption={line}
        title={readTitle(line, result.readAt)}
        action={
          term &&
          search && (
            <button
              type="button"
              className="dns-btn"
              data-trigger="search"
              onClick={() => {
                recordControl('search_zone')
                search(term)
              }}
            >
              <MagnifyingGlassIcon size={16} aria-hidden="true" />
              Search {zoneU} for “{term}”
            </button>
          )
        }
        expand={
          open && <Expand label="Open the zone in full screen" onClick={() => open('expand')} />
        }
      />
    </section>
  )
}

/** The card that is coming: title, the map's rows, the mail slots. */
function Pending({ zone }: { zone?: string }) {
  const narrow = layoutWidth() < 480
  const widths = [30, 18, 22, 16, 26, 20, 24].slice(0, narrow ? 5 : 7)
  return (
    <section className="dns-card" aria-busy="true">
      <div className="dns-layer">
        <Head title={zone ? toUnicode(zone) : 'DNS records'} />
        <div className="dns-box dns-shimmer" aria-hidden="true">
          <div className="dns-sec">
            <div className="dns-sec-h">
              <span className="dns-sk" style={{ width: 160 }} />
            </div>
            <div className="dns-map">
              {widths.map((w, i) => (
                <div
                  key={i}
                  className="dns-row"
                  data-apex={i === 0 || undefined}
                  data-last={i === widths.length - 1 || undefined}
                >
                  {i > 0 && <span className="dns-tree" />}
                  <span className="dns-name">
                    <span className="dns-sk" style={{ width: w * 3 }} />
                  </span>
                  <span className="dns-types">
                    <span className="dns-sk" style={{ width: 36 }} />
                  </span>
                  <span className="dns-val">
                    <span className="dns-sk" style={{ width: `${w + 24}%` }} />
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="dns-sec dns-line">
            <span className="dns-label">
              <span className="dns-sk" style={{ width: 30 }} />
            </span>
            <div className="dns-slots">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="dns-slot">
                  <span className="dns-sk" style={{ width: 40 }} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      <Band caption="Reading DNS records from Cloudflare…" />
    </section>
  )
}

function DnsRecords({ result, app }: { result: DnsRecordsResult; app: App }) {
  const width = useLayoutWidth()
  const ref = useRef<HTMLDivElement>(null)
  const [ws, setWs] = useState<WorkspaceState>(() => ({ query: initialQuery(result) }))
  // A host can list full screen and still refuse it: then the card stops offering it and opens everything it holds
  // in place, whichever way in was tapped, and a search tapped meanwhile goes to the chat.
  const [refused, setRefused] = useState(false)
  const [opened, setOpened] = useState(false)
  const pendingSearch = useRef<string>(undefined)
  const tapped = useRef('')
  const caps = app.getHostCapabilities()
  const host: Host = {
    app,
    fullscreen: !refused && !!app.getHostContext()?.availableDisplayModes?.includes('fullscreen'),
    read: !!caps?.serverTools,
    send: !!caps?.message,
    share: !!caps?.updateModelContext
  }
  const fullscreen = document.documentElement.dataset.display === 'fullscreen'
  useCutMarks(ref)
  // Inline, the view tool answers with the card; full screen tells it what's there itself.
  useEffect(() => {
    if (!fullscreen) {
      showing(cardContext(result))
    }
  }, [fullscreen, result])
  // A host that grants full screen after all (later than the wait) offers it again from then on: adjusted while
  // rendering, when the display changes (React's pattern for state that follows a prop).
  const [shownFullscreen, setShownFullscreen] = useState(fullscreen)
  if (fullscreen !== shownFullscreen) {
    setShownFullscreen(fullscreen)
    if (fullscreen) {
      setRefused(false)
      setOpened(false)
    }
  }
  // Opened in place, focus goes to the list the tapped control opened (the names, unless it was the Also list's
  // "+N more"; on an empty card, its Search) when that control has gone with the refusal.
  useEffect(() => {
    if (opened && (!document.activeElement || document.activeElement === document.body)) {
      const card = ref.current
      const to =
        (tapped.current === 'more-also' &&
          card?.querySelector<HTMLElement>('.dns-also[data-opened]')) ||
        card?.querySelector<HTMLElement>('[data-opened], [data-trigger="search"]')
      to?.focus({ preventScroll: true })
    }
  }, [opened])
  // Back inline, focus returns to the control that opened full screen.
  useEffect(() => {
    if (!fullscreen && ws.trigger) {
      ref.current
        ?.querySelector<HTMLElement>(`[data-trigger="${ws.trigger}"]`)
        ?.focus({ preventScroll: true })
    }
  }, [fullscreen, ws.trigger])
  // The view lost focus to the host: no hover tint until the pointer moves in it again (data-away, see the CSS).
  useEffect(() => {
    const el = ref.current
    if (!el) {
      return undefined
    }
    const away = () => el.toggleAttribute('data-away', true)
    const back = () => el.removeAttribute('data-away')
    window.addEventListener('blur', away)
    el.addEventListener('pointermove', back)
    return () => {
      window.removeEventListener('blur', away)
      el.removeEventListener('pointermove', back)
    }
  }, [fullscreen])
  if (fullscreen) {
    return <Workspace result={result} host={host} state={ws} setState={setWs} width={width} />
  }
  const ask = (text: string) => {
    void app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => undefined)
  }
  const askSearch = (term: string) =>
    ask(`Search the DNS records of ${toUnicode(result.zone.name)} for “${term}”.`)
  const open = host.fullscreen
    ? (trigger: string, change: Partial<WorkspaceState> = {}) => {
        setWs((s) => ({ ...s, jump: undefined, ...change, trigger }))
        tapped.current = trigger
        if (trigger === 'search') {
          pendingSearch.current = change.query?.search
        }
        // A repeat tap while the host decides is ignored; the refusal opens everything, so nothing it asked is lost.
        askFullscreenOnce(app, (answer) => {
          const term = pendingSearch.current
          pendingSearch.current = undefined
          // Granted after the wait: the view is already full screen, with the search in it. Nothing to fall back to.
          if (document.documentElement.dataset.display === 'fullscreen') {
            return
          }
          setRefused(true)
          setOpened(true)
          // A chat turn can't be taken back, so only a host that said no gets one. One that hasn't answered may still
          // open full screen with the search in it; its Search button now asks the chat, for the user to tap.
          if (term && host.send && answer === 'refused') {
            askSearch(term)
          }
        })
      }
    : undefined
  const search =
    open || host.send
      ? (term: string) =>
          open
            ? open('search', { query: { ...initialQuery(result), name: '', search: term } })
            : askSearch(term)
      : undefined
  const f = result.filter
  let card: ReactNode
  if (!result.records.length && !f.mail) {
    card = <EmptyCard result={result} width={width} open={open} search={search} />
  } else if (f.mail) {
    card = <MailCard result={result} width={width} host={host} open={open} ask={ask} />
  } else if (result.complete && result.totalCount === 1 && f.name && result.records[0]) {
    card = <SingleCard record={result.records[0]} result={result} width={width} open={open} />
  } else {
    card = <ZoneCard result={result} width={width} open={open} opened={opened} />
  }
  return (
    <div ref={ref} className="dns" data-narrow={width < 480 || undefined}>
      {card}
    </div>
  )
}

/** A tool error's explanation: the paragraph that says why (a refusal's hint), never Cloudflare's JSON body. */
function errorParts(text: string) {
  const paragraphs = text.split(/\n\n+/).map((p) => p.trim())
  const status = Number(/returned HTTP (\d{3})/.exec(paragraphs[0] ?? '')?.[1]) || undefined
  const why = paragraphs.slice(1).filter((p) => !p.startsWith('{') && !p.startsWith('['))
  return { status, why: (why.at(-1) ?? paragraphs[0] ?? '').replaceAll('`', '').slice(0, 320) }
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The tool's arguments as the host sent them.
const zoneOf = (input: Record<string, unknown> | undefined) =>
  typeof input?.zone === 'string' ? input.zone : undefined

mountMcpApp({
  name: 'DNS records',
  output: DnsRecordsResultSchema,
  displayModes: ['inline', 'fullscreen'],
  viewTools: registerViewTool,
  copy: { pending: 'Reading DNS records…', cancelled: 'DNS read cancelled' },
  subject: (_tool, input) => zoneOf(input),
  renderPending: (_tool, input) => (
    <div className="dns">
      <Pending zone={zoneOf(input)} />
    </div>
  ),
  renderError: (text, retry, _tool, input) => {
    const { status, why } = errorParts(text)
    const refused = status === 401 || status === 403
    return (
      <ShortState
        state="error"
        tone="danger"
        live="alert"
        title={
          refused
            ? 'Cloudflare didn’t allow reading these DNS records'
            : 'Couldn’t read the DNS records'
        }
        subject={zoneOf(input)}
        body={why}
        action={!refused && retry ? { label: 'Try again', onClick: retry } : undefined}
      />
    )
  },
  render: (result, { app }) => (
    <DnsRecords key={`${result.zone.id} ${result.readAt}`} result={result} app={app} />
  )
})
