import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CodeIcon,
  CornersOutIcon,
  WarningCircleIcon
} from '@phosphor-icons/react'
import { Badge, CloudflareLogo } from '@cloudflare/kumo'
import type { CompactItem, CompactWorkerModel } from './model'
import type { HostBridge } from './Diagram'

/*
 * Inline card drawn as the dashboard's Worker flow diagram (Stratus ServiceArchitecture):
 * traffic in → the Worker → bindings, with the dashboard's node shells and connectors.
 * Nodes are pictures, not controls: only the disclosures and the two footer actions are interactive.
 */

type State = 'enabled' | 'disabled' | 'unknown'

function StatusBadge({ state }: { state: State }) {
  const variant = state === 'enabled' ? 'success' : state === 'unknown' ? 'warning' : 'neutral'
  const label = state === 'enabled' ? 'On' : state === 'unknown' ? 'Unknown' : 'Off'
  return (
    <Badge variant={variant} appearance="dot" className="wd-kumo-dot">
      {label}
    </Badge>
  )
}

function CountBadge({
  text,
  count,
  incomplete
}: {
  text: string
  count: number
  incomplete: boolean
}) {
  const variant = incomplete ? 'warning' : count > 0 ? 'secondary' : 'outline'
  return (
    <Badge variant={variant} className="wd-kumo-count" aria-hidden="true">
      {text}
    </Badge>
  )
}

function Host({ text }: { text: string }) {
  return (
    <>
      {text.split(/([./])/).map((part, idx) =>
        part === '.' || part === '/' ? (
          <Fragment key={idx}>
            {part}
            <wbr />
          </Fragment>
        ) : (
          <Fragment key={idx}>{part}</Fragment>
        )
      )}
    </>
  )
}

function Disclosure({
  id,
  open,
  label,
  ariaLabel,
  onToggle
}: {
  id: string
  open: boolean
  label: string
  ariaLabel?: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className="wd-disc-btn wd-fl-disc"
      data-disclosure={id}
      aria-expanded={open}
      aria-label={open ? undefined : ariaLabel}
      onClick={onToggle}
    >
      <span>{open ? 'Show less' : label}</span>
      <CaretDownIcon
        size={12}
        weight="bold"
        className="wd-disc-caret"
        data-open={open ? '' : undefined}
        aria-hidden="true"
      />
    </button>
  )
}

function NodeHead({
  label,
  count,
  children
}: {
  label: string
  count?: { text: string; n: number; incomplete: boolean }
  children?: React.ReactNode
}) {
  return (
    <div className="wd-fs-head wd-fl-head">
      <span className="wd-fs-title wd-fl-title">
        <span>{label}</span>
        {count ? (
          <CountBadge text={count.text} count={count.n} incomplete={count.incomplete} />
        ) : null}
      </span>
      {children}
    </div>
  )
}

const TRIGGER_KINDS = ['schedule', 'queue', 'serviceBinding', 'tail'] as const
const TRIGGER_LABEL: Record<(typeof TRIGGER_KINDS)[number], string> = {
  schedule: 'Cron',
  queue: 'Queue',
  serviceBinding: 'Worker',
  tail: 'Tail from'
}

const SHORT_TYPES = new Map([
  ['Svc', 'Service'],
  ['WF', 'Workflow'],
  ['Vec', 'Vectorize'],
  ['AE', 'Analytics Engine'],
  ['HD', 'Hyperdrive']
])

/** The overflow summary abbreviates types to fit a list row; the flow has room to name them. */
function spellOut(summary: string): string {
  return summary
    .split(' · ')
    .map((part) => {
      const m = /^(\d+ )?(.+)$/.exec(part)
      return m ? `${m[1] ?? ''}${SHORT_TYPES.get(m[2] ?? '') ?? m[2] ?? ''}` : part
    })
    .join(' · ')
}

// ── Connectors ───────────────────────────────────────────────────────────────

type Edge = { from: string; to: string; side: 'down' | 'right'; empty?: boolean }
type Wire = { id: string; d: string; arrow: string; empty: boolean }

const R = 6
const snap = (v: number) => Math.round(v * 2) / 2

function rect(root: HTMLElement, id: string) {
  const el = root.querySelector(`[data-fl="${id}"]`)
  if (!el) {
    return null
  }
  const o = root.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  const head = el.querySelector('[data-fl-anchor]')?.getBoundingClientRect() ?? r
  return {
    left: r.left - o.left,
    right: r.right - o.left,
    top: r.top - o.top,
    bottom: r.bottom - o.top,
    cx: (r.left + r.right) / 2 - o.left,
    my: (head.top + head.bottom) / 2 - o.top
  }
}

/** Down from (x1, y1), across at yTurn, down into (x2, y2): the dashboard's rounded elbow. */
function elbowDown(x1: number, y1: number, x2: number, y2: number, yTurn: number): string {
  if (Math.abs(x1 - x2) < 1.5) {
    return `M${snap(x1)} ${snap(y1)}V${snap(y2)}`
  }
  const dx = Math.sign(x2 - x1)
  const r = Math.min(R, Math.abs(x2 - x1) / 2, yTurn - y1, y2 - yTurn)
  return [
    `M${snap(x1)} ${snap(y1)}`,
    `V${snap(yTurn - r)}`,
    `Q${snap(x1)} ${snap(yTurn)} ${snap(x1 + dx * r)} ${snap(yTurn)}`,
    `H${snap(x2 - dx * r)}`,
    `Q${snap(x2)} ${snap(yTurn)} ${snap(x2)} ${snap(yTurn + r)}`,
    `V${snap(y2)}`
  ].join('')
}

function elbowRight(x1: number, y1: number, x2: number, y2: number): string {
  if (Math.abs(y1 - y2) < 1.5) {
    return `M${snap(x1)} ${snap(y1)}H${snap(x2)}`
  }
  const xTurn = (x1 + x2) / 2
  const dy = Math.sign(y2 - y1)
  const r = Math.min(R, Math.abs(y2 - y1) / 2, (x2 - x1) / 2)
  return [
    `M${snap(x1)} ${snap(y1)}`,
    `H${snap(xTurn - r)}`,
    `Q${snap(xTurn)} ${snap(y1)} ${snap(xTurn)} ${snap(y1 + dy * r)}`,
    `V${snap(y2 - dy * r)}`,
    `Q${snap(xTurn)} ${snap(y2)} ${snap(xTurn + r)} ${snap(y2)}`,
    `H${snap(x2)}`
  ].join('')
}

function computeWires(root: HTMLElement, edges: ReadonlyArray<Edge>): Array<Wire> {
  const wires: Array<Wire> = []
  // Edges converging on one node share one horizontal bus, as in the dashboard.
  const busY = new Map<string, number>()
  for (const e of edges) {
    const a = rect(root, e.from)
    if (e.side === 'down' && a) {
      busY.set(e.to, Math.max(busY.get(e.to) ?? 0, a.bottom))
    }
  }
  for (const e of edges) {
    const a = rect(root, e.from)
    const b = rect(root, e.to)
    if (!a || !b) {
      continue
    }
    if (e.side === 'down') {
      const x1 = a.cx
      const x2 = Math.min(Math.max(b.cx, b.left + 24), b.right - 24)
      const y2 = b.top - 2
      wires.push({
        id: `${e.from}-${e.to}`,
        empty: Boolean(e.empty),
        d: elbowDown(x1, a.bottom, x2, y2, ((busY.get(e.to) ?? a.bottom) + b.top) / 2),
        arrow: `M${snap(x2 - 3.5)} ${snap(y2 - 6)}L${snap(x2)} ${snap(y2)}L${snap(x2 + 3.5)} ${snap(y2 - 6)}`
      })
    } else {
      const x2 = b.left - 2
      wires.push({
        id: `${e.from}-${e.to}`,
        empty: Boolean(e.empty),
        d: elbowRight(a.right, a.my, x2, b.my),
        arrow: `M${snap(x2 - 6)} ${snap(b.my - 3.5)}L${snap(x2)} ${snap(b.my)}L${snap(x2 - 6)} ${snap(b.my + 3.5)}`
      })
    }
  }
  return wires
}

function FlowWires({ edges, depKey }: { edges: ReadonlyArray<Edge>; depKey: string }) {
  const ref = useRef<SVGSVGElement>(null)
  const [state, setState] = useState<{ wires: Array<Wire>; w: number; h: number }>({
    wires: [],
    w: 0,
    h: 0
  })
  const edgeKey = edges.map((e) => `${e.from}>${e.to}:${e.side}`).join('|')
  useLayoutEffect(() => {
    const root = ref.current?.parentElement
    if (!root) {
      return
    }
    let raf = 0
    const run = () => {
      const o = root.getBoundingClientRect()
      setState({ wires: computeWires(root, edges), w: Math.ceil(o.width), h: Math.ceil(o.height) })
    }
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(run)
    }
    run()
    const ro = new ResizeObserver(schedule)
    ro.observe(root)
    root.querySelectorAll('[data-fl]').forEach((el) => ro.observe(el))
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
    // edges are described by edgeKey
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- edgeKey is the stable identity of edges
  }, [edgeKey, depKey])
  return (
    <svg
      ref={ref}
      className="wd-fl-wires"
      width={state.w}
      height={state.h}
      viewBox={`0 0 ${state.w || 1} ${state.h || 1}`}
      aria-hidden="true"
    >
      {state.wires.map((w) => (
        <path key={w.id} d={w.d} className="wd-fl-wire" data-empty={w.empty ? '' : undefined} />
      ))}
      {/* Converging edges share one arrowhead; it dims only when every edge into it is empty. */}
      {Array.from(new Set(state.wires.map((w) => w.arrow))).map((arrow) => (
        <path
          key={arrow}
          d={arrow}
          className="wd-fl-wire"
          data-empty={state.wires.every((o) => o.arrow !== arrow || o.empty) ? '' : undefined}
        />
      ))}
    </svg>
  )
}

function useNarrow(ref: React.RefObject<HTMLElement | null>, below: number): boolean {
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) {
      return
    }
    const ro = new ResizeObserver(([entry]) => {
      if (entry) {
        setNarrow(entry.contentRect.width < below)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, below])
  return narrow
}

// ── The card ────────────────────────────────────────────────────────────────

export function InlineFlow({ model, host }: { model: CompactWorkerModel; host: HostBridge }) {
  const rootRef = useRef<HTMLElement>(null)
  const narrow = useNarrow(rootRef, 440)
  const [urlsOpen, setUrlsOpen] = useState(false)
  const [trigOpen, setTrigOpen] = useState(false)
  const [bindOpen, setBindOpen] = useState(false)
  const [covOpen, setCovOpen] = useState(false)

  const { traffic, observability, deployment, bindings, outputs, coverage } = model

  const devItems = model.inputs[0].items.filter((i) => i.kind === 'workersDev')
  const domainItems = [
    ...traffic.customDomains.filter((i) => i.status !== 'disabled'),
    ...traffic.customDomains.filter((i) => i.status === 'disabled')
  ]
  const routeItems = traffic.routes
  const previews = deployment?.previews ?? []
  const shownDomains = urlsOpen ? domainItems : domainItems.slice(0, 2)
  const shownRoutes = urlsOpen ? routeItems : routeItems.slice(0, 1)
  const urlCount = devItems.length + domainItems.length + routeItems.length + previews.length
  const hiddenUrls =
    domainItems.length -
    shownDomains.length +
    (routeItems.length - shownRoutes.length) +
    previews.length
  const urlsIncomplete =
    traffic.workersDevIncomplete || traffic.customDomainsIncomplete || traffic.routesIncomplete

  const triggerItems: Array<CompactItem> = [
    ...traffic.schedules,
    ...traffic.incomingQueues,
    ...traffic.incomingWorkers
  ]
  const triggerKinds = TRIGGER_KINDS.flatMap((kind) => {
    const items = triggerItems.filter((i) => i.kind === kind)
    return items.length > 0 ? [{ kind, items }] : []
  })
  const hiddenTriggers = triggerKinds.reduce((n, k) => n + k.items.length - 1, 0)
  const trigIncomplete =
    traffic.incomingWorkersIncomplete ||
    traffic.incomingQueuesIncomplete ||
    traffic.schedulesIncomplete
  const triggerGaps = [
    traffic.incomingWorkersIncomplete
      ? `Calling Workers: ${traffic.incomingWorkersCoverageNote ?? 'not fully read'}`
      : null,
    traffic.incomingQueuesIncomplete ? 'Queues not fully read' : null,
    traffic.schedulesIncomplete ? 'Crons not fully read' : null
  ].filter((x): x is string => Boolean(x))

  const visibleBindings = bindOpen ? bindings.items : bindings.inlineItems
  const hasUnk = visibleBindings.some((b) => b.unresolvedName)
  const hasOutputs = outputs.count > 0 || outputs.incomplete

  // ── Nodes ──
  const urlRows = (
    <ul className="wd-fs-list" aria-label="URLs that reach this Worker">
      {[...devItems, ...shownDomains].map((item) => (
        <li key={item.id} className="wd-fs-row-flat wd-fl-row">
          <span
            className="wd-fs-val wd-mono wd-fl-host"
            data-off={item.status === 'disabled' ? '' : undefined}
          >
            <Host text={item.primaryText} />
          </span>
          <StatusBadge state={item.status ?? 'unknown'} />
        </li>
      ))}
      {shownRoutes.map((item) => (
        <li key={item.id} className="wd-fs-row-flat wd-fl-row">
          <span className="wd-fs-val wd-mono wd-fl-route">
            <Host text={item.primaryText} />
          </span>
          <span className="wd-fl-tag">Route</span>
        </li>
      ))}
      {urlsOpen
        ? previews.map((p) => (
            <li key={p.url} className="wd-fs-row-flat wd-fl-row">
              <span className="wd-fs-val wd-mono">
                <Host text={p.hostPath} />
              </span>
              <span className="wd-fl-tag">Preview</span>
            </li>
          ))
        : null}
      {urlCount === 0 && !urlsIncomplete ? (
        <li className="wd-fs-empty">No URL reaches this Worker</li>
      ) : null}
      {traffic.workersDevIncomplete ? (
        <li className="wd-fs-empty wd-warn-inline">workers.dev not read</li>
      ) : null}
      {traffic.customDomainsIncomplete ? (
        <li className="wd-fs-empty wd-warn-inline">Custom domains not fully read</li>
      ) : null}
      {traffic.routesIncomplete ? (
        <li className="wd-fs-empty wd-warn-inline">
          {traffic.routesCoverageNote ?? 'Routes not fully read'}
        </li>
      ) : null}
    </ul>
  )

  const triggerRows = (
    <ul className="wd-fs-list" aria-label="Triggers">
      {triggerKinds.flatMap(({ kind, items }) =>
        (trigOpen ? items : items.slice(0, 1)).map((item) => (
          <li key={item.id} className="wd-fs-row-flat wd-fl-row wd-fl-trow">
            <span className="wd-fl-tk">{TRIGGER_LABEL[kind]}</span>
            <span className={kind === 'schedule' ? 'wd-fs-val wd-mono' : 'wd-fs-val'}>
              {item.primaryText}
            </span>
          </li>
        ))
      )}
      {triggerKinds.length === 0 && triggerGaps.length === 0 ? (
        <li className="wd-fs-empty">No crons, queues or calling Workers</li>
      ) : null}
      {triggerGaps.map((g) => (
        <li key={g} className="wd-fs-empty wd-warn-inline">
          {g}
        </li>
      ))}
    </ul>
  )

  const urlsNode = (
    <div
      className="wd-fs-shell wd-fl-node"
      data-fl="urls"
      data-incomplete={urlsIncomplete ? '' : undefined}
    >
      <NodeHead
        label={narrow ? 'Traffic in' : 'Domains & routes'}
        count={{
          text: urlsIncomplete ? `${urlCount}+` : `${urlCount}`,
          n: urlCount,
          incomplete: urlsIncomplete
        }}
      >
        {hiddenUrls > 0 ? (
          <Disclosure
            id="urls"
            open={urlsOpen}
            label={`+${hiddenUrls}`}
            ariaLabel={`Show ${hiddenUrls} more domains and routes`}
            onToggle={() => setUrlsOpen((v) => !v)}
          />
        ) : null}
      </NodeHead>
      <div className="wd-fs-body">
        {urlRows}
        {narrow ? (
          <div className="wd-fl-sub">
            <div className="wd-fl-subhead">
              <span className="wd-sec-label">Triggers</span>
              {hiddenTriggers > 0 ? (
                <Disclosure
                  id="triggers"
                  open={trigOpen}
                  label={`+${hiddenTriggers}`}
                  ariaLabel={`Show ${hiddenTriggers} more triggers`}
                  onToggle={() => setTrigOpen((v) => !v)}
                />
              ) : null}
            </div>
            {triggerRows}
          </div>
        ) : null}
      </div>
    </div>
  )

  const triggersNode = narrow ? null : (
    <div
      className="wd-fs-shell wd-fl-node"
      data-fl="triggers"
      data-incomplete={trigIncomplete ? '' : undefined}
    >
      <NodeHead
        label="Triggers"
        count={{
          text: trigIncomplete ? `${triggerItems.length}+` : `${triggerItems.length}`,
          n: triggerItems.length,
          incomplete: trigIncomplete
        }}
      >
        {hiddenTriggers > 0 ? (
          <Disclosure
            id="triggers"
            open={trigOpen}
            label={`+${hiddenTriggers}`}
            ariaLabel={`Show ${hiddenTriggers} more triggers`}
            onToggle={() => setTrigOpen((v) => !v)}
          />
        ) : null}
      </NodeHead>
      <div className="wd-fs-body">{triggerRows}</div>
    </div>
  )

  const workerNode = (
    <div className="wd-service-shell wd-fl-node" data-fl="worker">
      <div className="wd-service-card">
        <div className="wd-service-head wd-fl-whead" data-fl-anchor="">
          <CodeIcon size={14} weight="bold" className="wd-code-ico" aria-hidden="true" />
          <span className="wd-service-name wd-fl-wname">{model.workerName}</span>
        </div>
        <div className="wd-service-sec wd-fl-obs">
          <span className="wd-kv-row">
            <span>Logs</span>
            <StatusBadge state={observability.logs} />
          </span>
          <span className="wd-kv-row">
            <span>Traces</span>
            <StatusBadge state={observability.traces} />
          </span>
        </div>
        <div className="wd-service-sec">
          {deployment ? (
            <>
              <div className="wd-deploy-top">
                <span className="wd-sec-label">Deployment</span>
                <span className={deployment.isGradual ? 'wd-rollout-label' : 'wd-muted wd-tabnum'}>
                  {deployment.isGradual ? `Gradual ${deployment.splitLabel}` : '100%'}
                </span>
              </div>
              <div className="wd-split-bar" aria-hidden="true">
                {deployment.versions.map((v, idx) => (
                  <span
                    key={v.id}
                    className={
                      idx === 0 ? 'wd-split-seg wd-split-primary' : 'wd-split-seg wd-split-alt'
                    }
                    style={{ width: `${Math.max(v.percentage, 6)}%` }}
                  />
                ))}
              </div>
              <div className="wd-ver-row">
                {deployment.versions.map((v, idx) => (
                  <span key={v.id} className="wd-ver-inline">
                    <span
                      className={
                        idx === 0 ? 'wd-ver-dot wd-ver-dot-primary' : 'wd-ver-dot wd-ver-dot-alt'
                      }
                    />
                    <span className="wd-mono">{v.shortId}</span>
                  </span>
                ))}
              </div>
            </>
          ) : (
            <span className="wd-warn-inline">Deployment not read</span>
          )}
        </div>
      </div>
    </div>
  )

  const outboundRows = (
    <ul className="wd-fs-list" aria-label="Tails and dead-letter queues">
      {outputs.items.map((item) => (
        <li key={item.id} className="wd-fs-row-flat wd-fl-row wd-fl-trow">
          <span className="wd-fl-tk">{item.typeShort}</span>
          <span className="wd-fs-val">{item.primaryText}</span>
        </li>
      ))}
      {outputs.incomplete ? (
        <li className="wd-fs-empty wd-warn-inline">{outputs.coverageNote ?? 'Not fully read'}</li>
      ) : null}
    </ul>
  )

  const bindingsNode = (
    <div
      className="wd-fs-shell wd-fl-node"
      data-fl="bindings"
      data-incomplete={bindings.incomplete ? '' : undefined}
    >
      <div data-fl-anchor="">
        <NodeHead
          label="Bindings"
          count={{ text: bindings.badgeText, n: bindings.count, incomplete: bindings.incomplete }}
        />
      </div>
      <div className="wd-fs-body">
        {bindings.items.length === 0 ? (
          <p className="wd-fs-empty">
            {bindings.incomplete
              ? `0 returned (${bindings.coverageNote}). Unread isn’t absence.`
              : 'None: env has no bindings yet'}
          </p>
        ) : (
          <ul className="wd-fs-list wd-fl-binds" aria-label="Configured bindings">
            {visibleBindings.map((item) => (
              <li key={item.id} className="wd-fl-brow">
                <span className="wd-fl-btype">{item.typeShort}</span>
                <span className="wd-mono wd-strong wd-fl-bname">{item.bindingName}</span>
                <ArrowRightIcon size={11} weight="bold" className="wd-muted" aria-hidden="true" />
                <span className="wd-fs-val">
                  <span className={item.unresolvedName ? 'wd-mono' : undefined}>
                    {item.primaryText}
                  </span>
                  {hasUnk && item.unresolvedName ? (
                    <span className="wd-fl-unk"> name unread</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        {bindings.overflowCount > 0 ? (
          <div className="wd-fl-more">
            <Disclosure
              id="bindings"
              open={bindOpen}
              label={`Show ${bindings.overflowCount} more`}
              onToggle={() => setBindOpen((v) => !v)}
            />
            {!bindOpen ? (
              <span className="wd-fl-more-sum">{spellOut(bindings.overflowSummary)}</span>
            ) : null}
          </div>
        ) : null}
        {narrow && hasOutputs ? (
          <div className="wd-fl-sub">
            <span className="wd-sec-label">Tails &amp; DLQ</span>
            {outboundRows}
          </div>
        ) : null}
      </div>
    </div>
  )

  const outputsNode =
    !narrow && hasOutputs ? (
      <div
        className="wd-fs-shell wd-fl-node"
        data-fl="outputs"
        data-incomplete={outputs.incomplete ? '' : undefined}
      >
        <NodeHead
          label="Tails & DLQ"
          count={{ text: outputs.badgeText, n: outputs.count, incomplete: outputs.incomplete }}
        />
        <div className="wd-fs-body">{outboundRows}</div>
      </div>
    ) : null

  const edges: Array<Edge> = narrow
    ? [
        { from: 'urls', to: 'worker', side: 'down' },
        { from: 'worker', to: 'bindings', side: 'down' }
      ]
    : [
        { from: 'urls', to: 'worker', side: 'down', empty: urlCount === 0 && !urlsIncomplete },
        {
          from: 'triggers',
          to: 'worker',
          side: 'down',
          empty: triggerItems.length === 0 && !trigIncomplete
        },
        {
          from: 'worker',
          to: 'bindings',
          side: 'right',
          empty: bindings.count === 0 && !bindings.incomplete
        },
        ...(hasOutputs ? [{ from: 'worker', to: 'outputs', side: 'down' as const }] : [])
      ]

  return (
    <section
      ref={rootRef}
      className="wd wd-fl-card"
      data-display="inline"
      data-incomplete={coverage.hasGaps ? '' : undefined}
      aria-label={`Worker architecture: ${model.workerName}`}
    >
      <header className="wd-head">
        <h1 className="wd-title">
          <CloudflareLogo variant="glyph" aria-hidden="true" className="wd-mark" />
          <span className="wd-titletext">{model.workerName}</span>
        </h1>
      </header>

      {coverage.hasGaps ? (
        <div className="wd-warn-block wd-fl-warn" data-coverage-banner="">
          <div className="wd-warn-row">
            <WarningCircleIcon size={13} weight="fill" className="wd-warn-ico" aria-hidden="true" />
            <span className="wd-warn-text" role="status">
              {coverage.bannerText}
            </span>
            <Disclosure
              id="coverage"
              open={covOpen}
              label="Details"
              onToggle={() => setCovOpen((v) => !v)}
            />
          </div>
          {covOpen ? (
            <div className="wd-cov-inline-wrap">
              <div className="wd-cov-list">
                {coverage.items.map((c) => (
                  <div
                    key={c.key}
                    className="wd-cov-row"
                    data-tone={c.isGap ? 'warn' : c.isUnsupported ? 'muted' : 'ok'}
                  >
                    <span className="wd-cov-label">{c.label}</span>
                    <span className="wd-cov-val">{c.summary}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="wd-fl" data-narrow={narrow ? '' : undefined}>
        <FlowWires
          edges={edges}
          depKey={`${model.requestId}:${urlsOpen}:${trigOpen}:${bindOpen}:${covOpen}`}
        />
        <div className="wd-fl-in">
          {urlsNode}
          {triggersNode}
        </div>
        <div className="wd-fl-mid">
          {workerNode}
          {outputsNode}
        </div>
        <div className="wd-fl-out">{bindingsNode}</div>
      </div>

      <footer className="wd-footer">
        <span className="wd-footer-note">
          <span className="wd-wide-only">{coverage.footerPrimary}</span>
          <span className="wd-narrow-only">{coverage.footerNarrow}</span>
        </span>
        <div className="wd-footer-acts">
          {host.canFullscreen ? (
            <button
              type="button"
              className="wd-btn wd-btn-ghost wd-tap-target"
              data-action="displayMode"
              onClick={() => void host.requestDisplayMode('fullscreen').catch(() => undefined)}
            >
              <CornersOutIcon size={12} weight="bold" aria-hidden="true" />
              Full map
            </button>
          ) : null}
          <button
            type="button"
            className="wd-btn wd-btn-primary wd-tap-target"
            data-action="openLink"
            aria-label={`Open ${model.workerName} in the Cloudflare dashboard`}
            onClick={() => void host.openLink(model.workerUrls.overview).catch(() => undefined)}
          >
            <ArrowSquareOutIcon size={12} weight="bold" aria-hidden="true" />
            Open in dashboard
          </button>
        </div>
      </footer>
    </section>
  )
}
