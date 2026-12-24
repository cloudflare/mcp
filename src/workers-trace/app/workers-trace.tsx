import { ChartPalette } from '@cloudflare/kumo'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowsOutSimpleIcon,
  DatabaseIcon,
  GlobeIcon,
  MagnifyingGlassIcon,
  TextAlignCenterIcon,
  CaretDownIcon,
  CaretRightIcon,
  WarningCircleIcon,
  WarningIcon
} from '@phosphor-icons/react'
import { askFullscreenOnce } from '../../mcp-apps/app-shell/fullscreen'
import { mountMcpApp } from '../../mcp-apps/app-shell/mount'
import type { MountedApp } from '../../mcp-apps/app-shell/mount'
import { useRecordControl } from '../../mcp-apps/app-shell/record-control'
import { ShortState } from '../../mcp-apps/app-shell/short-state'
import { WorkerIcon } from '../../mcp-apps/app-shell/worker-icon'
import {
  TRACE_DASHBOARD_META,
  TRACE_EXECUTIONS_META,
  spanExecutions,
  traceDashboardUrl,
  workerMetricsUrl,
  traceOutput
} from '../contract'
import { DashboardLink, Inspector } from './inspector'
import { R2Icon } from './r2-icon'
import { TRACE_DETAILS_META, traceDetails } from '../inspector'
import type { SpanFields } from '../inspector'
import type { WorkersTrace } from '../contract'
import type { WorkersTraceControl } from '../usage-controls'
import {
  elapsed,
  revealSpan,
  inlineSpanPage,
  rowKeyTarget,
  spanBar,
  timelineBounds,
  timelineClock,
  timelineCursor,
  timelineTicks,
  visibleSpans
} from './timeline'
import './workers-trace.css'

type Span = WorkersTrace['spans'][number]

const MAX_DEPTH = 5

/** Where the inspector sits above the rows, taking their room (`workers-trace.css`). */
const INSPECTOR_COVERS_ROWS = '(max-width: 899px)'

function OperationIcon({ span, fields }: { span: Span; fields?: SpanFields }) {
  if (/^(fetch|GET|POST|PUT|PATCH|DELETE)\b/.test(span.name)) {
    return <span className="http">HTTP</span>
  }
  if (span.name.startsWith('durable_object')) {
    return <GlobeIcon size={17} />
  }
  if (/^r2[_.]/i.test(span.name)) {
    return <R2Icon />
  }
  if (/^(kv_|storage_|d1_)/.test(span.name)) {
    return <DatabaseIcon size={17} />
  }
  if (
    fields?.['cloudflare.handler_type'] ||
    /worker/i.test(span.name) ||
    /worker/i.test(span.service ?? '')
  ) {
    return <WorkerIcon size={18} />
  }
  return <TextAlignCenterIcon size={17} className="document-icon" />
}

type BarStyle = CSSProperties & { '--bar': string; '--bar-ink'?: string }

/**
 * A duration inside a bar is black (`--bar-ink`'s default), at least 4.5:1 on every bar but Kumo's
 * dark-mode brand and danger, where white is.
 */
const INK_ON_BRAND_AND_DANGER = 'light-dark(var(--color-black), var(--color-white))'

function spanStyle(span: Span, group: number | null | undefined): BarStyle {
  if (span.status === 'error') {
    return { '--bar': 'var(--color-kumo-danger)', '--bar-ink': INK_ON_BRAND_AND_DANGER }
  }
  if (group === null || group === undefined) {
    return span.parentId
      ? { '--bar': 'var(--color-kumo-brand)', '--bar-ink': INK_ON_BRAND_AND_DANGER }
      : { '--bar': 'var(--color-orange-500, #f6821f)' }
  }
  return {
    '--bar': `light-dark(${ChartPalette.categorical(group)}, ${ChartPalette.categorical(group, true)})`
  }
}

function Waterfall({
  trace,
  app,
  target,
  details,
  executions
}: {
  trace: WorkersTrace
  target: unknown
  details: ReadonlyMap<string, SpanFields>
  executions: ReadonlyMap<string, number | null>
} & MountedApp) {
  const [selected, select] = useState<string | null>()
  const [zoomId, setZoom] = useState<string>()
  const axis = useRef<HTMLDivElement>(null)
  const readout = useRef<HTMLSpanElement>(null)
  const timeZone = app.getHostContext()?.timeZone
  const clock = useMemo(() => timelineClock(timeZone), [timeZone])
  const [width, setWidth] = useState(0)
  const [folded, fold] = useState(new Set<string>())
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [refused, setRefused] = useState(false)
  // The row the list's one Tab stop is on (roving tabIndex), once the user has moved it.
  const [focusId, setFocusId] = useState<string>()
  const timeline = useRef<HTMLDivElement>(null)
  // What takes the place of View full trace when the host doesn't open full screen.
  const nextSpans = useRef<HTMLButtonElement>(null)
  const notOpened = useRef<HTMLParagraphElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const view = useRef<HTMLElement>(null)
  const recordControl = useRecordControl<WorkersTraceControl>()
  const fullscreen = document.documentElement.dataset.display === 'fullscreen'
  const { spans, limitations } = trace
  useEffect(() => {
    const element = axis.current
    if (!element) {
      return
    }
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [spans])
  function hideCursor() {
    if (readout.current) {
      readout.current.hidden = true
    }
  }
  useEffect(hideCursor, [width, fullscreen, zoomId, search, folded, spans])
  // A key pressed anywhere in the frame brings the rings back: after a click on plain text, focus is on <body>,
  // outside the view, and the next Tab starts there.
  useEffect(() => {
    const keyboard = () => view.current?.removeAttribute('data-pointer')
    document.addEventListener('keydown', keyboard, true)
    return () => document.removeEventListener('keydown', keyboard, true)
  }, [])
  // Entering fullscreen from the card's View full trace removes the button that had focus. Hand focus to the
  // inspector heading, but only when this frame has focus: the host's own expand button leaves focus in the
  // host, and the App mustn't take it (as the Worker diagram does).
  useEffect(() => {
    if (fullscreen && document.hasFocus() && document.activeElement === document.body) {
      focusInspector()
    }
  }, [fullscreen])
  // Once a refusal has drawn what replaces View full trace, focus goes to it, unless the user has moved on.
  useEffect(() => {
    const replacement = nextSpans.current ?? notOpened.current
    if (refused && document.activeElement === document.body) {
      replacement?.focus({ preventScroll: true })
    }
  }, [refused])
  function rowButton(id: string) {
    return timeline.current?.querySelector<HTMLElement>(
      `button.pick[data-span="${CSS.escape(id)}"]`
    )
  }
  /** Focus a span's row and keep it in view. */
  function focusRow(id: string) {
    setFocusId(id)
    requestAnimationFrame(() => {
      const row = rowButton(id)
      row?.focus({ preventScroll: true })
      row?.scrollIntoView({ block: 'nearest' })
    })
  }
  /**
   * Focus the inspector's heading, once it has drawn the span. Where the inspector sits above the rows, it is
   * scrolled into view; beside them, the span's row is.
   */
  function focusInspector(id?: string) {
    requestAnimationFrame(() => {
      const heading = document.querySelector<HTMLElement>('aside [data-insp-heading]')
      heading?.focus({ preventScroll: true })
      if (matchMedia(INSPECTOR_COVERS_ROWS).matches) {
        heading?.closest('aside')?.scrollIntoView({ block: 'nearest' })
      } else if (id) {
        rowButton(id)?.scrollIntoView({ block: 'nearest' })
      }
    })
  }
  if (!fullscreen && (zoomId !== undefined || search || selected === null)) {
    setZoom(undefined)
    setSearch('')
    select(selected ?? undefined)
  }
  if (!spans.length) {
    return (
      <ShortState
        state="empty"
        title="No spans in this time range"
        subject={trace.traceId}
        body={
          limitations.join(' ') ||
          'Check the trace ID and time range, and whether tracing was enabled.'
        }
      />
    )
  }
  const { start, duration } = timelineBounds(spans)
  const query = fullscreen ? search.trim() : ''
  const canExpand = !refused && app.getHostContext()?.availableDisplayModes?.includes('fullscreen')
  const dashboard = traceDashboardUrl(trace.traceId, target)
  const showLink = dashboard && app.getHostCapabilities()?.openLinks
  const inline = inlineSpanPage(spans, canExpand ? 'preview' : page)
  const shown = fullscreen ? visibleSpans(spans, folded, query) : inline.rows
  const active =
    fullscreen && selected !== null
      ? (shown.find((span) => span.id === selected) ?? shown[0])
      : undefined
  const fields = active ? (details.get(active.id) ?? {}) : {}
  const zoomed = fullscreen ? spans.find((span) => span.id === zoomId) : undefined
  const range = zoomed
    ? { start: zoomed.startMs, duration: zoomed.durationMs }
    : { start, duration: duration * 1.05 }
  // Update only the guide and its label, not every span on each pointer move.
  function moveCursor(event: PointerEvent<HTMLDivElement>) {
    const label = readout.current
    const scale = axis.current
    if (!scale || !label || event.buttons || event.pointerType === 'touch') {
      hideCursor()
      return
    }
    const bounds = scale.getBoundingClientRect()
    const x = event.clientX - bounds.left
    const cursor = timelineCursor(range, x, bounds.width)
    if (!cursor || event.clientY < bounds.top) {
      hideCursor()
      return
    }
    event.currentTarget.style.setProperty('--cursor-x', `${x}px`)
    label.textContent = `${elapsed(cursor.offset)} · ${clock.format(cursor.timestamp)}`
    label.hidden = false
  }
  function navigate(id: string) {
    recordControl('related')
    setSearch('')
    select(id)
    setFocusId(id)
    fold(revealSpan(spans, folded, id))
    // The inspector draws the new span in place of the button that was pressed.
    focusInspector(id)
  }
  function closeInspector(id: string) {
    recordControl('close_span')
    select(null)
    focusRow(id)
  }
  /** Escape in the inspector: back to the span's row, closing the inspector only where it covers the rows. */
  function leaveInspector(id: string) {
    if (matchMedia(INSPECTOR_COVERS_ROWS).matches) {
      closeInspector(id)
    } else {
      focusRow(id)
    }
  }
  function toggleFold(id: string) {
    recordControl('fold')
    const next = new Set(folded)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    fold(next)
  }
  const parents = new Set(spans.map((span) => span.parentId))
  /** The rows are one Tab stop: the arrow keys move between them, open and fold branches, and go up to the parent. */
  function onRowKey(event: KeyboardEvent, index: number) {
    const target = rowKeyTarget(shown, index, event.key, { folded, parents, query })
    if (!target) {
      return
    }
    event.preventDefault()
    if (target.kind === 'search') {
      searchField.current?.focus()
    } else if (target.kind === 'row') {
      focusRow(target.id)
    } else if (target.kind === 'fold') {
      toggleFold(target.id)
    }
  }

  const errors = spans.filter((span) => span.status === 'error').length
  const spanLabel = fullscreen
    ? `${spans.length} ${spans.length === 1 ? 'span' : 'spans'}`
    : inline.label
  const paged = !fullscreen && !canExpand && inline.rows.length < spans.length
  const tabId =
    [focusId, active?.id].find((id) => shown.some((span) => span.id === id)) ?? shown[0]?.id
  function openTrace() {
    fold(new Set())
    select(spans[0].id)
    askFullscreenOnce(app, () => {
      // Granted after the wait: the view is already full screen. Nothing to fall back to.
      if (document.documentElement.dataset.display === 'fullscreen') {
        return
      }
      setRefused(true)
    })
  }

  return (
    <section
      ref={view}
      className="waterfall"
      aria-label="Trace waterfall"
      // Whether the last press was the pointer's: Claude desktop can carry keyboard modality into a click, so
      // :focus-visible would ring a clicked row (see the CSS).
      onPointerDownCapture={(e) => e.currentTarget.toggleAttribute('data-pointer', true)}
    >
      <div className="trace-layer">
        <header className="summary">
          <p className="stats">
            {spanLabel && (
              <>
                <strong>{spanLabel}</strong> ·{' '}
              </>
            )}
            {elapsed(duration)}
            {errors > 0 && (
              <>
                {' · '}
                <span className="errors">
                  <WarningCircleIcon size={14} />
                  {errors} {errors === 1 ? 'error span' : 'error spans'}
                </span>
              </>
            )}
          </p>
          {fullscreen && <code className="trace-id">Trace {trace.traceId}</code>}
        </header>
        {limitations.length > 0 && (
          <p className="limits" aria-live="polite">
            {limitations.join(' ')}
          </p>
        )}
        {/* A refused tap never does nothing: with every span already on the card, it says so. */}
        {refused && !fullscreen && !paged && (
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An explicit live region is announced in every screen reader; <output>'s implicit one isn't (as DNS records).
          <p className="limits" ref={notOpened} tabIndex={-1} role="status">
            Full screen didn’t open here. The card shows all {spans.length}{' '}
            {spans.length === 1 ? 'span' : 'spans'}.
          </p>
        )}
        <div className="workspace">
          <div
            ref={timeline}
            className="timeline"
            onPointerMove={fullscreen && shown.length ? moveCursor : undefined}
            onPointerDown={hideCursor}
            onPointerLeave={hideCursor}
            onPointerCancel={hideCursor}
          >
            {fullscreen && (
              <div className="tools">
                <label className="search">
                  <MagnifyingGlassIcon size={16} />
                  <input
                    ref={searchField}
                    type="search"
                    placeholder="Search spans, services or IDs"
                    aria-label="Search spans"
                    value={search}
                    onChange={(e) => {
                      if (!search && e.target.value) {
                        recordControl('search')
                      }
                      setSearch(e.target.value)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown' && shown[0]) {
                        e.preventDefault()
                        focusRow(shown[0].id)
                      }
                    }}
                  />
                </label>
                {zoomed && (
                  <button
                    type="button"
                    onClick={() => {
                      recordControl('reset_zoom')
                      setZoom(undefined)
                      // The button goes with the zoom: focus stays beside it, in the search.
                      searchField.current?.focus()
                    }}
                  >
                    Reset zoom
                  </button>
                )}
              </div>
            )}
            {zoomed && (
              <div className="zoom-label">
                Zoomed to <strong>{zoomed.name}</strong> · {elapsed(zoomed.durationMs)} starting at
                +{elapsed(range.start - start)}
              </div>
            )}
            <div className="axis">
              <span>Name</span>
              <div ref={axis}>
                {timelineTicks(range.duration, width).map((tick) => (
                  <span
                    key={tick}
                    style={{
                      left: `${(100 * tick) / (range.duration || 1)}%`,
                      transform:
                        tick === 0
                          ? 'none'
                          : tick / range.duration > 0.9
                            ? 'translateX(-100%)'
                            : 'translateX(-50%)'
                    }}
                  >
                    {elapsed(tick).replace(' ', '')}
                  </span>
                ))}
                {fullscreen && (
                  <span className="time-readout" ref={readout} aria-hidden="true" hidden />
                )}
              </div>
            </div>
            {shown.map((span, index) => {
              const closed = folded.has(span.id)
              const Caret = closed ? CaretRightIcon : CaretDownIcon
              // Enter and Space on a row inspect its span, so a branch's fold state is in the row's label rather than
              // aria-expanded: the caret is out of the Tab order, and the row's arrows fold it.
              const branch = !query && parents.has(span.id)
              const foldState = branch ? (closed ? ', collapsed' : ', expanded') : ''
              const operation = (
                <>
                  <OperationIcon span={span} fields={details.get(span.id)} />
                  {span.status === 'error' && (
                    <WarningIcon
                      size={14}
                      weight="bold"
                      className="span-warning"
                      aria-hidden="true"
                    />
                  )}
                  <code>{span.name}</code>
                </>
              )
              const bar = spanBar(span, range)
              const label = elapsed(span.durationMs).replace(' ', '')
              const inside =
                bar &&
                (bar.width * width) / 100 >
                  label.length * 7 + (bar.startsEarlier || bar.endsLater ? 40 : 16)
              return (
                <div
                  key={span.id}
                  className="span"
                  data-selected={span.id === active?.id}
                  style={spanStyle(span, executions.get(span.id))}
                  data-status={span.status}
                >
                  <div
                    className="operation"
                    data-flat={!fullscreen || query ? '' : undefined}
                    style={{
                      paddingLeft: query
                        ? 0
                        : `calc(var(--indent) * ${Math.min(span.depth, MAX_DEPTH)})`
                    }}
                  >
                    {fullscreen && branch && (
                      <button
                        type="button"
                        className="fold"
                        // Out of the Tab order: the row's ArrowRight and ArrowLeft fold it.
                        tabIndex={-1}
                        aria-expanded={!closed}
                        aria-label={`${closed ? 'Expand' : 'Collapse'} ${span.name}`}
                        onClick={() => toggleFold(span.id)}
                      >
                        <Caret size={14} />
                      </button>
                    )}
                    {fullscreen ? (
                      <button
                        type="button"
                        className="pick"
                        data-span={span.id}
                        tabIndex={span.id === tabId ? 0 : -1}
                        aria-pressed={span.id === active?.id}
                        aria-label={`${span.name}, ${elapsed(span.durationMs)}, ${span.status}${foldState}`}
                        onKeyDown={(e) => onRowKey(e, index)}
                        onClick={(e) => {
                          recordControl('inspect')
                          select(span.id)
                          setFocusId(span.id)
                          // From the keyboard (Enter or Space), focus goes into the inspector, which can sit
                          // above the rows; Escape brings it back.
                          if (e.detail === 0) {
                            focusInspector()
                          }
                        }}
                      >
                        {operation}
                      </button>
                    ) : (
                      <span className="pick">
                        {operation}
                        <span className="sr-only">
                          , {elapsed(span.durationMs)}, {span.status}
                        </span>
                      </span>
                    )}
                  </div>
                  <div className="track" aria-hidden="true">
                    {bar ? (
                      <div
                        className="bar"
                        data-label={inside ? 'inside' : bar.left < 50 ? 'after' : 'before'}
                        data-start={bar.startsEarlier}
                        data-end={bar.endsLater}
                        style={{
                          left: `min(${bar.left}%, 100% - var(--marker))`,
                          width: `max(${bar.width}%, var(--marker))`
                        }}
                      >
                        <span>
                          {bar.startsEarlier && '‹ '}
                          {label}
                          {bar.endsLater && ' ›'}
                        </span>
                      </div>
                    ) : (
                      <small>Outside zoom · {label}</small>
                    )}
                  </div>
                </div>
              )
            })}
            {!shown.length && (
              <p className="empty" aria-live="polite">
                No spans match your search.
              </p>
            )}
          </div>
          {active && (
            <Inspector
              key={active.id}
              app={app}
              fields={fields}
              workerUrl={
                showLink && fields['cloudflare.handler_type']
                  ? workerMetricsUrl(target, fields['cloudflare.script_name'] ?? active.service)
                  : undefined
              }
              span={active}
              style={spanStyle(active, executions.get(active.id))}
              trace={trace}
              start={start}
              onNavigate={navigate}
              zoom={
                active.id === zoomId
                  ? {
                      zoomed: true,
                      toggle: () => {
                        recordControl('reset_zoom')
                        setZoom(undefined)
                      }
                    }
                  : active.durationMs > 0 && active.durationMs < duration
                    ? {
                        zoomed: false,
                        toggle: () => {
                          recordControl('zoom')
                          setZoom(active.id)
                        }
                      }
                    : undefined
              }
              close={() => closeInspector(active.id)}
              leave={() => leaveInspector(active.id)}
            />
          )}
        </div>
      </div>
      {((!fullscreen && canExpand) || paged || showLink) && (
        <footer className="trace-actions">
          {!fullscreen && canExpand && (
            <button type="button" onClick={openTrace}>
              <ArrowsOutSimpleIcon size={15} />
              View full trace
            </button>
          )}
          {paged && (
            <button
              type="button"
              ref={nextSpans}
              onClick={() => {
                recordControl('next_spans')
                setPage(inline.nextPage)
              }}
            >
              {inline.nextPage === 0 ? 'First spans' : 'Next spans'}
            </button>
          )}
          {showLink && <DashboardLink key={dashboard} app={app} url={dashboard} />}
        </footer>
      )}
    </section>
  )
}

mountMcpApp({
  name: 'Workers trace',
  output: traceOutput,
  displayModes: ['inline', 'fullscreen'],
  copy: { pending: 'Loading trace' },
  renderError: (text, retry) => (
    <ShortState
      state="error"
      title="Couldn’t load the trace"
      live="alert"
      tone="danger"
      body={text || 'Check the account and trace ID in the conversation.'}
      action={retry ? { label: 'Try again', onClick: retry } : undefined}
    />
  ),
  subject: (_, input) => (typeof input?.trace_id === 'string' ? input.trace_id : undefined),
  render: (trace, { app }, meta) => (
    <Waterfall
      key={trace.traceId}
      trace={trace}
      app={app}
      executions={spanExecutions(trace.spans, meta?.[TRACE_EXECUTIONS_META])}
      target={meta?.[TRACE_DASHBOARD_META]}
      details={traceDetails(meta?.[TRACE_DETAILS_META])}
    />
  )
})
