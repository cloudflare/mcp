import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { CaretDownIcon, CornersOutIcon } from '@phosphor-icons/react'
import { WorkerIcon } from '../../mcp-apps/app-shell/worker-icon'
import { CountBadge, GapIcon, OpenInCloudflare, StatusPill } from './badges'
import { formatBadgeCount, formatDeployedOn } from './model'
import { WIRE_INSET } from './wires'
import type { CompactItem, CompactWorkerModel, DeploymentSummary } from './model'
import type { HostBridge } from './Diagram'
import { expandControl, useDiagramControl } from './controls'

/*
 * Inline card drawn as the dashboard's Worker flow diagram (Stratus ServiceArchitecture):
 * traffic in → the Worker → bindings, with the dashboard's node shells and connectors.
 * Nodes are pictures, not controls: only the disclosures and the two card actions are interactive.
 */

/** Prefer breaks at identifier boundaries. Long unbroken segments can still wrap in CSS. */
export function BreakableText({ text }: { text: string }) {
  return text.split(/(?<=[./_-])/).map((part, index) => (
    <Fragment key={index}>
      {index > 0 ? <wbr /> : null}
      {part}
    </Fragment>
  ))
}

export function BindingPair({ item }: { item: CompactItem }) {
  return (
    <span className="wd-b-pair">
      <span className="wd-b-name">
        <BreakableText text={item.bindingName ?? ''} />
      </span>
      <span className="wd-b-target-cell">
        <span className="wd-b-arrow" aria-hidden="true">
          →
        </span>
        <span className={item.unresolvedName ? 'wd-b-target wd-mono' : 'wd-b-target'}>
          <BreakableText text={item.primaryText} />
        </span>
        {item.unresolvedName ? <span className="wd-b-unk">name unread</span> : null}
      </span>
    </span>
  )
}

/**
 * The deployment as one line, "Deployed 7a77735e · Dec 11", when one version takes all traffic:
 * a split bar at 100% says nothing. A split deployment keeps its bar.
 */
export function DeployedLine({ deployment }: { deployment: DeploymentSummary }) {
  return (
    <span className="wd-deployed" data-deployed="">
      <span className="wd-muted">Deployed</span>{' '}
      <span className="wd-mono">{deployment.versions[0]?.shortId}</span>
      <span className="wd-muted"> · {formatDeployedOn(deployment.createdOn)}</span>
    </span>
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
  const record = useDiagramControl()
  return (
    <button
      type="button"
      className="wd-disc-btn wd-fl-disc"
      data-disclosure={id}
      aria-expanded={open}
      aria-label={open ? undefined : ariaLabel}
      onClick={() => {
        const control = expandControl(id)
        if (!open && control) {
          record(control)
        }
        onToggle()
      }}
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

// ── Connectors ───────────────────────────────────────────────────────────────

type Edge = { from: string; to: string; side: 'down' | 'right'; empty?: boolean }
type Wire = { id: string; d: string; arrow: string; empty: boolean }

// Leave a straight run into the arrowhead in a 26px gutter with two 5px insets.
const R = 3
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
      const y2 = b.top - WIRE_INSET
      wires.push({
        id: `${e.from}-${e.to}`,
        empty: Boolean(e.empty),
        d: elbowDown(x1, a.bottom + WIRE_INSET, x2, y2, ((busY.get(e.to) ?? a.bottom) + b.top) / 2),
        arrow: `M${snap(x2 - 3.5)} ${snap(y2 - 6)}L${snap(x2)} ${snap(y2)}L${snap(x2 + 3.5)} ${snap(y2 - 6)}`
      })
    } else {
      const x2 = b.left - WIRE_INSET
      wires.push({
        id: `${e.from}-${e.to}`,
        empty: Boolean(e.empty),
        d: elbowRight(a.right + WIRE_INSET, a.my, x2, b.my),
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
      {/*
       * One path per style: a stroke is painted once, so wires that share a segment don't draw it
       * darker in the host's translucent line colour. Converging edges share one arrowhead; it
       * dims only when every edge into it is empty.
       */}
      {[false, true].map((empty) => {
        const d = [
          ...state.wires.filter((w) => w.empty === empty).map((w) => w.d),
          ...Array.from(new Set(state.wires.map((w) => w.arrow))).filter(
            (arrow) => state.wires.every((o) => o.arrow !== arrow || o.empty) === empty
          )
        ].join('')
        return d ? (
          <path
            key={String(empty)}
            d={d}
            className="wd-fl-wire"
            data-empty={empty ? '' : undefined}
          />
        ) : null
      })}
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
    // Before the first paint, so the narrow layout never flashes the wide one's fixed columns.
    setNarrow(el.getBoundingClientRect().width < below)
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
  const urlRowCount = devItems.length + domainItems.length + routeItems.length + previews.length
  // The badge is the full map's Domains count: workers.dev once (with its preview URLs) when on,
  // every custom domain and route. A workers.dev row that's Off is listed but not counted.
  const urlCount = traffic.totalEntryPoints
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
      ? (traffic.incomingWorkersCoverageNote ?? 'Calling Workers: not fully read')
      : null,
    traffic.incomingQueuesIncomplete
      ? (traffic.incomingQueuesCoverageNote ?? 'Queues: not fully read')
      : null,
    traffic.schedulesIncomplete ? (traffic.schedulesCoverageNote ?? 'Crons: not fully read') : null
  ].filter((x): x is string => Boolean(x))

  // Nothing configured and nothing unread: the card says nothing, rather than "no triggers".
  const hasTriggers = triggerKinds.length > 0 || triggerGaps.length > 0
  // With triggers and no URL, the card leaves URLs out; with neither, it says no URL reaches it.
  const showUrls = narrow || urlRowCount > 0 || urlsIncomplete || !hasTriggers

  const visibleBindings = bindOpen ? bindings.items : bindings.inlineItems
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
            <BreakableText text={item.primaryText} />
          </span>
          <StatusPill state={item.status ?? 'unknown'} onLabel="On" offLabel="Off" />
        </li>
      ))}
      {shownRoutes.map((item) => (
        <li key={item.id} className="wd-fs-row-flat wd-fl-row">
          <span className="wd-fs-val wd-mono wd-fl-route">
            <BreakableText text={item.primaryText} />
          </span>
          <span className="wd-fl-tag">Route</span>
        </li>
      ))}
      {urlsOpen
        ? previews.map((p) => (
            <li key={p.url} className="wd-fs-row-flat wd-fl-row">
              <span className="wd-fs-val wd-mono">
                <BreakableText text={p.hostPath} />
              </span>
              <span className="wd-fl-tag">Preview</span>
            </li>
          ))
        : null}
      {urlRowCount === 0 && !urlsIncomplete ? (
        <li className="wd-fs-empty">No URL reaches this Worker</li>
      ) : null}
      {traffic.workersDevIncomplete ? (
        <li className="wd-fs-empty wd-warn-inline">
          {traffic.workersDevCoverageNote ?? 'workers.dev: not fully read'}
        </li>
      ) : null}
      {traffic.customDomainsIncomplete ? (
        <li className="wd-fs-empty wd-warn-inline">
          {traffic.customDomainsCoverageNote ?? 'Custom domains: not fully read'}
        </li>
      ) : null}
      {traffic.routesIncomplete ? (
        <li className="wd-fs-empty wd-warn-inline">
          {traffic.routesCoverageNote ?? 'Routes: not fully read'}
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
            <span
              className={kind === 'schedule' ? 'wd-fs-val wd-mono' : 'wd-fs-val'}
              title={item.primaryText}
            >
              {item.primaryText}
            </span>
          </li>
        ))
      )}
      {triggerGaps.map((g) => (
        <li key={g} className="wd-fs-empty wd-warn-inline">
          {g}
        </li>
      ))}
    </ul>
  )

  const urlsNode = showUrls ? (
    <div
      className="wd-fs-shell wd-fl-node"
      data-fl="urls"
      data-incomplete={urlsIncomplete ? '' : undefined}
    >
      <NodeHead
        label={narrow ? 'Traffic in' : 'Domains & routes'}
        count={{
          text: formatBadgeCount(urlCount, urlsIncomplete),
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
        {narrow && hasTriggers ? (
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
  ) : null

  const triggersNode =
    narrow || !hasTriggers ? null : (
      <div
        className="wd-fs-shell wd-fl-node"
        data-fl="triggers"
        data-incomplete={trigIncomplete ? '' : undefined}
      >
        <NodeHead
          label="Triggers"
          count={{
            text: formatBadgeCount(triggerItems.length, trigIncomplete),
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
          <WorkerIcon className="wd-code-ico" />
          <span className="wd-service-name" title={model.workerName}>
            {model.workerName}
          </span>
        </div>
        <div className="wd-service-sec wd-fl-obs">
          <span className="wd-kv-row">
            <span>Logs</span>
            <StatusPill state={observability.logs} onLabel="On" offLabel="Off" />
          </span>
          <span className="wd-kv-row">
            <span>Traces</span>
            <StatusPill state={observability.traces} onLabel="On" offLabel="Off" />
          </span>
        </div>
        <div className="wd-service-sec">
          {deployment && !deployment.isGradual ? (
            <DeployedLine deployment={deployment} />
          ) : deployment ? (
            <>
              <div className="wd-deploy-top">
                <span className="wd-sec-label">Deployment</span>
                <span className="wd-rollout-label">Gradual {deployment.splitLabel}</span>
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
          <span className="wd-fs-val" title={item.primaryText}>
            {item.primaryText}
          </span>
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
            {bindings.incomplete ? bindings.coverageNote : 'No bindings'}
          </p>
        ) : (
          <ul className="wd-fs-list wd-fl-binds" aria-label="Configured bindings">
            {visibleBindings.map((item) => (
              <li key={item.id} className="wd-fl-brow">
                <span className="wd-fl-btype">{item.typeShort}</span>
                <BindingPair item={item} />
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
            {!bindOpen ? <span className="wd-fl-more-sum">{bindings.overflowSummary}</span> : null}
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
        { from: 'urls', to: 'worker', side: 'down', empty: urlRowCount === 0 && !urlsIncomplete },
        ...(hasTriggers ? [{ from: 'triggers', to: 'worker', side: 'down' as const }] : []),
        {
          from: 'worker',
          to: 'bindings',
          side: 'right',
          empty: bindings.count === 0 && !bindings.incomplete
        },
        ...(hasOutputs ? [{ from: 'worker', to: 'outputs', side: 'down' as const }] : [])
      ]

  // A host can size the inline frame to the whole diagram, so its height doesn't tell
  // us how much of the card fits on a phone. Keep visual and tab order together.
  const actionsFirst = host.canFullscreen && window.matchMedia('(pointer: coarse)').matches
  const Bar = actionsFirst ? 'header' : 'footer'
  // The bar holds only the two actions: with neither, there is no bar.
  const actions = (host.canFullscreen || host.canOpenLinks) && (
    <Bar className="wd-footer">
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
        {host.canOpenLinks ? (
          <OpenInCloudflare
            workerName={model.workerName}
            onOpen={() => void host.openLink(model.workerUrls.overview).catch(() => undefined)}
          />
        ) : null}
      </div>
    </Bar>
  )

  return (
    <section
      ref={rootRef}
      className="wd wd-fl-card"
      data-display="inline"
      data-incomplete={coverage.hasGaps ? '' : undefined}
      data-gap-tone={coverage.tone ?? undefined}
      aria-label={`Worker architecture: ${model.workerName}`}
    >
      {actionsFirst && actions}
      <div className="wd-layer">
        {coverage.hasGaps ? (
          <div className="wd-warn-block wd-fl-warn" data-coverage-banner="">
            <div className="wd-warn-row">
              <GapIcon tone={coverage.tone} className="wd-warn-ico" />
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
      </div>

      {!actionsFirst && actions}
    </section>
  )
}
