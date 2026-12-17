import { CloudflareLogo } from '@cloudflare/kumo'
import {
  ArrowBendLeftUpIcon,
  ArrowSquareOutIcon,
  CaretRightIcon,
  CheckIcon,
  CopyIcon,
  MagnifyingGlassIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
  WarningCircleIcon,
  XIcon
} from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import type { CSSProperties, KeyboardEvent } from 'react'
import { copyText } from '../../mcp-apps/app-shell/clipboard'
import type { MountedApp } from '../../mcp-apps/app-shell/mount'
import { useRecordControl } from '../../mcp-apps/app-shell/record-control'
import { WorkerIcon } from '../../mcp-apps/app-shell/worker-icon'
import type { TraceSpan, WorkersTrace } from '../contract'
import { inspectorStatus } from '../inspector'
import type { SpanFields } from '../inspector'
import type { WorkersTraceControl } from '../usage-controls'
import { elapsed } from './timeline'

function Copy({
  label,
  value,
  caption,
  control
}: {
  label: string
  value: string
  caption?: string
  control: Extract<WorkersTraceControl, `copy_${string}`>
}) {
  const recordControl = useRecordControl<WorkersTraceControl>()
  const [state, setState] = useState<'copied' | 'failed'>()
  useEffect(() => {
    if (!state) {
      return
    }
    const timer = setTimeout(() => setState(undefined), 2500)
    return () => clearTimeout(timer)
  }, [state])
  async function copy() {
    recordControl(control)
    try {
      setState((await copyText(value)) ? 'copied' : 'failed')
    } catch {
      setState('failed')
    }
  }
  const Icon = state === 'copied' ? CheckIcon : state === 'failed' ? WarningCircleIcon : CopyIcon
  const message =
    state === 'copied'
      ? 'Copied'
      : state === 'failed'
        ? 'Copy failed. Select the text to copy manually.'
        : ''
  return (
    <>
      <button
        className={caption ? 'inspector-action' : 'copy-value'}
        type="button"
        aria-label={label}
        title={message || label}
        onClick={() => void copy()}
      >
        <Icon size={15} />
        {caption && (state === 'copied' ? 'Copied' : caption)}
      </button>
      {state && (
        <output className={state === 'failed' ? 'copy-failed' : 'sr-only'}>{message}</output>
      )}
    </>
  )
}

function Identifier({ label, value }: { label: string; value?: string }) {
  if (!value) {
    return null
  }
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <code>{value}</code>
        <Copy control="copy_id" label={'Copy ' + label} value={value} />
      </dd>
    </div>
  )
}

function Attributes({ fields }: { fields: SpanFields }) {
  const recordControl = useRecordControl<WorkersTraceControl>()
  const [query, setQuery] = useState('')
  const filter = query.trim().toLowerCase()
  const matches = Object.entries(fields).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.toLowerCase().includes(filter) || String(value).toLowerCase().includes(filter))
  )
  return (
    <section className="attributes" aria-label="Span attributes">
      <div className="field-search">
        <label className="search">
          <MagnifyingGlassIcon size={16} />
          <input
            aria-label="Search fields"
            placeholder="Search fields…"
            value={query}
            onChange={(e) => {
              if (!query && e.target.value) {
                recordControl('search_fields')
              }
              setQuery(e.target.value)
            }}
          />
        </label>
        <Copy
          control="copy_attributes"
          label="Copy attributes"
          caption="Copy attributes"
          value={JSON.stringify(fields, null, 2)}
        />
      </div>
      {matches.length ? (
        <dl>
          {matches.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>
                <code>{JSON.stringify(value)}</code>
                <Copy control="copy_field" label={'Copy ' + name} value={String(value)} />
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <output>No matching fields.</output>
      )}
    </section>
  )
}

interface InspectorProps extends MountedApp {
  span: TraceSpan
  fields: SpanFields
  workerUrl?: string
  style: CSSProperties
  trace: WorkersTrace
  start: number
  close: () => void
  /** Escape: back to the span's row. */
  leave: () => void
  onNavigate: (id: string) => void
  /** One button that stays in place while it switches between Zoom to span and Reset zoom, so it keeps focus. */
  zoom?: { zoomed: boolean; toggle: () => void }
}

export function Inspector({
  fields,
  workerUrl,
  app,
  span,
  style,
  trace,
  start,
  close,
  leave,
  onNavigate,
  zoom
}: InspectorProps) {
  const offset = span.startMs - start
  const parent = trace.spans.find((s) => s.id === span.parentId)
  const children = trace.spans.filter((s) => s.parentId === span.id)

  const status = inspectorStatus(span, fields)
  const handler = fields['cloudflare.handler_type']
  const worker = fields['cloudflare.script_name'] ?? span.service
  const cron = handler === 'scheduled' ? fields['faas.cron'] : undefined
  const operation = handler ? handler[0].toUpperCase() + handler.slice(1) : span.name
  const colo = fields['cloudflare.colo']
  const ray = fields['cloudflare.ray_id']
  const invocation = fields['faas.invocation_id']
  const hasFields = Object.values(fields).some((value) => value !== undefined)
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape anywhere in the inspector goes back to the span's row, as DNS records' inspector does.
    <aside
      aria-label="Span details"
      style={style}
      data-status={span.status}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          leave()
        }
      }}
    >
      <div className="details-name">
        {/* Where focus goes when the inspector opens from the keyboard, or shows another span. */}
        <h2 className="details-title" tabIndex={-1} data-insp-heading="">
          Span <code>{span.id}</code>
        </h2>
        <Copy control="copy_id" label="Copy Span ID" value={span.id} />
        <button type="button" aria-label="Close span details" onClick={close}>
          <XIcon size={16} />
        </button>
      </div>
      <div className="identity">
        <p>
          {handler ? 'Worker invocation' : 'Span'} ·{' '}
          <span className="status" data-status={status.tone}>
            {status.label}
          </span>
        </p>
        <div className="worker-name">
          {handler && <WorkerIcon size={18} className="worker-icon" />}
          <strong>{handler && worker ? worker : span.name}</strong>
          {workerUrl && <DashboardLink app={app} url={workerUrl} worker />}
        </div>
        {handler ? (
          <code>
            {operation}
            {cron && ' · ' + cron}
          </code>
        ) : (
          span.service && <code>{span.service}</code>
        )}
      </div>
      {(fields.wall_time_ms !== undefined ||
        fields.cpu_time_ms !== undefined ||
        colo ||
        ray ||
        invocation) && (
        <div className="invocation">
          <dl className="facts">
            {fields.wall_time_ms !== undefined && (
              <div>
                <dt>Wall time</dt>
                <dd>{elapsed(fields.wall_time_ms)}</dd>
              </div>
            )}
            {fields.cpu_time_ms !== undefined && (
              <div>
                <dt>CPU time</dt>
                <dd>{elapsed(fields.cpu_time_ms)}</dd>
              </div>
            )}
            {colo && (
              <div>
                <dt>{handler ? 'Worker at' : 'Location'}</dt>
                <dd>{colo}</dd>
              </div>
            )}
          </dl>
          <dl className="identifiers">
            <Identifier label="Ray ID" value={ray} />
            <Identifier label="Invocation ID" value={invocation} />
          </dl>
        </div>
      )}
      <div className="timing">
        <dl>
          <div>
            <dt>Duration</dt>
            <dd>{elapsed(span.durationMs)}</dd>
          </div>
          <div>
            <dt>Start offset</dt>
            <dd>+{elapsed(offset)}</dd>
          </div>
          <div>
            <dt>End offset</dt>
            <dd>+{elapsed(offset + span.durationMs)}</dd>
          </div>
        </dl>
        {zoom && (
          <button type="button" onClick={zoom.toggle}>
            {zoom.zoomed ? (
              <>
                <MagnifyingGlassMinusIcon size={15} />
                Reset zoom
              </>
            ) : (
              <>
                <MagnifyingGlassPlusIcon size={15} />
                Zoom to span
              </>
            )}
          </button>
        )}
      </div>
      {(parent || children.length > 0) && (
        <div className="relations">
          {parent && (
            <button type="button" onClick={() => onNavigate(parent.id)}>
              <ArrowBendLeftUpIcon size={15} />
              Parent <code>{parent.name}</code>
            </button>
          )}
          {children.length > 0 && <h3>Child spans</h3>}
          {children.map((child) => (
            <button type="button" key={child.id} onClick={() => onNavigate(child.id)}>
              <code>{child.name}</code>
              {child.status === 'error' && <WarningCircleIcon aria-label="error" size={15} />}
              <span>{elapsed(child.durationMs)}</span>
              <CaretRightIcon size={13} />
            </button>
          ))}
        </div>
      )}

      <dl className="identifiers trace-identifiers">
        <Identifier label="Parent ID" value={span.parentId} />
        <Identifier label="Trace ID" value={trace.traceId} />
      </dl>
      {hasFields && <Attributes fields={fields} />}
    </aside>
  )
}

export function DashboardLink({
  app,
  url,
  worker
}: MountedApp & { url: string; worker?: boolean }) {
  const [failed, setFailed] = useState(false)
  async function open() {
    try {
      const result = await app.openLink({ url }, { timeout: 5000 })
      setFailed(Boolean(result.isError))
    } catch {
      setFailed(true)
    }
  }
  return (
    <>
      <button
        type="button"
        className={worker ? 'inspector-action' : 'open-dashboard'}
        onClick={() => void open()}
      >
        {worker ? (
          <>
            Open Worker <ArrowSquareOutIcon size={14} />
          </>
        ) : (
          <>
            <CloudflareLogo
              variant="glyph"
              color="white"
              aria-hidden="true"
              className="cloud-mark"
            />
            Open in Cloudflare
          </>
        )}
      </button>
      {failed && <span role="alert">Couldn’t open the dashboard. Try again.</span>}
    </>
  )
}
