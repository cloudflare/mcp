import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CheckCircleIcon,
  CodeIcon,
  CornersInIcon,
  CornersOutIcon,
  GitForkIcon,
  PaperPlaneRightIcon,
  PlusIcon,
  SidebarSimpleIcon,
  WarningCircleIcon,
  XIcon
} from '@phosphor-icons/react'
import { Badge, CloudflareLogo } from '@cloudflare/kumo'
import { buildCompactModel, safeText } from './model'
import type {
  CompactItem,
  CompactWorkerModel,
  DraftSpec,
  GroundedAction,
  InputGroup
} from './model'
import type { WorkerDiagram } from '../contract'
import { FullscreenWires } from './wires'
import { InlineFlow } from './InlineFlow'

export interface HostBridge {
  readonly openLink: (url: string) => Promise<void>
  readonly sendMessage: (text: string) => Promise<void>
  readonly callWorkerDiagram: (
    accountId: string,
    scriptName: string
  ) => Promise<{ ok: boolean; text: string; diagram?: WorkerDiagram }>
  readonly updateModelContext: (text: string) => Promise<void>
  readonly requestDisplayMode: (mode: 'inline' | 'fullscreen') => Promise<void>
  readonly canFullscreen: boolean
  readonly canCallTools: boolean
}

type FullscreenSelection =
  | { kind: 'worker' }
  | { kind: 'group'; groupId: 'domains' | 'workers' | 'queues' | 'triggers'; itemId?: string }
  | { kind: 'bindings'; itemId?: string }
  | { kind: 'outputs'; itemId?: string }
  | { kind: 'coverage' }

type SidebarDraftState = {
  draft: DraftSpec
  status: 'preview' | 'sending' | 'sent' | 'error'
  errorText?: string
}

function formatShortDate(iso: string): string {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) {
      return iso
    }
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  } catch {
    return iso
  }
}

function BreakableHost({ text }: { text: string }) {
  const parts = text.split(/([./])/)
  return (
    <>
      {parts.map((part, idx) =>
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

function groupItemsBySection(
  items: ReadonlyArray<CompactItem>
): ReadonlyArray<[string, ReadonlyArray<CompactItem>]> {
  const map = new Map<string, Array<CompactItem>>()
  for (const item of items) {
    const list = map.get(item.subSection)
    if (list) {
      list.push(item)
    } else {
      map.set(item.subSection, [item])
    }
  }
  return Array.from(map.entries())
}

function KumoStatusBadge({
  state,
  onLabel = 'Enabled',
  offLabel = 'Disabled'
}: {
  state: 'enabled' | 'disabled' | 'unknown'
  onLabel?: string
  offLabel?: string
}) {
  const variant = state === 'enabled' ? 'success' : state === 'unknown' ? 'warning' : 'neutral'
  const label = state === 'enabled' ? onLabel : state === 'unknown' ? 'Unknown' : offLabel
  return (
    <Badge variant={variant} appearance="dot" className="wd-kumo-dot">
      {label}
    </Badge>
  )
}

function KumoCountBadge({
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

function FullscreenActionButton({
  action,
  busy,
  primaryOverride,
  onRun
}: {
  action: GroundedAction
  busy?: boolean
  primaryOverride?: boolean
  onRun: (action: GroundedAction) => void
}) {
  const isPrimary = primaryOverride ?? Boolean(action.primary)
  const icon = busy ? (
    <span className="wd-spin wd-spin-sm" aria-hidden="true" />
  ) : action.kind === 'open-link' ? (
    <ArrowSquareOutIcon size={12} weight="bold" aria-hidden="true" />
  ) : action.kind === 'call-worker-diagram' ? (
    <GitForkIcon size={12} weight="bold" aria-hidden="true" />
  ) : (
    <PlusIcon size={12} weight="bold" aria-hidden="true" />
  )
  const dataAction =
    action.kind === 'open-link'
      ? 'openLink'
      : action.kind === 'call-worker-diagram'
        ? 'callServerTool'
        : undefined
  return (
    <button
      type="button"
      className={isPrimary ? 'wd-btn wd-btn-primary' : 'wd-btn wd-btn-ghost'}
      data-action={dataAction}
      data-disclosure={dataAction ? undefined : `draft-${action.id}`}
      data-fs-act={action.id}
      disabled={busy}
      onClick={() => onRun(action)}
    >
      {icon}
      <span>{action.label}</span>
    </button>
  )
}

function CoverageTable({ model }: { model: CompactWorkerModel }) {
  const sorted = useMemo(
    () =>
      [...model.coverage.items].sort((a, b) => {
        const rank = (x: typeof a) => (x.isGap ? 0 : x.isUnsupported ? 1 : 2)
        return rank(a) - rank(b)
      }),
    [model.coverage.items]
  )
  return (
    <div className="wd-cov-list" data-coverage-list="">
      {sorted.map((c) => (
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
  )
}

function DisclosureButton({
  id,
  open,
  label,
  openLabel,
  onToggle
}: {
  id: string
  open: boolean
  label: string
  openLabel: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className="wd-disc-btn"
      data-disclosure={id}
      aria-expanded={open}
      onClick={onToggle}
    >
      <span>{open ? openLabel : label}</span>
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

const TRIGGER_KINDS = ['schedule', 'queue', 'serviceBinding'] as const

function triggerLabel(kind: string): string {
  switch (kind) {
    case 'schedule':
      return 'Cron'
    case 'queue':
      return 'Queue'
    case 'serviceBinding':
      return 'Worker'
    default:
      return 'Tail'
  }
}

/** Inline receipt: one view, two bottom actions, in-place disclosures reach every item. */
function InlineReceipt({ model, host }: { model: CompactWorkerModel; host: HostBridge }) {
  const [trafficOpen, setTrafficOpen] = useState(false)
  const [bindingsOpen, setBindingsOpen] = useState(false)
  const [coverageOpen, setCoverageOpen] = useState(false)

  const { traffic, observability, deployment, bindings, outputs, coverage } = model

  // Every hostname or pattern that reaches the Worker, each with its own state.
  const devItems = model.inputs[0].items.filter((i) => i.kind === 'workersDev')
  const domainItems = [
    ...traffic.customDomains.filter((i) => i.status !== 'disabled'),
    ...traffic.customDomains.filter((i) => i.status === 'disabled')
  ]
  const routeItems = traffic.routes
  const previews = deployment?.previews ?? []
  // Collapsed: workers.dev, up to two custom domains, and the first route (with "+N"), so S1 always names a route.
  const shownDomains = trafficOpen ? domainItems : domainItems.slice(0, 2)
  const shownRoutes = trafficOpen ? routeItems : routeItems.slice(0, 1)
  const urlCount = devItems.length + domainItems.length + routeItems.length

  const triggerItems = [...traffic.schedules, ...traffic.incomingQueues, ...traffic.incomingWorkers]
  const triggerKinds = TRIGGER_KINDS.flatMap((kind) => {
    const items = triggerItems.filter((i) => i.kind === kind)
    return items.length > 0 ? [{ kind, items }] : []
  })
  // An incoming tail isn't a caller: it gets its own clause.
  const tailItems = triggerItems.filter((i) => i.kind === 'tail')

  const hiddenTraffic =
    domainItems.length -
    shownDomains.length +
    (routeItems.length - shownRoutes.length) +
    triggerKinds.reduce((n, k) => n + k.items.length - 1, 0) +
    Math.max(0, tailItems.length - 1) +
    previews.length
  // The count is exactly what this card lists: URLs, previews, triggers and tail producers.
  const trafficCount = urlCount + previews.length + triggerItems.length
  const trafficIncomplete =
    model.inputs[0].incomplete ||
    traffic.incomingWorkersIncomplete ||
    traffic.incomingQueuesIncomplete ||
    traffic.schedulesIncomplete
  const triggerGaps = [
    traffic.incomingWorkersIncomplete
      ? `Calling Workers: ${traffic.incomingWorkersCoverageNote ?? 'not fully read'}`
      : null,
    traffic.incomingQueuesIncomplete ? 'Queues: not fully read' : null,
    traffic.schedulesIncomplete ? 'Crons: not fully read' : null
  ].filter((x): x is string => Boolean(x))
  const noTriggers = triggerKinds.length === 0 && tailItems.length === 0 && triggerGaps.length === 0

  const visibleBindings = bindingsOpen ? bindings.items : bindings.inlineItems
  const hasUnkBinding = visibleBindings.some((item) => item.unresolvedName)

  return (
    <section
      className="wd wd-shelled"
      data-display="inline"
      data-incomplete={coverage.hasGaps ? '' : undefined}
      aria-label={`Worker architecture receipt: ${model.workerName}`}
    >
      <header className="wd-head">
        <h1 className="wd-title">
          <CloudflareLogo variant="glyph" aria-hidden="true" className="wd-mark" />
          <span className="wd-titletext">{model.workerName}</span>
        </h1>
      </header>

      <div className="wd-receipt-body">
        {coverage.hasGaps ? (
          <div className="wd-warn-block" data-coverage-banner="">
            <div className="wd-warn-row">
              <WarningCircleIcon
                size={13}
                weight="fill"
                className="wd-warn-ico"
                aria-hidden="true"
              />
              <span className="wd-warn-text" role="status">
                {coverage.bannerText}
              </span>
              <DisclosureButton
                id="coverage"
                open={coverageOpen}
                label="Details"
                openLabel="Hide"
                onToggle={() => setCoverageOpen((v) => !v)}
              />
            </div>
            {coverageOpen ? (
              <div className="wd-cov-inline-wrap">
                <CoverageTable model={model} />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Traffic in: every hostname with its own state, then named triggers */}
        <div
          className="wd-section"
          data-section="traffic"
          data-incomplete={trafficIncomplete ? '' : undefined}
        >
          <div className="wd-sec-head">
            <div className="wd-sec-title-group">
              <span className="wd-sec-title">Traffic in</span>
              <KumoCountBadge
                text={trafficIncomplete ? `${trafficCount}+` : `${trafficCount}`}
                count={trafficCount}
                incomplete={trafficIncomplete}
              />
            </div>
            {hiddenTraffic > 0 ? (
              <DisclosureButton
                id="traffic"
                open={trafficOpen}
                label={`Show ${hiddenTraffic} more`}
                openLabel="Show less"
                onToggle={() => setTrafficOpen((v) => !v)}
              />
            ) : null}
          </div>
          <ul className="wd-rx" aria-label="URLs that reach this Worker">
            {[...devItems, ...shownDomains].map((item) => (
              <li key={item.id} className="wd-rx-row">
                <span className="wd-rx-k">
                  <KumoStatusBadge state={item.status ?? 'unknown'} onLabel="On" offLabel="Off" />
                </span>
                <span
                  className="wd-mono wd-rx-host"
                  data-off={item.status === 'disabled' ? '' : undefined}
                >
                  <BreakableHost text={item.primaryText} />
                </span>
              </li>
            ))}
            {shownRoutes.map((item) => (
              <li key={item.id} className="wd-rx-row">
                <span className="wd-rx-k">Route</span>
                <span className="wd-mono wd-rx-host">
                  <BreakableHost text={item.primaryText} />
                  {!trafficOpen && routeItems.length > 1 ? (
                    <span className="wd-rx-more wd-tabnum"> +{routeItems.length - 1}</span>
                  ) : null}
                </span>
              </li>
            ))}
            {trafficOpen
              ? previews.map((p) => (
                  <li key={p.url} className="wd-rx-row">
                    <span className="wd-rx-k">
                      <KumoStatusBadge state={p.enabled} onLabel="On" offLabel="Off" />
                    </span>
                    <span className="wd-mono wd-rx-host">
                      <BreakableHost text={p.hostPath} />
                      <span className="wd-rx-more"> preview of {p.versionShort}</span>
                    </span>
                  </li>
                ))
              : null}
            {urlCount === 0 && !traffic.workersDevIncomplete ? (
              <li className="wd-rx-row">
                <span className="wd-rx-k" />
                <span className="wd-muted">No URL reaches this Worker</span>
              </li>
            ) : null}
            {traffic.workersDevIncomplete ? (
              <li className="wd-rx-row wd-warn-inline">
                <span className="wd-rx-k">URL</span>
                <span>workers.dev not read</span>
              </li>
            ) : null}
            {traffic.customDomainsIncomplete ? (
              <li className="wd-rx-row wd-warn-inline">
                <span className="wd-rx-k">Domain</span>
                <span>Custom domains not fully read</span>
              </li>
            ) : null}
            {traffic.routesIncomplete ? (
              <li className="wd-rx-row wd-warn-inline">
                <span className="wd-rx-k">Route</span>
                <span>{traffic.routesCoverageNote ?? 'Routes not fully read'}</span>
              </li>
            ) : null}
          </ul>

          <div className="wd-rx-trig">
            {trafficOpen ? (
              <ul className="wd-rx" aria-label="Triggers">
                {[...triggerKinds.flatMap((k) => k.items), ...tailItems].map((item) => (
                  <li key={item.id} className="wd-rx-row">
                    <span className="wd-rx-k">{triggerLabel(item.kind)}</span>
                    <span
                      className={item.kind === 'schedule' ? 'wd-mono wd-cron-mono' : 'wd-rx-val'}
                    >
                      {item.primaryText}
                      {item.secondaryText ? (
                        <span className="wd-muted"> · {item.secondaryText}</span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <>
                {noTriggers ? (
                  <p className="wd-rx-line wd-muted">No crons, queues or calling Workers</p>
                ) : null}
                {triggerKinds.length > 0 ? (
                  <p className="wd-rx-line">
                    {triggerKinds.map(({ kind, items }, n) => (
                      <span key={kind} className="wd-rx-tgroup">
                        <span className="wd-rx-tk">{triggerLabel(kind)}</span>{' '}
                        <span className={kind === 'schedule' ? 'wd-mono wd-cron-mono' : undefined}>
                          {items[0]?.primaryText}
                        </span>
                        {items.length > 1 ? (
                          <span className="wd-muted wd-tabnum"> +{items.length - 1}</span>
                        ) : null}
                        {n < triggerKinds.length - 1 ? <span className="wd-sep">·</span> : null}
                      </span>
                    ))}
                  </p>
                ) : null}
                {tailItems.length > 0 ? (
                  <p className="wd-rx-line">
                    <span className="wd-rx-tk">Tail events from</span> {tailItems[0]?.primaryText}
                    {tailItems.length > 1 ? (
                      <span className="wd-muted wd-tabnum"> +{tailItems.length - 1}</span>
                    ) : null}
                  </p>
                ) : null}
              </>
            )}
            {triggerGaps.map((g) => (
              <p key={g} className="wd-rx-line wd-warn-inline">
                {g}
              </p>
            ))}
          </div>
        </div>

        {/* Logs, Traces and rollout */}
        <div className="wd-health-strip" data-section="health">
          <span className="wd-health-mark" aria-hidden="true">
            <CodeIcon size={13} weight="bold" />
          </span>
          <div className="wd-health-obs">
            <span className="wd-health-item">
              <span className="wd-health-lbl">Logs</span>
              <KumoStatusBadge state={observability.logs} onLabel="On" offLabel="Off" />
            </span>
            <span className="wd-health-item">
              <span className="wd-health-lbl">Traces</span>
              <KumoStatusBadge state={observability.traces} onLabel="On" offLabel="Off" />
            </span>
          </div>
          {deployment ? (
            <div className="wd-health-deploy">
              <div className="wd-deploy-line">
                {deployment.isGradual ? (
                  <span className="wd-rollout-label" data-rollout="">
                    Gradual {deployment.splitLabel}
                  </span>
                ) : (
                  <span className="wd-health-lbl">Deployed 100%</span>
                )}
                <span className="wd-mono wd-muted wd-deploy-vers">
                  {deployment.versions.map((v) => v.shortId).join(' / ')}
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
            </div>
          ) : (
            <span className="wd-warn-inline">Deployment not read</span>
          )}
        </div>

        {/* Bindings: type · NAME → resource, then outbound tails and DLQs */}
        <div
          className="wd-section"
          data-section="bindings"
          data-incomplete={bindings.incomplete ? '' : undefined}
        >
          <div className="wd-sec-head">
            <div className="wd-sec-title-group">
              <span className="wd-sec-title">Bindings</span>
              <KumoCountBadge
                text={bindings.badgeText}
                count={bindings.count}
                incomplete={bindings.incomplete}
              />
            </div>
          </div>
          {bindings.items.length === 0 ? (
            <p className="wd-empty-line">
              {bindings.incomplete
                ? `0 returned (${bindings.coverageNote}). Unread isn’t absence.`
                : 'None: env has no bindings yet'}
            </p>
          ) : (
            <ul
              className="wd-bind-list"
              data-has-unk={hasUnkBinding ? '' : undefined}
              aria-label="Configured bindings"
            >
              {visibleBindings.map((item) => (
                <li key={item.id} className="wd-bind-item">
                  <span className="wd-b-type">{item.typeShort}</span>
                  <span className="wd-b-name">{item.bindingName}</span>
                  <span className="wd-b-arrow" aria-hidden="true">
                    →
                  </span>
                  <span className={item.unresolvedName ? 'wd-b-target wd-mono' : 'wd-b-target'}>
                    {item.primaryText}
                  </span>
                  {hasUnkBinding ? (
                    item.unresolvedName ? (
                      <span className="wd-b-unk">name unread</span>
                    ) : (
                      <span className="wd-b-unk-empty" aria-hidden="true" />
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {bindings.overflowCount > 0 ? (
            <div className="wd-bind-more">
              <DisclosureButton
                id="bindings"
                open={bindingsOpen}
                label={`Show ${bindings.overflowCount} more`}
                openLabel="Show fewer"
                onToggle={() => setBindingsOpen((v) => !v)}
              />
              {!bindingsOpen ? (
                <span className="wd-bind-more-sum">{bindings.overflowSummary}</span>
              ) : null}
            </div>
          ) : null}
          {outputs.count > 0 || outputs.incomplete ? (
            <p className="wd-bind-out" data-section="outbound">
              <span className="wd-b-type">Outbound</span>
              <span className="wd-outbound-text">{outputs.preview}</span>
            </p>
          ) : null}
        </div>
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

/** Fullscreen Workbench: full Stratus diagram + docked collapsible inspector sidebar (responsive by container width). */
function FullscreenWorkbench({
  model,
  host,
  backWorkerName,
  onNavigateDiagram,
  onNavigateBack
}: {
  model: CompactWorkerModel
  host: HostBridge
  backWorkerName?: string | null
  onNavigateDiagram?: (next: WorkerDiagram) => void
  onNavigateBack?: () => void
}) {
  // Open on entry with the Worker selected, so the inspector is never empty.
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [selection, setSelection] = useState<FullscreenSelection>({ kind: 'worker' })
  const sidebarRef = useRef<HTMLElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const [focusTick, setFocusTick] = useState(0)
  const [draftState, setDraftState] = useState<SidebarDraftState | null>(null)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [toolError, setToolError] = useState<string | null>(null)

  useEffect(() => {
    if (!inspectorOpen && !draftState) {
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') {
        return
      }
      const inSidebar = Boolean(
        sidebarRef.current &&
        document.activeElement &&
        sidebarRef.current.contains(document.activeElement)
      )
      if (draftState) {
        e.preventDefault()
        setDraftState(null)
        setFocusTick((n) => n + 1)
      } else if (inSidebar && returnFocusRef.current?.isConnected) {
        // Escape hands focus back to the node that opened this inspector.
        e.preventDefault()
        returnFocusRef.current.focus()
      } else if (inspectorOpen) {
        e.preventDefault()
        setInspectorOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [inspectorOpen, draftState])

  const selectAndInspect = useCallback(
    (next: FullscreenSelection, contextText: string) => {
      const active = document.querySelector<HTMLElement>(':focus')
      if (active && !sidebarRef.current?.contains(active)) {
        returnFocusRef.current = active
      }
      setFocusTick((n) => n + 1)
      setSelection(next)
      setDraftState(null)
      setToolError(null)
      setInspectorOpen(true)
      void host.updateModelContext(contextText).catch(() => undefined)
    },
    [host]
  )

  // Entering fullscreen from the card's Full map button remounts the view and drops focus to the
  // body. Hand it to the inspector heading, but only when this frame has focus: a host's own expand
  // button leaves focus in the host, and the App mustn't take it.
  useEffect(() => {
    if (document.hasFocus() && document.activeElement === document.body) {
      const sidebar = sidebarRef.current
      // Docked below the map, the heading is off screen: start on the Worker node instead.
      const below = sidebar ? sidebar.getBoundingClientRect().top >= window.innerHeight : false
      const target = below
        ? document.querySelector<HTMLElement>('[data-disclosure="inspect-worker"]')
        : sidebar?.querySelector<HTMLElement>('[data-insp-heading]')
      target?.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    if (focusTick === 0) {
      return
    }
    const heading = sidebarRef.current?.querySelector<HTMLElement>('[data-insp-heading]')
    heading?.focus({ preventScroll: true })
    heading?.scrollIntoView({ block: 'nearest' })
  }, [focusTick])

  const runAction = useCallback(
    async (action: GroundedAction) => {
      setToolError(null)
      if (action.kind === 'open-link' && action.url) {
        await host.openLink(action.url).catch(() => undefined)
        return
      }
      if (action.kind === 'draft' && action.draft) {
        setInspectorOpen(true)
        setDraftState({ draft: action.draft, status: 'preview' })
        setFocusTick((n) => n + 1)
        return
      }
      if (action.kind === 'call-worker-diagram' && action.scriptName) {
        setBusyActionId(action.id)
        const res = await host.callWorkerDiagram(model.accountId, action.scriptName)
        setBusyActionId(null)
        if (res.ok && res.diagram && onNavigateDiagram) {
          onNavigateDiagram(res.diagram)
        } else {
          setToolError(res.text)
        }
      }
    },
    [host, model.accountId, onNavigateDiagram]
  )

  const sendDraft = useCallback(async () => {
    if (!draftState) {
      return
    }
    const msg = draftState.draft.message
    setDraftState((curr) => (curr ? { ...curr, status: 'sending', errorText: undefined } : null))
    try {
      await host.sendMessage(msg)
      setDraftState((curr) => (curr ? { ...curr, status: 'sent' } : null))
    } catch (error) {
      setDraftState((curr) =>
        curr
          ? {
              ...curr,
              status: 'error',
              errorText: error instanceof Error ? error.message : 'Host declined the message.'
            }
          : null
      )
    }
  }, [draftState, host])

  const groupedBindings = useMemo(
    () => groupItemsBySection(model.bindings.items),
    [model.bindings.items]
  )
  const groupedOutputs = useMemo(
    () => groupItemsBySection(model.outputs.items),
    [model.outputs.items]
  )

  const selectedItemId =
    !draftState &&
    (selection.kind === 'group' || selection.kind === 'bindings' || selection.kind === 'outputs')
      ? selection.itemId
      : undefined
  const showCanvasSelect = inspectorOpen && !draftState

  const renderSidebar = () => {
    if (draftState) {
      return (
        <div className="wd-sb-content" data-draft-preview="">
          <div className="wd-sb-head">
            <h2 className="wd-sb-title" tabIndex={-1} data-insp-heading="">
              Draft: {draftState.draft.title}
            </h2>
            <button
              type="button"
              className="wd-ib"
              data-disclosure="close-draft"
              aria-label="Close draft"
              onClick={() => setDraftState(null)}
            >
              <XIcon size={14} weight="bold" aria-hidden="true" />
            </button>
          </div>
          <p className="wd-sb-note">
            Review before sending to chat. The app does not modify your Worker.
          </p>
          <div className="wd-draft-box" role="region" aria-label="Drafted chat message">
            {draftState.draft.message}
          </div>
          <div className="wd-sb-meta-row">
            <span>Target Worker</span>
            <span className="wd-mono wd-strong">{model.workerName}</span>
          </div>
          {draftState.status === 'sent' ? (
            <div className="wd-draft-receipt" role="status" data-draft-sent="">
              <span className="wd-receipt-ok">
                <CheckCircleIcon size={14} weight="fill" aria-hidden="true" />
                <span>Asked in chat · nothing modified</span>
              </span>
              <button
                type="button"
                className="wd-btn wd-btn-ghost"
                data-disclosure="draft-done"
                onClick={() => setDraftState(null)}
              >
                Done
              </button>
            </div>
          ) : (
            <div className="wd-sb-actions">
              {draftState.status === 'error' && draftState.errorText ? (
                <p className="wd-danger-text wd-sb-note" role="alert">
                  {draftState.errorText}
                </p>
              ) : null}
              <button
                type="button"
                className="wd-btn wd-btn-ghost"
                data-disclosure="draft-cancel"
                disabled={draftState.status === 'sending'}
                onClick={() => setDraftState(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="wd-btn wd-btn-primary"
                data-action="sendMessage"
                data-draft-send=""
                disabled={draftState.status === 'sending'}
                onClick={() => void sendDraft()}
              >
                <PaperPlaneRightIcon size={12} weight="fill" aria-hidden="true" />
                <span>{draftState.status === 'sending' ? 'Sending…' : 'Send to chat'}</span>
              </button>
            </div>
          )}
        </div>
      )
    }

    if (selection.kind === 'coverage') {
      const completeCount = model.coverage.items.filter((i) => !i.isGap && !i.isUnsupported).length
      return (
        <div className="wd-sb-content" data-inspector="coverage">
          <div className="wd-sb-head">
            <div className="wd-sb-title-row">
              <h2 className="wd-sb-title" tabIndex={-1} data-insp-heading="">
                Coverage
              </h2>
              <KumoCountBadge
                text={`${completeCount}/${model.coverage.items.length}`}
                count={completeCount}
                incomplete={model.coverage.hasGaps}
              />
            </div>
            <button
              type="button"
              className="wd-ib"
              data-disclosure="close-inspector"
              aria-label="Hide inspector"
              onClick={() => setInspectorOpen(false)}
            >
              <XIcon size={14} weight="bold" aria-hidden="true" />
            </button>
          </div>
          <p className="wd-sb-note">
            {model.reads.attempts} reads · {formatShortDate(model.fetchedAt)}. Denied or partial
            checks never mean absence.
          </p>
          <CoverageTable model={model} />
        </div>
      )
    }

    if (selection.kind === 'worker') {
      return (
        <div className="wd-sb-content" data-inspector="worker">
          <div className="wd-sb-head">
            <h2 className="wd-sb-title" tabIndex={-1} data-insp-heading="">
              {model.workerName}
            </h2>
            <button
              type="button"
              className="wd-ib"
              data-disclosure="close-inspector"
              aria-label="Hide inspector"
              onClick={() => setInspectorOpen(false)}
            >
              <XIcon size={14} weight="bold" aria-hidden="true" />
            </button>
          </div>
          <div className="wd-sb-card">
            <div className="wd-sec-label">Observability</div>
            <div className="wd-kv-row">
              <span>Workers Logs</span>
              <span className="wd-leader" aria-hidden="true" />
              <KumoStatusBadge state={model.observability.logs} />
            </div>
            <div className="wd-kv-row">
              <span>Workers Traces</span>
              <span className="wd-leader" aria-hidden="true" />
              <KumoStatusBadge state={model.observability.traces} />
            </div>
            <div className="wd-kv-row">
              <span>Version Previews</span>
              <span className="wd-leader" aria-hidden="true" />
              <KumoStatusBadge state={model.observability.previews} />
            </div>
          </div>

          {model.deployment ? (
            <div className="wd-sb-card">
              <div className="wd-deploy-top">
                <span className="wd-sec-label">
                  {model.deployment.isGradual
                    ? `Gradual (${model.deployment.splitLabel})`
                    : 'Deployment'}
                </span>
                <span className="wd-muted">{formatShortDate(model.deployment.createdOn)}</span>
              </div>
              <div className="wd-split-bar" aria-hidden="true">
                {model.deployment.versions.map((v, idx) => (
                  <span
                    key={v.id}
                    className={
                      idx === 0 ? 'wd-split-seg wd-split-primary' : 'wd-split-seg wd-split-alt'
                    }
                    style={{ width: `${Math.max(v.percentage, 6)}%` }}
                  />
                ))}
              </div>
              {model.deployment.versions.map((v) => (
                <div key={v.id} className="wd-sb-meta-row">
                  <span className="wd-mono">{v.shortId}</span>
                  <span className="wd-tabnum">{v.percentage}%</span>
                </div>
              ))}
              {model.deployment.previews.length > 0 ? (
                <div className="wd-fs-previews">
                  <span className="wd-sec-label">Preview URL</span>
                  {model.deployment.previews.map((p, idx) => (
                    <span key={idx} className="wd-mono wd-fs-preview-host">
                      <BreakableHost text={p.hostPath} />
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="wd-sb-actions">
            {model.workerActions.map((act) => (
              <FullscreenActionButton
                key={act.id}
                action={act}
                busy={busyActionId === act.id}
                onRun={(a) => void runAction(a)}
              />
            ))}
          </div>
        </div>
      )
    }

    let title = ''
    let items: ReadonlyArray<CompactItem> = []
    let incomplete = false
    let coverageNote: string | null = null
    let dashboardAction: GroundedAction = model.bindings.dashboardAction
    let draftActions: ReadonlyArray<GroundedAction> = []

    if (selection.kind === 'group') {
      const grp: InputGroup | undefined = model.inputs.find((g) => g.id === selection.groupId)
      if (grp) {
        title = grp.label
        items = grp.items
        incomplete = grp.incomplete
        coverageNote = grp.coverageNote
        dashboardAction = grp.dashboardAction
        draftActions = grp.draftActions
      }
    } else if (selection.kind === 'bindings') {
      title = 'Bindings'
      items = model.bindings.items
      incomplete = model.bindings.incomplete
      coverageNote = model.bindings.coverageNote
      dashboardAction = model.bindings.dashboardAction
      draftActions = [model.bindings.addAction]
    } else {
      title = 'Tails & DLQ'
      items = model.outputs.items
      incomplete = model.outputs.incomplete
      coverageNote = model.outputs.coverageNote
      dashboardAction = model.outputs.dashboardAction
      draftActions = []
    }

    const activeItem = items.find((i) => i.id === selectedItemId) ?? items[0] ?? null

    return (
      <div className="wd-sb-content" data-inspector={selection.kind}>
        <div className="wd-sb-head">
          <div className="wd-sb-title-row">
            <h2 className="wd-sb-title" tabIndex={-1} data-insp-heading="">
              {activeItem ? activeItem.typeLabel : title}
            </h2>
            {!activeItem ? (
              <KumoCountBadge
                text={String(items.length)}
                count={items.length}
                incomplete={incomplete}
              />
            ) : null}
          </div>
          <button
            type="button"
            className="wd-ib"
            data-disclosure="close-inspector"
            aria-label="Hide inspector"
            onClick={() => setInspectorOpen(false)}
          >
            <XIcon size={14} weight="bold" aria-hidden="true" />
          </button>
        </div>

        {incomplete && coverageNote ? (
          <p className="wd-sb-warn" role="status">
            <WarningCircleIcon size={13} weight="bold" aria-hidden="true" />
            <span>Incomplete scan: {coverageNote}. Missing entries do not mean none.</span>
          </p>
        ) : null}

        {activeItem ? (
          <>
            <div className="wd-sb-card">
              <div className="wd-sb-name wd-break">{activeItem.primaryText}</div>
              <dl className="wd-detail-dl">
                {activeItem.bindingName ? (
                  <div className="wd-detail-kv">
                    <dt>Binding</dt>
                    <dd className="wd-mono wd-strong">{activeItem.bindingName}</dd>
                  </div>
                ) : null}
                {activeItem.status ? (
                  <div className="wd-detail-kv">
                    <dt>Status</dt>
                    <dd>
                      <KumoStatusBadge state={activeItem.status} />
                    </dd>
                  </div>
                ) : null}
                <div className="wd-detail-kv">
                  <dt>Flow</dt>
                  <dd className="wd-break">
                    {activeItem.group === 'bindings' || activeItem.group === 'outputs'
                      ? `${model.workerName} → ${activeItem.primaryText}`
                      : `${activeItem.primaryText} → ${model.workerName}`}
                  </dd>
                </div>
                {activeItem.qualifiers.map((q, idx) => (
                  <div className="wd-detail-kv" key={idx}>
                    <dt>Detail</dt>
                    <dd className="wd-mono wd-break">{safeText(q)}</dd>
                  </div>
                ))}
              </dl>
              {activeItem.unresolvedName ? (
                <p className="wd-sb-warn" role="status">
                  <WarningCircleIcon size={13} weight="bold" aria-hidden="true" />
                  <span>Friendly name unavailable ({activeItem.unresolvedReason}).</span>
                </p>
              ) : null}
            </div>

            <div className="wd-sb-actions">
              {activeItem.actions.map((act) => (
                <FullscreenActionButton
                  key={act.id}
                  action={act}
                  busy={busyActionId === act.id}
                  onRun={(a) => void runAction(a)}
                />
              ))}
              {draftActions.map((act) => (
                <FullscreenActionButton
                  key={act.id}
                  action={act}
                  primaryOverride={false}
                  onRun={(a) => void runAction(a)}
                />
              ))}
            </div>
          </>
        ) : (
          <>
            <p className="wd-sb-note">
              {incomplete
                ? `0 returned, but scan was incomplete (${coverageNote}).`
                : `No ${title.toLowerCase()} configured on ${model.workerName}.`}
            </p>
            <div className="wd-sb-actions">
              <FullscreenActionButton
                action={dashboardAction}
                primaryOverride={true}
                onRun={(a) => void runAction(a)}
              />
              {draftActions.map((act) => (
                <FullscreenActionButton
                  key={act.id}
                  action={act}
                  primaryOverride={false}
                  onRun={(a) => void runAction(a)}
                />
              ))}
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <section
      className="wd wd-fs-root"
      data-display="fullscreen"
      data-incomplete={model.coverage.hasGaps ? '' : undefined}
      aria-label={`Worker architecture map: ${model.workerName}`}
    >
      <header className="wd-head">
        {backWorkerName && onNavigateBack ? (
          <button
            type="button"
            className="wd-glyph"
            data-disclosure="back-worker"
            aria-label={`Back to ${backWorkerName}`}
            title={`Back to ${backWorkerName}`}
            onClick={onNavigateBack}
          >
            <ArrowLeftIcon size={14} weight="bold" aria-hidden="true" />
          </button>
        ) : null}
        <h1 className="wd-title">
          <CloudflareLogo variant="glyph" aria-hidden="true" className="wd-mark" />
          <span className="wd-titletext">{model.workerName}</span>
        </h1>
        <div className="wd-meta">
          <button
            type="button"
            className="wd-ghost"
            data-disclosure="toggle-inspector"
            aria-expanded={inspectorOpen}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            <SidebarSimpleIcon size={13} weight="bold" aria-hidden="true" />
            <span>Inspector</span>
          </button>
          <button
            type="button"
            className="wd-ghost"
            data-disclosure="open-coverage"
            onClick={() =>
              selectAndInspect(
                { kind: 'coverage' },
                `Inspecting coverage for Worker ${model.workerName}`
              )
            }
          >
            <span>Coverage</span>
          </button>
          {host.canFullscreen ? (
            <button
              type="button"
              className="wd-ib"
              data-action="displayMode"
              aria-label="Exit fullscreen"
              title="Exit fullscreen"
              onClick={() => void host.requestDisplayMode('inline').catch(() => undefined)}
            >
              <CornersInIcon size={15} weight="regular" aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="wd-ib"
            data-action="openLink"
            aria-label={`Open ${model.workerName} in Cloudflare dashboard`}
            title="Open in Cloudflare dashboard"
            onClick={() => void host.openLink(model.workerUrls.overview).catch(() => undefined)}
          >
            <ArrowSquareOutIcon size={15} weight="regular" aria-hidden="true" />
          </button>
        </div>
      </header>

      {model.coverage.hasGaps && model.coverage.bannerText ? (
        <div className="wd-warn-strip" role="status" data-coverage-banner="">
          <WarningCircleIcon size={13} weight="fill" className="wd-warn-ico" aria-hidden="true" />
          <span className="wd-warn-text">{model.coverage.bannerText}</span>
        </div>
      ) : null}

      <div className="wd-fs-layout" data-sidebar-open={inspectorOpen ? '' : undefined}>
        <div className="wd-fs-stage">
          <div className="wd-fs-canvas">
            <FullscreenWires
              depKey={`${model.requestId}:${model.totalRelationships}:${inspectorOpen ? 'open' : 'closed'}`}
            />
            <div className="wd-fs-col wd-fs-col-in">
              {model.inputs.map((group) => {
                const grouped = groupItemsBySection(group.items)
                const showSections = group.id === 'domains' || grouped.length > 1
                const groupSelected =
                  showCanvasSelect &&
                  selection.kind === 'group' &&
                  selection.groupId === group.id &&
                  !selection.itemId
                return (
                  <div
                    key={group.id}
                    className="wd-fs-shell"
                    data-fs-in={group.id}
                    data-incomplete={group.incomplete ? '' : undefined}
                  >
                    <div className="wd-fs-head" data-fs-anchor="">
                      <button
                        type="button"
                        className="wd-fs-title"
                        data-disclosure={`inspect-group-${group.id}`}
                        data-selected={groupSelected ? '' : undefined}
                        onClick={() =>
                          selectAndInspect(
                            { kind: 'group', groupId: group.id },
                            `Inspecting ${group.label} for Worker ${model.workerName}`
                          )
                        }
                      >
                        <span>{group.label}</span>
                        <KumoCountBadge
                          text={group.badgeText}
                          count={group.count}
                          incomplete={group.incomplete}
                        />
                      </button>
                      {group.draftActions[0] ? (
                        <button
                          type="button"
                          className="wd-mini-add"
                          data-disclosure={`draft-${group.draftActions[0].id}`}
                          aria-label={group.draftActions[0].label}
                          title={group.draftActions[0].label}
                          onClick={() => void runAction(group.draftActions[0])}
                        >
                          <PlusIcon size={12} weight="bold" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                    <div className="wd-fs-body">
                      {group.items.length === 0 ? (
                        <p className="wd-fs-empty">
                          {group.incomplete
                            ? `Incomplete (${group.coverageNote})`
                            : 'None configured'}
                        </p>
                      ) : showSections ? (
                        grouped.map(([secLabel, secItems]) => (
                          <div className="wd-fs-bsec" key={secLabel}>
                            <div className="wd-sec-label">{secLabel}</div>
                            <ul className="wd-fs-list">
                              {secItems.map((item) => (
                                <li key={item.id}>
                                  <button
                                    type="button"
                                    className="wd-fs-row-flat"
                                    data-disclosure={`inspect-item-${item.id}`}
                                    data-fs-item={item.bindingName ?? item.primaryText}
                                    data-selected={
                                      inspectorOpen && selectedItemId === item.id ? '' : undefined
                                    }
                                    onClick={() =>
                                      selectAndInspect(
                                        { kind: 'group', groupId: group.id, itemId: item.id },
                                        `Inspecting ${item.typeLabel} ${item.primaryText} on ${model.workerName}`
                                      )
                                    }
                                  >
                                    <span
                                      className={
                                        item.kind === 'route' || item.kind === 'schedule'
                                          ? 'wd-mono wd-fs-val'
                                          : 'wd-fs-val'
                                      }
                                    >
                                      <BreakableHost text={item.primaryText} />
                                    </span>
                                    {group.id === 'domains' && item.kind !== 'route' ? (
                                      <KumoStatusBadge
                                        state={item.status ?? 'unknown'}
                                        onLabel="On"
                                        offLabel="Off"
                                      />
                                    ) : null}
                                  </button>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))
                      ) : (
                        <ul className="wd-fs-list">
                          {group.items.map((item) => (
                            <li key={item.id}>
                              <button
                                type="button"
                                className="wd-fs-row-flat"
                                data-disclosure={`inspect-item-${item.id}`}
                                data-fs-item={item.bindingName ?? item.primaryText}
                                data-selected={
                                  inspectorOpen && selectedItemId === item.id ? '' : undefined
                                }
                                onClick={() =>
                                  selectAndInspect(
                                    { kind: 'group', groupId: group.id, itemId: item.id },
                                    `Inspecting ${item.typeLabel} ${item.primaryText} on ${model.workerName}`
                                  )
                                }
                              >
                                <span
                                  className={
                                    item.kind === 'route' || item.kind === 'schedule'
                                      ? 'wd-mono wd-fs-val'
                                      : 'wd-fs-val'
                                  }
                                >
                                  <BreakableHost text={item.primaryText} />
                                </span>
                                {item.secondaryText && item.kind === 'serviceBinding' ? (
                                  <span className="wd-fs-meta">{item.secondaryText}</span>
                                ) : null}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      {group.emptyNote ? <p className="wd-fs-note">{group.emptyNote}</p> : null}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="wd-fs-col wd-fs-col-mid">
              <div className="wd-service-shell" data-fs-worker="">
                <div className="wd-service-card">
                  <button
                    type="button"
                    className="wd-service-head"
                    data-fs-anchor=""
                    data-disclosure="inspect-worker"
                    data-selected={showCanvasSelect && selection.kind === 'worker' ? '' : undefined}
                    onClick={() =>
                      selectAndInspect(
                        { kind: 'worker' },
                        `Inspecting Worker ${model.workerName} observability and deployment`
                      )
                    }
                  >
                    <CodeIcon size={14} weight="bold" className="wd-code-ico" aria-hidden="true" />
                    <span className="wd-service-name">{model.workerName}</span>
                    <span className="wd-live-dot" aria-hidden="true" />
                  </button>
                  <div className="wd-service-sec">
                    <div className="wd-sec-label">Observability</div>
                    <div className="wd-kv-row">
                      <span>Workers Logs</span>
                      <span className="wd-leader" aria-hidden="true" />
                      <KumoStatusBadge state={model.observability.logs} />
                    </div>
                    <div className="wd-kv-row">
                      <span>Workers Traces</span>
                      <span className="wd-leader" aria-hidden="true" />
                      <KumoStatusBadge state={model.observability.traces} />
                    </div>
                  </div>
                  {model.deployment ? (
                    <div className="wd-service-sec">
                      <div className="wd-deploy-top">
                        <span className="wd-sec-label">Deployment</span>
                        <span
                          className={
                            model.deployment.isGradual ? 'wd-rollout-label' : 'wd-muted wd-tabnum'
                          }
                        >
                          {model.deployment.isGradual
                            ? `Gradual ${model.deployment.splitLabel}`
                            : '100%'}
                        </span>
                      </div>
                      <div className="wd-split-bar" aria-hidden="true">
                        {model.deployment.versions.map((v, idx) => (
                          <span
                            key={v.id}
                            className={
                              idx === 0
                                ? 'wd-split-seg wd-split-primary'
                                : 'wd-split-seg wd-split-alt'
                            }
                            style={{ width: `${Math.max(v.percentage, 6)}%` }}
                          />
                        ))}
                      </div>
                      <div className="wd-ver-row">
                        {model.deployment.versions.map((v, idx) => (
                          <span key={v.id} className="wd-ver-inline">
                            <span
                              className={
                                idx === 0
                                  ? 'wd-ver-dot wd-ver-dot-primary'
                                  : 'wd-ver-dot wd-ver-dot-alt'
                              }
                            />
                            <span className="wd-mono">{v.shortId}</span>
                            <span className="wd-tabnum">{v.percentage}%</span>
                          </span>
                        ))}
                      </div>
                      {model.deployment.previews.length > 0 ? (
                        <div className="wd-fs-previews">
                          <span className="wd-sec-label">Preview URL</span>
                          {model.deployment.previews.map((p, idx) => (
                            <span key={idx} className="wd-mono wd-fs-preview-host">
                              <BreakableHost text={p.hostPath} />
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="wd-fs-col wd-fs-col-out">
              <div className="wd-fs-shell" data-fs-out="bindings">
                <div className="wd-fs-head" data-fs-anchor="">
                  <button
                    type="button"
                    className="wd-fs-title"
                    data-disclosure="inspect-group-bindings"
                    data-selected={
                      showCanvasSelect && selection.kind === 'bindings' && !selection.itemId
                        ? ''
                        : undefined
                    }
                    onClick={() =>
                      selectAndInspect(
                        { kind: 'bindings' },
                        `Inspecting Bindings for Worker ${model.workerName}`
                      )
                    }
                  >
                    <span>Bindings</span>
                    <KumoCountBadge
                      text={model.bindings.badgeText}
                      count={model.bindings.count}
                      incomplete={model.bindings.incomplete}
                    />
                  </button>
                  <button
                    type="button"
                    className="wd-mini-add"
                    data-disclosure="draft-add-binding"
                    aria-label="Add binding"
                    title="Add binding"
                    onClick={() => void runAction(model.bindings.addAction)}
                  >
                    <PlusIcon size={12} weight="bold" aria-hidden="true" />
                  </button>
                </div>
                <div className="wd-fs-body">
                  {groupedBindings.length === 0 ? (
                    <p className="wd-fs-empty">No bindings configured</p>
                  ) : (
                    groupedBindings.map(([sec, items]) => (
                      <div className="wd-fs-bsec wd-fs-bsec-bind" key={sec}>
                        <div className="wd-sec-label">{sec}</div>
                        <ul className="wd-fs-list">
                          {items.map((item) => (
                            <li key={item.id}>
                              <button
                                type="button"
                                className="wd-fs-brow"
                                data-disclosure={`inspect-binding-${item.bindingName ?? item.id}`}
                                data-fs-binding={item.bindingName ?? item.id}
                                data-selected={
                                  inspectorOpen && selectedItemId === item.id ? '' : undefined
                                }
                                onClick={() =>
                                  selectAndInspect(
                                    { kind: 'bindings', itemId: item.id },
                                    `Inspecting binding ${item.bindingName ?? item.primaryText} on ${model.workerName}`
                                  )
                                }
                              >
                                <span className="wd-mono wd-strong">{item.bindingName}</span>
                                <ArrowRightIcon
                                  size={11}
                                  weight="bold"
                                  className="wd-muted"
                                  aria-hidden="true"
                                />
                                <span className="wd-fs-val">{item.primaryText}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {model.outputs.count > 0 ? (
                <div className="wd-fs-shell" data-fs-out="outputs">
                  <div className="wd-fs-head" data-fs-anchor="">
                    <button
                      type="button"
                      className="wd-fs-title"
                      data-disclosure="inspect-group-outputs"
                      data-selected={
                        showCanvasSelect && selection.kind === 'outputs' && !selection.itemId
                          ? ''
                          : undefined
                      }
                      onClick={() =>
                        selectAndInspect(
                          { kind: 'outputs' },
                          `Inspecting Tails and DLQs for Worker ${model.workerName}`
                        )
                      }
                    >
                      <span>Tails &amp; DLQ</span>
                      <KumoCountBadge
                        text={model.outputs.badgeText}
                        count={model.outputs.count}
                        incomplete={model.outputs.incomplete}
                      />
                    </button>
                  </div>
                  <div className="wd-fs-body">
                    {groupedOutputs.map(([sec, items]) => (
                      <div className="wd-fs-bsec" key={sec}>
                        <div className="wd-sec-label">{sec}</div>
                        <ul className="wd-fs-list">
                          {items.map((item) => (
                            <li key={item.id}>
                              <button
                                type="button"
                                className="wd-fs-row-flat"
                                data-disclosure={`inspect-output-${item.id}`}
                                data-selected={
                                  inspectorOpen && selectedItemId === item.id ? '' : undefined
                                }
                                onClick={() =>
                                  selectAndInspect(
                                    { kind: 'outputs', itemId: item.id },
                                    `Inspecting ${item.typeLabel} ${item.primaryText} on ${model.workerName}`
                                  )
                                }
                              >
                                <span className="wd-mono wd-fs-val">{item.primaryText}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>

        {/* Docked collapsible inspector sidebar (never floating) */}
        {inspectorOpen ? (
          <aside
            ref={sidebarRef}
            className="wd-fs-sidebar"
            aria-label="Inspector"
            data-fs-sidebar=""
          >
            {renderSidebar()}
          </aside>
        ) : null}
      </div>

      {toolError ? (
        <p className="wd-tool-err" role="alert">
          {toolError}
        </p>
      ) : null}

      <footer className="wd-footer">
        <span className="wd-footer-note">{model.coverage.footerPrimary}</span>
        <span className="wd-muted wd-tabnum wd-meta-inline">
          Click any node to inspect · {model.reads.attempts} reads
        </span>
      </footer>
    </section>
  )
}

export function Diagram({
  diagram,
  host,
  displayMode,
  backWorkerName,
  onNavigateDiagram,
  onNavigateBack
}: {
  diagram: WorkerDiagram
  host: HostBridge
  displayMode: 'inline' | 'fullscreen'
  backWorkerName?: string | null
  onNavigateDiagram?: (next: WorkerDiagram) => void
  onNavigateBack?: () => void
}) {
  const model = useMemo(() => buildCompactModel(diagram), [diagram])
  const [kbdMode, setKbdMode] = useState(false)
  // Below the family breakpoint the flow can't hold its two-dimensional shape: show the receipt in node shells.
  const wrapRef = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) {
      return
    }
    const ro = new ResizeObserver(([entry]) => {
      if (entry) {
        setNarrow(entry.contentRect.width < 440)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Tab' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Enter' ||
        e.key === ' '
      ) {
        setKbdMode(true)
      }
    }
    const onPointerDown = () => setKbdMode(false)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [])

  return (
    <div ref={wrapRef} className="wd-root-wrap" data-kbd={kbdMode ? '' : undefined}>
      {displayMode === 'fullscreen' ? (
        <FullscreenWorkbench
          key={`${model.requestId}:${model.workerName}`}
          model={model}
          host={host}
          backWorkerName={backWorkerName}
          onNavigateDiagram={onNavigateDiagram}
          onNavigateBack={onNavigateBack}
        />
      ) : narrow ? (
        <InlineReceipt key={`${model.requestId}:${model.workerName}`} model={model} host={host} />
      ) : (
        <InlineFlow key={`${model.requestId}:${model.workerName}`} model={model} host={host} />
      )}
    </div>
  )
}

export function PendingCard({ scriptName }: { scriptName?: string }) {
  return (
    <section className="wd wd-state" aria-label="Loading Worker architecture" aria-busy="true">
      <header className="wd-head">
        <span className="wd-glyph" aria-hidden="true">
          <span className="wd-spin" />
        </span>
        <h1 className="wd-title">
          <CloudflareLogo variant="glyph" aria-hidden="true" className="wd-mark" />
          <span className="wd-titletext">
            {scriptName ? safeText(scriptName) : 'Worker architecture'}
          </span>
        </h1>
        <div className="wd-meta">
          <span className="wd-count">Reading…</span>
        </div>
      </header>
      <div className="wd-skel-body" aria-hidden="true">
        <div className="wd-skel-box">
          <span className="wd-skel-line wd-skel-w40" />
          <span className="wd-skel-line wd-skel-w80" />
        </div>
        <div className="wd-skel-row">
          <span className="wd-skel-pill" />
          <span className="wd-skel-pill" />
          <span className="wd-skel-pill wd-skel-wide" />
        </div>
        <div className="wd-skel-box">
          <span className="wd-skel-line wd-skel-w30" />
          <span className="wd-skel-line wd-skel-w70" />
          <span className="wd-skel-line wd-skel-w60" />
        </div>
      </div>
      <footer className="wd-footer">
        <span className="wd-footer-note" role="status">
          Reading domains, triggers, observability, and bindings…
        </span>
      </footer>
    </section>
  )
}

export function ErrorCard({
  scriptName,
  message,
  onRetry,
  onSendList
}: {
  scriptName?: string
  message: string
  onRetry?: () => void
  onSendList?: (draftMessage: string) => Promise<void>
}) {
  const [listState, setListState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle')
  const cardRef = useRef<HTMLElement>(null)

  const listMessage = scriptName
    ? `List the Workers in my Cloudflare account so I can find the right Worker name instead of "${scriptName}".`
    : 'List the Workers in my Cloudflare account so I can choose which Worker to inspect.'

  const handleList = () => {
    if (!onSendList || listState === 'sending') {
      return
    }
    setListState('sending')
    void onSendList(listMessage)
      .then(() => setListState('sent'))
      .catch(() => setListState('error'))
  }

  return (
    <section ref={cardRef} className="wd wd-state" aria-label="Worker architecture error">
      <header className="wd-head">
        <span className="wd-glyph wd-glyph-danger" aria-hidden="true">
          <WarningCircleIcon size={16} weight="fill" />
        </span>
        <h1 className="wd-title">
          <CloudflareLogo variant="glyph" aria-hidden="true" className="wd-mark" />
          <span className="wd-titletext">
            {scriptName ? safeText(scriptName) : 'Worker architecture'}
          </span>
        </h1>
        <div className="wd-meta">
          <span className="wd-count wd-danger-text">Failed</span>
        </div>
      </header>
      <div className="wd-err-body" role="alert">
        <p className="wd-err-msg">{safeText(message)}</p>
      </div>
      <footer className="wd-footer">
        <span className="wd-footer-note" role="status">
          {listState === 'sent'
            ? 'Asked in chat to list your Workers.'
            : listState === 'error'
              ? 'Could not send message to chat.'
              : 'Check the Worker name or token permissions.'}
        </span>
        <div className="wd-footer-acts">
          {onRetry ? (
            <button
              type="button"
              className="wd-btn wd-btn-ghost wd-tap-target"
              data-action="callServerTool"
              onClick={onRetry}
            >
              Try again
            </button>
          ) : null}
          {onSendList ? (
            <button
              type="button"
              className="wd-btn wd-btn-primary wd-tap-target"
              data-action="sendMessage"
              disabled={listState === 'sending' || listState === 'sent'}
              onClick={handleList}
            >
              <PaperPlaneRightIcon size={12} weight="fill" aria-hidden="true" />
              <span>
                {listState === 'sending'
                  ? 'Asking…'
                  : listState === 'sent'
                    ? 'Asked in chat'
                    : 'List my Workers'}
              </span>
            </button>
          ) : null}
        </div>
      </footer>
    </section>
  )
}
