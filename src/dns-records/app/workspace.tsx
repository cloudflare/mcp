/**
 * Full screen: the zone's records to search, filter, sort and page, with the
 * picked record whole in a docked inspector (a bottom sheet on phones). A
 * complete answer is filtered here; anything else is read a page at a time
 * through `dns_records_list`. Once the user changes the view, the chat is told
 * what's on screen, and the picked record; Copy puts the records on the
 * clipboard as CSV or Cloudflare's zone file (`dns_records_export`). The
 * view tool ({@link showing}) answers with what's on screen whenever asked.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, KeyboardEvent, SetStateAction } from 'react'
import type { App } from '@modelcontextprotocol/ext-apps'
import {
  Button,
  ButtonGroup,
  InputGroup,
  inputVariants,
  LayerCard,
  Pagination,
  Tabs
} from '@cloudflare/kumo'
import {
  CaretDownIcon,
  CaretUpDownIcon,
  CaretUpIcon,
  CheckIcon,
  CopyIcon,
  MagnifyingGlassIcon,
  WarningIcon,
  XIcon
} from '@phosphor-icons/react'
import { DNS_RECORDS_EXPORT_TOOL, DNS_RECORDS_LIST_TOOL } from '../contract'
import type { DnsRecord, DnsRecordsResult } from '../contract'
import { dnsListPage, ttlText } from '../records'
import {
  count,
  countLine,
  dateText,
  exportArguments,
  hasPriority,
  isIdn,
  isViewFiltered,
  isWholeZone,
  jumpTarget,
  oneLine,
  readingContext,
  lengthLine,
  listArguments,
  localRows,
  mailGroups,
  ownIdn,
  PAGE_SIZE,
  planOf,
  plural,
  readTitle,
  recordsCsv,
  relativeName,
  toUnicode,
  typeCounts,
  viewContext,
  workspaceLayout,
  zoneFileRecords
} from './model'
import type { Query } from './model'
import {
  Breakable,
  Cloud,
  Content,
  copyLater,
  copyStatus,
  copyText,
  EmptyArt,
  Proxy,
  selectText,
  useCutMarks
} from './parts'
import type { Host, WorkspaceState } from './parts'
import { showing } from './view-tool'
import { useDnsControl } from './controls'

/** The most record types shown as chips, by layout; more get the type select, and so do chips that don't fit on one
    line (two on a phone) of the toolbar. */
const CHIP_TYPES = { wide: 24, medium: 12, phone: 6 } as const
/** The lines of chips a layout allows before the type select takes their place. */
const CHIP_LINES = { wide: 1, medium: 1, phone: 2 } as const
/** The head's side padding (both sides, the CSS's `.dns-ws-top`), so the toolbar's width is the view's minus this. */
const HEAD_PADDING = { wide: 40, medium: 40, phone: 24 } as const
/** The gap between chips (the CSS's `.dns-chips`). */
const CHIP_GAP = 8
/** The type select's value for the mail filter with no type: every mail record. */
const MAIL_TYPES = 'mail'

/** How long a page read waits for the host. */
const READ_TIMEOUT_MS = 30_000

type Rows =
  | { status: 'ok'; rows: Array<DnsRecord>; total: number }
  | { status: 'loading' }
  | { status: 'error'; text: string }

const textOf = (r: { content?: Array<{ type: string; text?: string }> }) =>
  (r.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n')

async function readPage(app: App, result: DnsRecordsResult, q: Query): Promise<Rows> {
  try {
    const r = await app.callServerTool(
      { name: DNS_RECORDS_LIST_TOOL, arguments: listArguments(result, q) },
      { timeout: READ_TIMEOUT_MS }
    )
    if (r.isError) {
      return { status: 'error', text: textOf(r).split('\n')[0] || 'Cloudflare refused the read.' }
    }
    const { records, totalCount } = dnsListPage(r.structuredContent ?? JSON.parse(textOf(r)))
    return { status: 'ok', rows: records, total: totalCount }
  } catch {
    return { status: 'error', text: 'Couldn’t read this page of records from Cloudflare.' }
  }
}

/** The page the query shows: from the answer at once, or read (a search waits until typing pauses). */
function useRows(host: Host, result: DnsRecordsResult, q: Query, attempt: number): Rows {
  const plan = planOf(result, q, host.read)
  const key = `${JSON.stringify(listArguments(result, q))} ${attempt}`
  const [answer, setAnswer] = useState<{ key: string; rows: Rows }>()
  useEffect(() => {
    if (plan !== 'server') {
      return undefined
    }
    let live = true
    const timer = setTimeout(
      () =>
        void readPage(host.app, result, q).then((rows) => {
          if (live) {
            setAnswer({ key, rows })
          }
        }),
      q.search ? 260 : 0
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `key` names the read: the query and the attempt.
  }, [key, plan])
  return useMemo(() => {
    if (plan === 'held') {
      const start = (q.page - 1) * PAGE_SIZE
      return {
        status: 'ok',
        rows: result.records.slice(start, start + PAGE_SIZE),
        total: result.totalCount
      }
    }
    if (plan === 'local') {
      const all = localRows(result, q)
      const start = (Math.min(q.page, Math.ceil(all.length / PAGE_SIZE) || 1) - 1) * PAGE_SIZE
      return { status: 'ok', rows: all.slice(start, start + PAGE_SIZE), total: all.length }
    }
    return answer?.key === key ? answer.rows : { status: 'loading' }
  }, [plan, result, q, answer, key])
}

/**
 * A record's name: its label, then the zone in a quieter tone, as one run of
 * text in one box, so a long name is cut once, at its end; the IDN mark only
 * for its own labels, outside the cut. `wrap` (the inspector's name, whole)
 * breaks it after its dots; Chrome breaks at <wbr> even in a nowrap cell, so
 * the table's names have none.
 */
function Name({ name, zone, wrap }: { name: string; zone: string; wrap?: boolean }) {
  const { apex, label } = relativeName(name, zone)
  const zoneU = toUnicode(zone)
  return (
    <span className="dns-nm" title={toUnicode(name)}>
      <span className="dns-nm-t">
        {wrap ? <Breakable text={label} /> : label}
        {!apex && (
          <span className="dns-subtle">
            {wrap ? (
              <>
                <wbr />.<Breakable text={zoneU} />
              </>
            ) : (
              `.${zoneU}`
            )}
          </span>
        )}
      </span>
      {ownIdn(name, zone) && <span className="dns-idn">IDN</span>}
    </span>
  )
}

/** As the dashboard shows it: a type Cloudflare can't proxy has the words and no cloud. */
const proxyOf = (r: DnsRecord) =>
  r.proxiable || r.proxied ? (
    <Proxy state={r.proxied ? 'on' : 'off'} />
  ) : (
    <span className="dns-unproxiable">DNS only</span>
  )

/** A record whole: copy, the value, and every fact Cloudflare gives. */
function Detail({ record, zone }: { record: DnsRecord; zone: string }) {
  const recordControl = useDnsControl()
  const [status, setStatus] = useState<{ ok: boolean; text: string }>()
  const valueRef = useRef<HTMLPreElement>(null)
  const copy = async (what: 'value' | 'name') => {
    const text = what === 'value' ? record.content : record.name
    const ok = await copyText(text)
    if (!ok && what === 'value') {
      selectText(valueRef.current)
    }
    setStatus({ ok, text: copyStatus(ok, what, text.length) })
  }
  const facts: Array<[string, string, boolean?]> = [
    // The seconds too, unless ttlText already says them (Auto, or a TTL that isn't whole minutes: "90 s").
    [
      'TTL',
      `${ttlText(record.ttl)}${record.ttl === 1 || ttlText(record.ttl).endsWith(' s') ? '' : ` (${count(record.ttl)} s)`}`
    ],
    ...(hasPriority(record) ? [['Priority', String(record.priority)] as [string, string]] : []),
    ['Modified', dateText(record.modifiedOn)],
    ['Tags', record.tags.join(', ') || '—'],
    ['Comment', record.comment ?? '—', !!record.comment],
    ...(record.data
      ? [
          [
            'Data',
            Object.entries(record.data)
              .map(([k, v]) => `${k} ${v}`)
              .join(' · '),
            true
          ] as [string, string, boolean]
        ]
      : []),
    ...(isIdn(record.name) ? [['Stored as', record.name, true] as [string, string, boolean]] : []),
    ['Record ID', record.id, true]
  ]
  return (
    <div className="dns-detail">
      {/* One row: the type, the whole name (wrapped after its dots when long), the proxy status; the close × sits at
          its end. */}
      <div className="dns-detail-l1 dns-detail-head">
        <span className="dns-badge">{record.type}</span>
        <span className="dns-detail-name">
          <Name name={record.name} zone={zone} wrap />
        </span>
        {proxyOf(record)}
      </div>
      <div className="dns-btns">
        <Button
          variant="secondary"
          className="dns-k"
          icon={CopyIcon}
          data-copy
          onClick={() => {
            recordControl('copy_value')
            void copy('value')
          }}
        >
          Copy value
        </Button>
        <Button
          variant="secondary"
          className="dns-k"
          icon={CopyIcon}
          onClick={() => {
            recordControl('copy_name')
            void copy('name')
          }}
        >
          Copy name
        </Button>
      </div>
      {status && (
        <p className="dns-sub" data-status={status.ok ? 'ok' : 'bad'} aria-live="polite">
          {status.text}
        </p>
      )}
      <span className="dns-sub">Value · {lengthLine(record)}</span>
      <pre ref={valueRef} className="dns-value">
        <Breakable text={record.content} />
      </pre>
      <dl className="dns-facts dns-facts-2">
        {facts.map(([k, v, wide]) => (
          <div key={k} data-wide={wide || undefined}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** The type chips are one tab stop, the chosen type: the arrow keys move along them, and Enter or Space picks one. */
function moveAlongChips(e: KeyboardEvent<HTMLButtonElement>) {
  const chips = Array.from(
    e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('.dns-chip') ?? []
  )
  const i = chips.indexOf(e.currentTarget)
  const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: chips.length - 1 }[e.key]
  if (to !== undefined) {
    e.preventDefault()
    chips[Math.max(0, Math.min(to, chips.length - 1))]?.focus()
  }
}

/** What the chat is told about the picked record. */
// The record's own text on one line, as viewContext's, so a TXT value can't pass for lines of its own.
const contextText = (r: DnsRecord, zone: string) =>
  `In the DNS records view of ${zone}, the user selected this record: ${oneLine(r.name)} ${r.type} ${oneLine(r.content)}${r.priority === undefined ? '' : ` (priority ${r.priority})`}, ${r.proxied ? 'proxied' : 'DNS only'}, TTL ${ttlText(r.ttl)}, record ID ${r.id}. "This record" means it.`

/** What the footer says after a copy, in place of the range for a few seconds. */
type CopyNote = { ok: boolean; text: string; busy?: boolean }

/** How long a copy's note stays in the footer. */
const COPY_NOTE_MS = 5000

/** Cloudflare's zone file for an export call, or why there's none. */
async function readZoneFile(app: App, args: ReturnType<typeof exportArguments>) {
  const r = await app
    .callServerTool(
      { name: DNS_RECORDS_EXPORT_TOOL, arguments: args },
      { timeout: READ_TIMEOUT_MS }
    )
    .catch(() => {
      // The host's own failure (a timeout, a tool it doesn't have): no Cloudflare answer to quote.
      throw new Error('This chat app didn\u2019t pass Cloudflare\u2019s answer on.')
    })
  if (r.isError) {
    throw new Error(textOf(r).split('\n')[0] || 'Cloudflare refused the export.')
  }
  // ChatGPT hands a view the call's structuredContent, not its text: the server sends the file as `{ text }` too.
  const structured: unknown = r.structuredContent
  const text =
    structured &&
    typeof structured === 'object' &&
    'text' in structured &&
    typeof structured.text === 'string'
      ? structured.text
      : textOf(r)
  if (!text.trim()) {
    throw new Error('Cloudflare’s export was empty.')
  }
  return text
}

/**
 * Copy, in the footer: one Kumo button group, no popup (a menu would bring
 * floating-ui, as the tooltip the build stubs does). The records in this view
 * as Cloudflare's zone file (exact at any size, read with
 * `dns_records_export`), or as CSV (the records the view holds: every
 * match when they're all here, else this page). Each says how it went in the
 * footer ({@link CopyNote}).
 */
function CopyButtons({
  host,
  result,
  q,
  held,
  total,
  searchedHere,
  compact,
  onNote
}: {
  host: Host
  result: DnsRecordsResult
  q: Query
  held: ReadonlyArray<DnsRecord>
  /** How many records match. */
  total: number
  /** The view searched the records it holds itself, which Cloudflare's search, and so the export, can disagree with. */
  searchedHere: boolean
  /** Phones: the formats' names only. */
  compact: boolean
  onNote: (note: CopyNote) => void
}) {
  const recordControl = useDnsControl()
  const scope = isViewFiltered(q)
    ? `the ${plural(total, 'record')} in this view`
    : `all ${plural(total, 'record')}`
  const heldScope =
    held.length < total ? `the ${plural(held.length, 'record')} on this page` : scope
  const copyCsv = async () => {
    const ok = await copyText(recordsCsv(held))
    onNote(
      ok
        ? { ok, text: `Copied ${plural(held.length, 'record')} as CSV` }
        : { ok, text: 'This chat app blocked the clipboard.' }
    )
  }
  const copyZoneFile = async () => {
    onNote({ ok: true, busy: true, text: 'Reading the zone file from Cloudflare\u2026' })
    // The clipboard is written from the click, with the file still on its way, so the click's permission holds.
    const file = readZoneFile(host.app, exportArguments(result, q))
    const ok = await copyLater(file)
    const read = await file.then(
      (text) => ({ text }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })
    )
    onNote(
      'error' in read
        ? { ok: false, text: `Couldn\u2019t copy the zone file. ${read.error}` }
        : ok
          ? { ok, text: `Copied ${plural(zoneFileRecords(read.text), 'record')} as a zone file` }
          : { ok, text: 'This chat app blocked the clipboard.' }
    )
  }
  // CSV only for a mail view (the export has no mail filter) and for a search the view ran on the records it holds:
  // Cloudflare's search also matches comments and not Unicode names, so the zone file could hold other records.
  const zoneFile = host.read && !q.mail && !searchedHere
  return (
    <ButtonGroup className="dns-copy" aria-label={`Copy ${scope}`}>
      {zoneFile && (
        <Button
          variant="secondary"
          size="sm"
          className="dns-k"
          icon={compact ? undefined : CopyIcon}
          aria-label={`Copy ${scope} as a zone file`}
          onClick={() => {
            recordControl('copy_zone_file')
            void copyZoneFile()
          }}
        >
          Zone file
        </Button>
      )}
      <Button
        variant="secondary"
        size="sm"
        className="dns-k"
        icon={compact || zoneFile ? undefined : CopyIcon}
        aria-label={`Copy ${heldScope} as CSV`}
        onClick={() => {
          recordControl('copy_csv')
          void copyCsv()
        }}
      >
        CSV
      </Button>
    </ButtonGroup>
  )
}

export function Workspace({
  result,
  host,
  state,
  setState,
  width
}: {
  result: DnsRecordsResult
  host: Host
  state: WorkspaceState
  setState: Dispatch<SetStateAction<WorkspaceState>>
  width: number
}) {
  const recordControl = useDnsControl()
  const zone = result.zone.name
  const zoneU = toUnicode(zone)
  const layout = workspaceLayout(width)
  const table = layout !== 'phone'
  const q = state.query
  const picked = state.picked
  // The inspector is on screen: always beside a wide table, under a medium one once a record is picked.
  const docked = layout === 'wide' || (layout === 'medium' && !!picked)
  const [attempt, setAttempt] = useState(0)
  const [sheet, setSheet] = useState(false)
  const [focusId, setFocusId] = useState<string>()
  // Until the pointer moves, a row under where it was when full screen opened isn't hovered: no stray highlight.
  const [still, setStill] = useState(true)
  const data = useRows(host, result, q, attempt)
  const plan = planOf(result, q, host.read)
  const ref = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  // The record a "+N more" line opened at, focused once the query it lands on shows its page.
  const land = useRef<{ record: DnsRecord; query: Query }>(undefined)
  // The page full screen opened on: nothing is focused for it, so the host's focus stays where it was.
  const opening = useRef(true)
  // The user changed the view (search, filters, sort, page): from then on the chat is told what's on screen.
  const [touched, setTouched] = useState(false)
  const [note, setNote] = useState<CopyNote>()
  useCutMarks(ref)
  const setQuery = (change: Partial<Query>) => {
    land.current = undefined
    setTouched(true)
    setState((s) => ({ ...s, query: { ...s.query, page: 1, ...change } }))
  }
  const pick = (r: DnsRecord) =>
    setState((s) => ({ ...s, picked: r, jump: undefined, landed: undefined }))
  // The inspector's record is the user's own pick, not just where a "+N more" line opened.
  const shared = !!picked && picked.id !== state.jump && picked.id !== state.landed
  const rows = data.status === 'ok' ? data.rows : []
  // A search or filter that matches nothing leaves no row to stand for the pick: the inspector lets it go too.
  const nothing = data.status === 'ok' && !data.rows.length
  useEffect(() => {
    if (nothing) {
      setState((s) =>
        s.picked ? { ...s, picked: undefined, jump: undefined, landed: undefined } : s
      )
    }
  }, [nothing, setState])
  const rowEls = () => Array.from(ref.current?.querySelectorAll<HTMLElement>('[data-id]') ?? [])
  const focusRow = (id: string | undefined) => {
    const el = rowEls().find((e) => e.dataset.id === id)
    if (el) {
      setFocusId(id)
      el.focus({ preventScroll: true })
      el.scrollIntoView({ block: 'nearest' })
    }
  }

  // On open: the record "+N more" opened at, in the inspector and on its page. Nothing else is focused: the host
  // keeps its own focus, and the keyboard reaches the search with Tab or '/'.
  useEffect(() => {
    const target = state.jump ? jumpTarget(result, state.jump, host.read) : undefined
    if (target) {
      land.current = target
      // Applied once: a reopen the host starts (ChatGPT's way back) keeps whatever the user searched since.
      setState((s) => ({
        ...s,
        picked: target.record,
        query: target.query,
        jump: undefined,
        landed: target.record.id
      }))
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Once, when full screen opens.
  }, [])

  // Once a page is on screen: the landing row focused, the picked row in view, focus kept when its control went away.
  useEffect(() => {
    if (data.status !== 'ok') {
      return undefined
    }
    const target = land.current
    if (target) {
      // Until the page it lands on shows (the open's first page is still the old query's).
      if (q !== target.query) {
        return undefined
      }
      land.current = undefined
      opening.current = false
      const el = rowEls().find((e) => e.dataset.id === target.record.id)
      if (el) {
        el.scrollIntoView({ block: 'center' })
        el.focus({ preventScroll: true })
        setFocusId(target.record.id)
        return undefined
      }
    }
    rowEls()
      .find((e) => e.dataset.id === picked?.id)
      ?.scrollIntoView({ block: 'nearest' })
    if (opening.current) {
      opening.current = false
      return undefined
    }
    // Next frame: a page committed as focus moves on (the page field's blur) lands mid-move, with nothing focused yet.
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement
      if (!active || active === document.body || active.matches(':disabled')) {
        rowEls()[0]?.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- After each page lands.
  }, [data])

  // Under a medium table the inspector takes room from the rows: keep the picked one in view.
  useEffect(() => {
    if (layout === 'medium' && picked) {
      requestAnimationFrame(() =>
        rowEls()
          .find((e) => e.dataset.id === picked.id)
          ?.scrollIntoView({ block: 'nearest' })
      )
    }
  }, [picked, layout])

  // What the chat is told: the view once the user has changed it (what's on screen), and the picked record. Sent
  // once they settle (typing and the arrow keys pass through several), each time replacing the last. While a page
  // is being read, or after its read failed, the chat is told that, as the view tool says it, so the last update
  // never lists rows that are gone. The record a "+N more" line opened at waits for the user's own pick.
  // The view never claims the chat sees it: ChatGPT shows its own Context chip, and Claude desktop accepts the
  // update without giving it to the model (a local connector, December 2026).
  const viewText = !touched
    ? ''
    : data.status === 'ok'
      ? viewContext(result, q, rows, data.total)
      : readingContext(result, q, data)
  const told = [viewText, picked && shared ? contextText(picked, zone) : '']
    .filter(Boolean)
    .join('\n\n')
  // The view tool answers with what's on screen, changed or not, whenever the model asks (Claude).
  const onScreen = [
    data.status === 'ok'
      ? viewContext(result, q, rows, data.total)
      : readingContext(result, q, data),
    picked && shared ? contextText(picked, zone) : ''
  ]
    .filter(Boolean)
    .join('\n\n')
  useEffect(() => {
    showing(onScreen)
  }, [onScreen])
  // The last text sent: a render that changes nothing the chat is told (a resize, the same row clicked) sends nothing.
  const sent = useRef('')
  const { app, share } = host
  useEffect(() => {
    if (!told || !share || told === sent.current) {
      return undefined
    }
    const timer = setTimeout(() => {
      sent.current = told
      void app
        .updateModelContext({ content: [{ type: 'text', text: told }] })
        .catch(() => undefined)
    }, 260)
    return () => clearTimeout(timer)
  }, [told, share, app])

  // A copy's note stands in for the range for a few seconds. "Reading the zone file…" stays until the copy ends.
  useEffect(() => {
    if (!note || note.busy) {
      return undefined
    }
    const timer = setTimeout(() => setNote(undefined), COPY_NOTE_MS)
    return () => clearTimeout(timer)
  }, [note])

  /** Close the inspector under a medium table, back to the record's row. */
  const unpick = () => {
    recordControl('close_record')
    setState((s) => ({ ...s, picked: undefined }))
    requestAnimationFrame(() => focusRow(picked?.id))
  }
  /** Escape in the inspector: back to the record's row, closing it under a medium table (beside a wide one it stays). */
  const leaveInspector = (r: DnsRecord) => (layout === 'medium' ? unpick() : focusRow(r.id))

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const typing = !!document.activeElement?.matches('input, select, textarea')
      if (e.key === '/' && !typing && !sheet) {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [sheet])

  const closeSheet = () => {
    recordControl('close_record')
    setSheet(false)
    requestAnimationFrame(() => focusRow(picked?.id))
  }
  // From the keyboard, focus lands on Copy value. A tap focuses the sheet itself: Kumo's Button rings any focus, so
  // Copy value would look already pressed on a phone.
  const activate = (r: DnsRecord, by: 'keyboard' | 'pointer') => {
    recordControl('inspect')
    pick(r)
    setFocusId(r.id)
    const target = by === 'keyboard' ? ' [data-copy]' : ''
    if (table) {
      requestAnimationFrame(() =>
        ref.current?.querySelector<HTMLElement>(`.dns-insp${target}`)?.focus()
      )
    } else {
      setSheet(true)
      requestAnimationFrame(() =>
        ref.current?.querySelector<HTMLElement>(`.dns-sheet${target}`)?.focus()
      )
    }
  }
  const onRowKey = (e: KeyboardEvent, i: number) => {
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1 }[e.key]
    if (to !== undefined) {
      e.preventDefault()
      const r = rows[to]
      if (to < 0) {
        searchRef.current?.focus()
      } else if (r) {
        focusRow(r.id)
        if (docked) {
          pick(r)
        }
      }
    } else if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && rows[i]) {
      e.preventDefault()
      activate(rows[i], 'keyboard')
    }
  }
  const tabId = rows.some((r) => r.id === focusId)
    ? focusId
    : rows.some((r) => r.id === picked?.id)
      ? picked?.id
      : rows[0]?.id

  // Head: the zone's proxied share and mail slots, when they are known.
  const counts = isWholeZone(result)
    ? {
        byType: typeCounts(result.records),
        proxied: result.records.filter((r) => r.proxied).length
      }
    : !result.filter.mail && !result.complete
      ? result.counts
      : undefined
  const zoneTotal = counts ? Object.values(counts.byType).reduce((a, b) => a + b, 0) : 0
  const mailKnown = (isWholeZone(result) || result.filter.mail) && !result.stopped

  // Type chips: the types the zone holds (or this answer, when that's all that is known), counted where the count is true.
  const counted =
    plan === 'local'
      ? typeCounts(localRows(result, { ...q, type: '' }))
      : result.counts && !q.search && q.proxied === undefined && !q.name && !q.mail
        ? result.counts.byType
        : undefined
  const types = [
    ...new Set([
      ...Object.entries(result.counts?.byType ?? {}).flatMap(([t, n]) => (n > 0 ? [t] : [])),
      ...result.records.map((r) => r.type),
      ...(q.type ? [q.type] : [])
    ])
  ].sort()
  const allTypes = counted && Object.values(counted).reduce((a, b) => a + b, 0)
  // Chips while they are few enough to scan and fit the toolbar's width on one line (two on a phone): their width is
  // measured whenever they are drawn, so chips that would wrap give way to one select before they are painted.
  const chipsKey = types.join(' ')
  const chipsRef = useRef<HTMLDivElement>(null)
  const [chipsWidth, setChipsWidth] = useState<{ key: string; px: number }>()
  const chipsRoom = (width - HEAD_PADDING[layout]) * CHIP_LINES[layout]
  const typeSelect =
    types.length > CHIP_TYPES[layout] || (chipsWidth?.key === chipsKey && chipsWidth.px > chipsRoom)
  useLayoutEffect(() => {
    const chips = Array.from(chipsRef.current?.children ?? [])
    if (!chips.length) {
      return
    }
    const px = Math.ceil(
      chips.reduce((sum, c) => sum + c.getBoundingClientRect().width, 0) +
        CHIP_GAP * (chips.length - 1)
    )
    if (chipsWidth?.key !== chipsKey || Math.abs(chipsWidth.px - px) > 1) {
      setChipsWidth({ key: chipsKey, px })
    }
    // Their labels and counts change their width; so does the layout's chip height.
  }, [chipsKey, typeSelect, counted, allTypes, layout, chipsWidth])

  // One sentence on what was searched.
  const f = result.filter
  const searched = [
    ...(q.search && q.search !== f.search ? [`“${q.search}”`] : []),
    ...(q.type && q.type !== f.type ? [q.type] : []),
    ...(q.proxied !== undefined && q.proxied !== f.proxied
      ? [q.proxied ? 'Proxied' : 'DNS only']
      : [])
  ]
  let banner = ''
  if (data.status === 'loading') {
    banner = 'Reading from Cloudflare…'
  } else if (data.status === 'ok' && searched.length && data.total) {
    // Only a search that didn't cover the zone says so: that it covered every record goes without saying.
    banner =
      plan === 'server' || isWholeZone(result)
        ? ''
        : `Searched the ${plural(result.records.length, 'record')} in this answer for ${searched.join(' · ')}.`
  }

  const pages = data.status === 'ok' ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1
  const page = Math.min(q.page, pages)
  const from = (page - 1) * PAGE_SIZE + 1
  const range =
    data.status === 'ok' && data.total
      ? `${count(from)}–${count(from + rows.length - 1)} of ${count(data.total)}`
      : ''
  const foot =
    data.status === 'loading'
      ? 'Reading from Cloudflare…'
      : data.status === 'error'
        ? 'The last read failed'
        : // Nothing matching leaves the footer empty: the body already says so.
          range
  const goPage = (n: number) => {
    // Kumo's page field sets the page again whenever it loses focus.
    if (n === page) {
      return
    }
    recordControl('page')
    land.current = undefined
    setTouched(true)
    setState((s) => ({ ...s, query: { ...s.query, page: n } }))
    bodyRef.current?.scrollTo({ top: 0 })
  }
  const sortBy = (key: Query['order']) => {
    recordControl('sort')
    setQuery(
      q.order !== key
        ? { order: key, direction: 'asc' }
        : q.direction === 'asc'
          ? { direction: 'desc' }
          : { order: '', direction: 'asc' }
    )
  }

  const facts = countLine(result, plan)
  const head = (
    <div className="dns-ws-top">
      {/* One row: the zone and its facts on the left, the proxied share and the mail roles on the right. The facts give
          way with an ellipsis (the whole line is their title); the right side drops under them only in a narrow head. */}
      <div className="dns-ws-head">
        <span className="dns-ws-id">
          <span className="dns-title">{zoneU}</span>
          {isIdn(zone) && (
            <span className="dns-idn" title={`Internationalised name, stored as ${zone}`}>
              IDN
            </span>
          )}
          <span className="dns-sub dns-ws-facts" title={readTitle(facts, result.readAt)}>
            {facts}
          </span>
        </span>
        {((counts && zoneTotal > 0) || mailKnown) && (
          <span className="dns-glance dns-sub">
            {counts && zoneTotal > 0 && (
              <span className="dns-legend">
                <span>
                  <Cloud on size={16} />
                  {/* The facts already say the total. */}
                  {count(counts.proxied)} proxied
                </span>
                <span className="dns-bar" aria-hidden="true">
                  <i style={{ width: `${(counts.proxied / zoneTotal) * 100}%` }} />
                </span>
              </span>
            )}
            {mailKnown && (
              <span className="dns-chips-mail">
                <span className="sr-only">Mail: </span>
                {mailGroups(result).map((g) => (
                  <span
                    key={g.role}
                    className="dns-mslot"
                    data-empty={!g.records.length || undefined}
                  >
                    {g.role}{' '}
                    {g.records.length ? (
                      <span className="dns-subtle">{g.records.length}</span>
                    ) : (
                      <span className="sr-only">none</span>
                    )}
                  </span>
                ))}
              </span>
            )}
          </span>
        )}
      </div>
      <div className="dns-ctl">
        <InputGroup className="dns-search">
          <InputGroup.Addon>
            <MagnifyingGlassIcon size={16} aria-hidden="true" />
          </InputGroup.Addon>
          <InputGroup.Input
            ref={searchRef}
            type="search"
            autoComplete="off"
            spellCheck={false}
            placeholder="Search DNS records"
            aria-label="Search DNS records by name or content"
            aria-keyshortcuts="/"
            value={q.search}
            onChange={(e) => {
              // A search starts with its first character; each one after it is the same search.
              if (!q.search && e.target.value) {
                recordControl('search')
              }
              setQuery({ search: e.target.value })
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q.search) {
                e.preventDefault()
                recordControl('clear_search')
                setQuery({ search: '' })
              } else if (e.key === 'ArrowDown' && rows[0]) {
                e.preventDefault()
                focusRow(tabId)
              }
            }}
          />
          {/* Kumo's ghost InputGroup.Button in Kumo's subtle icon colour, in place of the browser's own × (blue in
              light mode). */}
          {q.search && (
            <InputGroup.Addon align="end">
              <InputGroup.Button
                className="dns-search-clear text-kumo-subtle"
                shape="square"
                aria-label="Clear search"
                icon={<XIcon size={14} aria-hidden="true" />}
                onClick={() => {
                  recordControl('clear_search')
                  setQuery({ search: '' })
                  searchRef.current?.focus()
                }}
              />
            </InputGroup.Addon>
          )}
        </InputGroup>
        {typeSelect && (
          <label className="dns-select">
            <span className="sr-only">Record type</span>
            <select
              className={inputVariants()}
              value={q.type || (q.mail ? MAIL_TYPES : '')}
              onChange={(e) => {
                // As the chips: a type keeps the mail filter, All types clears it.
                const t = e.target.value
                recordControl('type')
                setQuery(t === MAIL_TYPES ? { type: '' } : { type: t, mail: t ? q.mail : false })
              }}
            >
              {q.mail && <option value={MAIL_TYPES}>Mail records</option>}
              {['', ...types].map((t) => {
                const n = t ? counted?.[t] : allTypes
                return (
                  <option key={t || 'all'} value={t}>
                    {t || 'All types'}
                    {n === undefined ? '' : ` (${count(n)})`}
                  </option>
                )
              })}
            </select>
            <CaretDownIcon size={14} aria-hidden="true" />
          </label>
        )}
        {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Kumo's segmented tabs, named as one group; a fieldset would bring a form's semantics and styles. */}
        <div className="dns-seg" role="group" aria-label="Proxy status">
          <Tabs
            variant="segmented"
            listClassName="dns-seg-list"
            value={q.proxied === undefined ? 'any' : q.proxied ? 'on' : 'off'}
            onValueChange={(v) => {
              recordControl('proxy')
              setQuery({ proxied: v === 'any' ? undefined : v === 'on' })
            }}
            tabs={[
              { value: 'any', label: 'Any' },
              { value: 'on', label: <Proxy state="on" /> },
              { value: 'off', label: <Proxy state="off" /> }
            ]}
          />
        </div>
        {/* The chips share the toolbar's line when they fit beside the search, else take the next line whole. */}
        {!typeSelect && (
          <div ref={chipsRef} className="dns-chips" role="toolbar" aria-label="Record type">
            {['', ...types].map((t) => {
              const n = t ? (counted?.[t] ?? (counted ? 0 : undefined)) : allTypes
              const pressed = q.type === t && !(t === '' && q.mail)
              return (
                <button
                  key={t || 'all'}
                  type="button"
                  className="dns-chip"
                  tabIndex={t === q.type ? 0 : -1}
                  aria-pressed={pressed}
                  onKeyDown={moveAlongChips}
                  data-zero={(n === 0 && !pressed) || undefined}
                  onClick={() => {
                    recordControl('type')
                    setQuery({ type: t, mail: t ? q.mail : false })
                  }}
                >
                  {t || 'All types'}
                  {n !== undefined && <span className="dns-c">{count(n)}</span>}
                </button>
              )
            })}
          </div>
        )}
        {q.name && (
          <span className="dns-fchip">
            <span>
              Name is <b>{toUnicode(q.name)}</b>
            </span>
            <button
              type="button"
              aria-label="Remove the name filter and read the whole zone"
              onClick={() => {
                recordControl('remove_filter')
                setQuery({ name: '' })
              }}
            >
              <XIcon size={12} aria-hidden="true" />
            </button>
          </span>
        )}
        {q.mail && (
          <span className="dns-fchip">
            <span>
              Mail records: <b>MX, SPF, DMARC, DKIM</b>
            </span>
            <button
              type="button"
              aria-label="Remove the mail filter and read the whole zone"
              onClick={() => {
                recordControl('remove_filter')
                setQuery({ mail: false })
              }}
            >
              <XIcon size={12} aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
      {result.stopped && plan === 'local' && (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An explicit live region is announced in every screen reader; <output>'s implicit one isn't.
        <p className="dns-note" role="status">
          <WarningIcon size={16} aria-hidden="true" />
          <span>
            Showing the {plural(result.records.length, 'record')} read. {result.stopped.text}
          </span>
        </p>
      )}
      {!host.read && !result.complete && (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An explicit live region is announced in every screen reader; <output>'s implicit one isn't.
        <p className="dns-note" role="status">
          <WarningIcon size={16} aria-hidden="true" />
          <span>
            This chat app can’t read more from Cloudflare here: showing the{' '}
            {plural(result.records.length, 'record')} in this answer, of {count(result.totalCount)}.
          </span>
        </p>
      )}
      <p className="dns-banner dns-sub" aria-live="polite">
        {banner}
      </p>
    </div>
  )

  const skeleton = Array.from({ length: table ? 8 : 4 }, (_, i) => i)
  let list
  if (data.status === 'loading') {
    list = table ? (
      <table className="dns-grid dns-shimmer" aria-hidden="true">
        <tbody>
          {skeleton.map((i) => (
            <tr key={i}>
              {[24, 8, 40, 14, 8].map((w, j) => (
                // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- A placeholder cell in a table hidden from assistive technology.
                <td key={j}>
                  <span className="dns-sk" style={{ width: `${w * 2 + ((i * 7) % 20)}%` }} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <div className="dns-cards dns-shimmer" aria-hidden="true">
        {skeleton.map((i) => (
          <div key={i} className="dns-mcard">
            <span className="dns-sk" style={{ width: '30%' }} />
            <span className="dns-sk" style={{ width: `${50 + ((i * 13) % 30)}%` }} />
          </div>
        ))}
      </div>
    )
  } else if (data.status === 'error') {
    list = (
      <div className="dns-state" role="alert">
        <h3>Couldn’t read from Cloudflare</h3>
        <p>{data.text}</p>
        <p>Nothing below is from this read.</p>
        <Button
          variant="secondary"
          className="dns-k"
          onClick={() => {
            recordControl('reread')
            setAttempt((n) => n + 1)
          }}
        >
          Try again
        </Button>
      </div>
    )
  } else if (!rows.length) {
    const label = q.name ? relativeName(q.name, zone).label.split('.')[0] : ''
    const searchOnly = searched.length === 1 && !!q.search && q.search !== f.search
    list = (
      <div className="dns-state">
        <h3>
          {searched.length
            ? `No records match ${searched.join(' · ')}.`
            : isWholeZone(result) && !result.records.length
              ? `${zoneU} has no DNS records.`
              : 'No DNS records here.'}
        </h3>
        {/* Only a search that didn't cover the zone says what it covered. */}
        {searched.length > 0 && plan !== 'server' && !isWholeZone(result) && (
          <p>Only the records in this answer were searched.</p>
        )}
        {/* An empty zone, as its card shows it; a search that matches nothing gets no drawing. */}
        {isWholeZone(result) && !result.records.length && <EmptyArt />}
        {/* One way on: clear what was searched here, else widen the answer's own name or mail filter. */}
        {searched.length ? (
          <Button
            variant="secondary"
            className="dns-k"
            icon={XIcon}
            onClick={() => {
              recordControl('clear_filters')
              setQuery({ search: f.search ?? '', type: f.type ?? '', proxied: f.proxied })
              searchRef.current?.focus()
            }}
          >
            {searchOnly ? 'Clear search' : 'Clear filters'}
          </Button>
        ) : (
          (q.mail || q.name) &&
          host.read && (
            <Button
              variant="secondary"
              className="dns-k"
              icon={MagnifyingGlassIcon}
              onClick={() => {
                recordControl('search_all')
                setQuery({ mail: false, name: '', search: label || q.search })
              }}
            >
              Search all of {zoneU}
            </Button>
          )
        )}
      </div>
    )
  } else if (table) {
    const th = (key: Query['order'], label: string, className: string) => {
      const dir = q.order === key ? q.direction : undefined
      const Icon = dir === 'asc' ? CaretUpIcon : dir === 'desc' ? CaretDownIcon : CaretUpDownIcon
      return (
        <th
          className={className}
          scope="col"
          aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
        >
          <button type="button" className="dns-sort" onClick={() => sortBy(key)}>
            {label}
            <Icon size={12} aria-hidden="true" />
          </button>
        </th>
      )
    }
    list = (
      <table
        className="dns-grid"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role -- A grid: one tab stop, rows picked with the arrow keys.
        role="grid"
        aria-readonly="true"
        aria-label={`DNS records in ${zoneU}`}
      >
        <thead>
          <tr>
            {th('name', 'Name', 'dns-c-name')}
            {th('type', 'Type', 'dns-c-type')}
            {th('content', 'Content', '')}
            {th('proxied', 'Proxy status', 'dns-c-proxy')}
            {th('ttl', 'TTL', 'dns-c-ttl')}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={r.id}
              data-id={r.id}
              tabIndex={r.id === tabId ? 0 : -1}
              aria-selected={picked?.id === r.id}
              onClick={() => {
                recordControl('inspect')
                setFocusId(r.id)
                pick(r)
              }}
              onKeyDown={(e) => onRowKey(e, i)}
            >
              <td>
                <Name name={r.name} zone={zone} />
              </td>
              <td>{r.type}</td>
              <td>
                <Content record={r} />
              </td>
              <td>{proxyOf(r)}</td>
              <td>{ttlText(r.ttl)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )
  } else {
    list = (
      <div
        className="dns-cards"
        role="grid"
        aria-readonly="true"
        aria-label={`DNS records in ${zoneU}`}
      >
        {rows.map((r, i) => (
          <div
            key={r.id}
            className="dns-mcard"
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Phones show each record as a card; the cards keep the table's grid keyboard.
            role="row"
            data-id={r.id}
            tabIndex={r.id === tabId ? 0 : -1}
            aria-selected={picked?.id === r.id}
            onClick={() => activate(r, 'pointer')}
            onKeyDown={(e) => onRowKey(e, i)}
          >
            {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- See the row above. */}
            <div role="gridcell">
              <div className="dns-detail-l1">
                <span className="dns-badge">{r.type}</span>
                {proxyOf(r)}
              </div>
              <Name name={r.name} zone={zone} />
              <Content record={r} />
              <span className="dns-sub">
                TTL {ttlText(r.ttl)}
                {r.comment ? ' · comment' : ''}
                {r.tags.length ? ` · ${plural(r.tags.length, 'tag')}` : ''}
              </span>
            </div>
          </div>
        ))}
      </div>
    )
  }

  // Kumo's Pagination: where the page is from on the left, first, previous, the page number, next and last.
  const footer = (
    <Pagination
      className="dns-ws-foot"
      page={page}
      setPage={goPage}
      perPage={PAGE_SIZE}
      totalCount={data.status === 'ok' ? data.total : undefined}
    >
      <Pagination.Info className="dns-foot-info">
        {() =>
          note ? (
            <span aria-live="polite" className="dns-note-copy" data-status={note.ok ? 'ok' : 'bad'}>
              {note.ok && !note.busy && <CheckIcon size={14} aria-hidden="true" />}
              {note.text}
            </span>
          ) : (
            <span aria-live="polite" title={foot}>
              {foot}
            </span>
          )
        }
      </Pagination.Info>
      {data.status === 'ok' && data.total > 0 && (
        <CopyButtons
          host={host}
          result={result}
          q={q}
          held={plan === 'local' ? localRows(result, q) : rows}
          total={data.total}
          searchedHere={plan === 'local' && !!q.search}
          compact={layout === 'phone'}
          onNote={setNote}
        />
      )}
      {pages > 1 && <Pagination.Controls controls={layout === 'phone' ? 'simple' : 'full'} />}
    </Pagination>
  )

  return (
    <div
      ref={ref}
      className="dns dns-ws"
      data-layout={layout}
      data-still={still || undefined}
      onPointerMove={still ? () => setStill(false) : undefined}
      // Whether the last press was the pointer's, for the pager's focus ring (see the CSS).
      onPointerDownCapture={(e) => e.currentTarget.toggleAttribute('data-pointer', true)}
      onKeyDownCapture={(e) => e.currentTarget.removeAttribute('data-pointer')}
      data-narrow={width < 480 || undefined}
    >
      {table ? (
        <>
          {head}
          <div className="dns-ws-main">
            <LayerCard className="dns-ws-left">
              <div ref={bodyRef} className="dns-ws-body">
                {list}
              </div>
              {footer}
            </LayerCard>
            {docked && (
              <LayerCard
                render={<aside />}
                className="dns-insp"
                aria-label="Selected record"
                onKeyDown={(e) => e.key === 'Escape' && picked && leaveInspector(picked)}
              >
                {picked ? (
                  <>
                    {/* Under a medium table it gives the rows their room back; beside a wide one, the inspector's prompt. */}
                    <Button
                      variant="ghost"
                      shape="square"
                      className="dns-k dns-close"
                      icon={XIcon}
                      aria-label="Close this record"
                      onClick={unpick}
                    />
                    <Detail key={picked.id} record={picked} zone={zone} />
                  </>
                ) : (
                  <p className="dns-sub">
                    {data.status === 'ok' && !rows.length
                      ? 'Nothing to inspect in this view.'
                      : 'Select a record to read its whole value here.'}
                  </p>
                )}
              </LayerCard>
            )}
          </div>
        </>
      ) : (
        <>
          <div ref={bodyRef} className="dns-ws-body" inert={sheet}>
            {head}
            {list}
          </div>
          <div inert={sheet}>{footer}</div>
          {sheet && picked && (
            // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- The backdrop: a tap outside the sheet closes it; the keyboard has Escape and the Close button.
            <div
              className="dns-sheet-wrap"
              onClick={(e) => e.target === e.currentTarget && closeSheet()}
              onKeyDown={(e) => e.key === 'Escape' && closeSheet()}
            >
              <div
                className="dns-sheet"
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Drawn in place over the list, which is inert; <dialog>'s top layer would escape the view's own layout.
                role="dialog"
                aria-modal="true"
                tabIndex={-1}
                aria-label={toUnicode(picked.name)}
              >
                <Button
                  variant="ghost"
                  shape="square"
                  className="dns-k dns-close"
                  icon={XIcon}
                  aria-label="Close this record"
                  onClick={closeSheet}
                />
                <Detail key={picked.id} record={picked} zone={zone} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
