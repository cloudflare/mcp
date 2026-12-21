/** What the DNS records card and its full screen share: the host, layout width, the proxy cloud, values and copying. */
import { Fragment, useEffect, useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'
import type { App } from '@modelcontextprotocol/ext-apps'
import { ShortStateArt } from '../../mcp-apps/app-shell/short-state'
import type { DnsRecord } from '../contract'
import { breakParts, hasPriority, lengthMark, plural, valueText } from './model'
import type { ProxyState, Query } from './model'

/** The view's width in px at the App's 14 px text: larger text narrows it, as a narrower frame would. */
export const layoutWidth = () =>
  (window.innerWidth * 14) /
  (Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 14)

export function useLayoutWidth(): number {
  const [width, setWidth] = useState(layoutWidth)
  useEffect(() => {
    // A text-size change moves no window edge; a 1rem probe notices it.
    const probe = document.createElement('span')
    probe.className = 'dns-probe'
    document.body.append(probe)
    const observer = new ResizeObserver(() => setWidth(layoutWidth()))
    observer.observe(probe)
    observer.observe(document.documentElement)
    return () => {
      observer.disconnect()
      probe.remove()
    }
  }, [])
  return width
}

/**
 * Mark each value cut short (`.dns-ct` wider or taller than its box), so its
 * length mark shows; after every render. The value comes first: a mark that
 * would leave the value less room than twice its own width stays hidden.
 */
export function useCutMarks(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const values = Array.from(ref.current?.querySelectorAll<HTMLElement>('.dns-ct') ?? [])
    for (const ct of values) {
      ct.parentElement?.removeAttribute('data-cut')
    }
    const cut = values.filter(
      (ct) => ct.scrollWidth > ct.clientWidth + 1 || ct.scrollHeight > ct.clientHeight + 1
    )
    for (const ct of cut) {
      ct.parentElement?.toggleAttribute('data-cut', true)
    }
    for (const ct of cut) {
      const mark = ct.parentElement?.querySelector<HTMLElement>(':scope > .dns-len')
      if (mark && ct.clientWidth < mark.offsetWidth * 2) {
        ct.parentElement?.removeAttribute('data-cut')
      }
    }
  })
}

/**
 * Balance the zone card's columns: when the sections sit side by side
 * (`.dns-box[data-columns]` in the CSS), mail goes under both columns
 * (`data-mail-below`) if the other records alone end nearer the names' height
 * than mail and the other records together, as beside a few short names. Only
 * the layout moves: the reading order stays names, mail, the rest. After every
 * render, before the cut marks are measured.
 */
export function useBalancedColumns(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) {
      return
    }
    box.removeAttribute('data-mail-below')
    const names = box.querySelector<HTMLElement>(':scope > .dns-names')
    const side = box.querySelector<HTMLElement>(':scope > .dns-side')
    const mail = side?.querySelector<HTMLElement>(':scope > .dns-mail')
    const rest = side?.querySelector<HTMLElement>(':scope > .dns-mail + .dns-line')
    if (!names || !mail || !rest || side?.offsetTop !== names.offsetTop) {
      return
    }
    // The names' own height: their section stretches to the column beside it.
    const height = names.firstElementChild?.getBoundingClientRect().height ?? 0
    const below = Math.abs(height - rest.offsetHeight)
    const beside = Math.abs(height - mail.offsetHeight - rest.offsetHeight)
    box.toggleAttribute('data-mail-below', below < beside)
  })
}

/** What the host offers this view. */
export interface Host {
  readonly app: App
  readonly fullscreen: boolean
  readonly read: boolean
  readonly send: boolean
  readonly share: boolean
}

/** Full screen's state, kept while the card is inline so reopening returns to it. */
export interface WorkspaceState {
  readonly query: Query
  /** The record in the inspector: the user's pick, which the chat is told, or where `jump` opened. */
  readonly picked?: DnsRecord
  /**
   * The record (its ID) full screen opens at from a "+N more" line: shown in the
   * inspector, but not the user's pick, so the chat isn't told until they pick one.
   */
  readonly jump?: string
  /**
   * The record `jump` landed on, once applied (and `jump` cleared, so a reopen
   * keeps the user's search): still not their pick, so the chat isn't told.
   */
  readonly landed?: string
  /** The control that opened full screen, focused again when it closes. */
  readonly trigger?: string
}

/** The dashboard's proxy cloud: orange when proxied, grey when DNS only, each with an edge that keeps them apart. */
export function Cloud({ on, size = 18 }: { on: boolean; size?: number }) {
  return (
    <svg
      className="dns-cloud"
      data-on={on || undefined}
      viewBox="0 0 64 40"
      width={size}
      height={(size * 40) / 64}
      aria-hidden="true"
    >
      <path d="M52.5 38c-1.7 0-12.5-.1-23-.2-10.2-.1-20.8-.2-22.4-.2a6.5 6.5 0 0 1-.8-12.9c0-.15 0-.3 0-.46a7.7 7.7 0 0 1 12.1-6.33A15.8 15.8 0 0 1 49.25 21.65 8.5 8.5 0 1 1 52.5 38Z" />
    </svg>
  )
}

export function Proxy({ state, words = true }: { state: ProxyState; words?: boolean }) {
  const word = state === 'on' ? 'Proxied' : 'DNS only'
  return (
    <span className="dns-px">
      <Cloud on={state === 'on'} />
      <span className={words ? undefined : 'sr-only'}>{word}</span>
    </span>
  )
}

/**
 * The short states' dashed cloud behind an empty answer, faint at the card's
 * end: still, since an answer isn't a wait.
 */
export function EmptyArt() {
  return (
    <div className="dns-empty-art" aria-hidden="true">
      <ShortStateArt />
    </div>
  )
}

/** A record's value with its length mark (shown only when the value is cut short). */
export function Content({ record }: { record: DnsRecord }) {
  const mark = lengthMark(record)
  return (
    <span className="dns-val">
      {hasPriority(record) && <span className="dns-prio">{record.priority}</span>}
      <span className="dns-ct" title={record.content}>
        {valueText(record)}
      </span>
      {mark && <span className="dns-len">{mark}</span>}
    </span>
  )
}

/**
 * A hostname, SPF or TXT value that may wrap: at its spaces first, each word
 * kept whole on a line where it fits (`.dns-word`); a word too long for a line
 * breaks after a dot, a comma, an @ or a slash (`breakParts`), and at hyphens
 * as text does; only a run with none of those, such as a base64 key, breaks
 * mid-word, filling each line.
 */
export function Breakable({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\s+)/).map((word, i) =>
        !word || /^\s/.test(word) ? (
          word
        ) : (
          <span key={i} className="dns-word">
            {breakParts(word).map((part, j) => (
              <Fragment key={j}>
                {j > 0 && <wbr />}
                {part}
              </Fragment>
            ))}
          </span>
        )
      )}
    </>
  )
}

export { copyLater, copyText } from '../../mcp-apps/app-shell/clipboard'

/** Select an element's text, for the user to copy themselves when the clipboard is refused. */
export function selectText(el: Element | null) {
  if (el) {
    const range = document.createRange()
    range.selectNodeContents(el)
    getSelection()?.removeAllRanges()
    getSelection()?.addRange(range)
  }
}

/** What a copy says: done, or refused with the value selected. */
export const copyStatus = (ok: boolean, what: string, length: number) =>
  ok
    ? `Copied the whole ${what}: ${plural(length, 'character')}.`
    : `The browser blocked the clipboard. The whole ${what} is selected: press ⌘C / Ctrl+C.`
