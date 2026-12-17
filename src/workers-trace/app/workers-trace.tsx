import { ChartPalette } from '@cloudflare/kumo'
import type { CSSProperties, PointerEvent } from 'react'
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
import { mountMcpApp } from '../../mcp-apps/app-shell/mount'
import type { MountedApp } from '../../mcp-apps/app-shell/mount'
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
import {
  elapsed,
  revealSpan,
  inlineSpanPage,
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

function OperationIcon({ span, fields }: { span: Span; fields?: SpanFields }) {
  if (/^(fetch|GET|POST|PUT|PATCH|DELETE)\b/.test(span.name)) {
    return <span className="http">HTTP</span>
  }
  if (span.name.startsWith('durable_object')) {
    return <GlobeIcon size={17} className="durable" />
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
    return <WorkerIcon size={18} className="worker-icon" />
  }
  return <TextAlignCenterIcon size={17} className="document-icon" />
}

type BarStyle = CSSProperties & { '--bar': string }

function spanStyle(span: Span, group: number | null | undefined): BarStyle {
  if (span.status === 'error') {
    return { '--bar': 'var(--color-kumo-danger)' }
  }
  if (group === null || group === undefined) {
    return {
      '--bar': span.parentId ? 'var(--color-kumo-brand)' : 'var(--color-orange-500, #f6821f)'
    }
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
  const [waiting, wait] = useState(false)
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
    setSearch('')
    select(id)
    fold(revealSpan(spans, folded, id))
  }
  const parents = new Set(spans.map((span) => span.parentId))
  const errors = spans.filter((span) => span.status === 'error').length
  const spanLabel = fullscreen
    ? `${spans.length} ${spans.length === 1 ? 'span' : 'spans'}`
    : inline.label
  const paged = !fullscreen && !canExpand && inline.rows.length < spans.length
  async function openTrace() {
    if (waiting) {
      return
    }
    fold(new Set())
    select(spans[0].id)
    wait(true)
    try {
      const answer = await app.requestDisplayMode({ mode: 'fullscreen' }, { timeout: 3000 })
      if (answer.mode === 'fullscreen') {
        return
      }
    } catch {
      // A host can advertise fullscreen but decline or time out.
    } finally {
      wait(false)
    }
    setRefused(true)
  }

  return (
    <section className="waterfall" aria-label="Trace waterfall">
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
                  <WarningCircleIcon size={14} weight="fill" />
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
        <div className="workspace">
          <div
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
                    type="search"
                    placeholder="Search spans, services or IDs"
                    aria-label="Search spans"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </label>
                {zoomed && (
                  <button type="button" onClick={() => setZoom(undefined)}>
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
            {shown.map((span) => {
              const closed = folded.has(span.id)
              const Caret = closed ? CaretRightIcon : CaretDownIcon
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
                    {fullscreen && !query && parents.has(span.id) && (
                      <button
                        type="button"
                        className="fold"
                        aria-expanded={!closed}
                        aria-label={`${closed ? 'Expand' : 'Collapse'} ${span.name}`}
                        onClick={() => {
                          const next = new Set(folded)
                          if (closed) {
                            next.delete(span.id)
                          } else {
                            next.add(span.id)
                          }
                          fold(next)
                        }}
                      >
                        <Caret size={14} />
                      </button>
                    )}
                    {fullscreen ? (
                      <button
                        type="button"
                        className="pick"
                        aria-pressed={span.id === active?.id}
                        aria-label={`${span.name}, ${elapsed(span.durationMs)}, ${span.status}`}
                        onClick={() => select(span.id)}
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
                active.durationMs > 0 && active.durationMs < duration && active.id !== zoomId
                  ? () => setZoom(active.id)
                  : undefined
              }
              close={() => select(null)}
            />
          )}
        </div>
      </div>
      {((!fullscreen && canExpand) || paged || showLink) && (
        <footer className="trace-actions">
          {!fullscreen && canExpand && (
            <button type="button" disabled={waiting} onClick={() => void openTrace()}>
              <ArrowsOutSimpleIcon size={15} />
              View full trace
            </button>
          )}
          {paged && (
            <button type="button" onClick={() => setPage(inline.nextPage)}>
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
