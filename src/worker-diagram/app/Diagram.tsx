import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDownIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CheckCircleIcon,
  CornersOutIcon,
  PaperPlaneRightIcon,
  PlusIcon,
  SidebarSimpleIcon,
  WarningCircleIcon,
  XIcon
} from '@phosphor-icons/react'
import { CountBadge, GapIcon, OpenInCloudflare, StatusPill, WorkerDot, WorkerIcon } from './badges'
import { buildCompactModel, formatBadgeCount, inputGroupsToDraw, safeText } from './model'
import type {
  CompactItem,
  CompactWorkerModel,
  DraftSpec,
  GroundedAction,
  InputGroup
} from './model'
import type { WorkerDiagram } from '../contract'
import { FullscreenWires } from './wires'
import { BindingPair, BreakableText, DeployedLine, InlineFlow } from './InlineFlow'
import { ShortState } from '../../mcp-apps/app-shell/short-state'
import { shortStateCopy } from './result-view'
import type { ErrorKind } from './result-view'
import { actionAvailable } from './host-abilities'
import type { HostAbilities } from './host-abilities'

export interface HostBridge extends HostAbilities {
  readonly openLink: (url: string) => Promise<void>
  readonly sendMessage: (text: string) => Promise<void>
  readonly updateModelContext: (text: string) => Promise<void>
  readonly requestDisplayMode: (mode: 'inline' | 'fullscreen') => Promise<void>
  readonly canFullscreen: boolean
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

function FullscreenActionButton({
  action,
  host,
  primaryOverride,
  onRun
}: {
  action: GroundedAction
  host: HostAbilities
  primaryOverride?: boolean
  onRun: (action: GroundedAction) => void
}) {
  if (!actionAvailable(action, host)) {
    return null
  }
  const isPrimary = primaryOverride ?? Boolean(action.primary)
  const icon =
    action.kind === 'open-link' ? (
      <ArrowSquareOutIcon size={12} weight="bold" aria-hidden="true" />
    ) : action.kind === 'ask-in-chat' ? (
      <PaperPlaneRightIcon size={12} weight="bold" aria-hidden="true" />
    ) : (
      <PlusIcon size={12} weight="bold" aria-hidden="true" />
    )
  const dataAction =
    action.kind === 'open-link'
      ? 'openLink'
      : action.kind === 'ask-in-chat'
        ? 'sendMessage'
        : undefined
  return (
    <button
      type="button"
      className={isPrimary ? 'wd-btn wd-btn-primary' : 'wd-btn wd-btn-ghost'}
      data-action={dataAction}
      data-disclosure={dataAction ? undefined : `draft-${action.id}`}
      data-fs-act={action.id}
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

const TRIGGER_KINDS = ['schedule', 'queue', 'serviceBinding', 'tail'] as const

function triggerLabel(kind: string): string {
  switch (kind) {
    case 'schedule':
      return 'Cron'
    case 'queue':
      return 'Queue'
    case 'serviceBinding':
      return 'Worker'
    default:
      return 'Tail from'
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
  // Preview each kind of ingress without pushing the Worker down a long list of hosts.
  const shownDomains = trafficOpen ? domainItems : domainItems.slice(0, 1)
  const shownRoutes = trafficOpen ? routeItems : routeItems.slice(0, 1)
  const urlCount = devItems.length + domainItems.length + routeItems.length

  const triggerItems = [...traffic.schedules, ...traffic.incomingQueues, ...traffic.incomingWorkers]
  const triggerKinds = TRIGGER_KINDS.flatMap((kind) => {
    const items = triggerItems.filter((i) => i.kind === kind)
    return items.length > 0 ? [{ kind, items }] : []
  })
  const hiddenTraffic =
    domainItems.length -
    shownDomains.length +
    (routeItems.length - shownRoutes.length) +
    triggerKinds.reduce((n, k) => n + k.items.length - 1, 0) +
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
      ? (traffic.incomingWorkersCoverageNote ?? 'Calling Workers: not fully read')
      : null,
    traffic.incomingQueuesIncomplete
      ? (traffic.incomingQueuesCoverageNote ?? 'Queues: not fully read')
      : null,
    traffic.schedulesIncomplete ? (traffic.schedulesCoverageNote ?? 'Crons: not fully read') : null
  ].filter((x): x is string => Boolean(x))
  const noTriggers = triggerKinds.length === 0 && triggerGaps.length === 0

  // On a phone each binding can take two lines. Keep the actions close to the preview.
  const previewBindings = bindings.inlineItems.slice(0, 3)
  const hiddenBindings = bindings.items.length - previewBindings.length
  const visibleBindings = bindingsOpen ? bindings.items : previewBindings

  return (
    <section
      className="wd wd-shelled"
      data-display="inline"
      data-incomplete={coverage.hasGaps ? '' : undefined}
      data-gap-tone={coverage.tone ?? undefined}
      aria-label={`Worker architecture receipt: ${model.workerName}`}
    >
      <div className="wd-receipt-body">
        {coverage.hasGaps ? (
          <div className="wd-warn-block" data-coverage-banner="">
            <div className="wd-warn-row">
              <GapIcon tone={coverage.tone} className="wd-warn-ico" />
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
              <CountBadge
                text={formatBadgeCount(trafficCount, trafficIncomplete)}
                count={trafficCount}
                incomplete={trafficIncomplete}
              />
            </div>
            {trafficOpen || hiddenTraffic > 0 ? (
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
                  <StatusPill state={item.status ?? 'unknown'} onLabel="On" offLabel="Off" />
                </span>
                <span
                  className="wd-mono wd-rx-host"
                  data-off={item.status === 'disabled' ? '' : undefined}
                >
                  <BreakableText text={item.primaryText} />
                </span>
              </li>
            ))}
            {shownRoutes.map((item) => (
              <li key={item.id} className="wd-rx-row">
                <span className="wd-rx-k">Route</span>
                <span className="wd-mono wd-rx-host">
                  <BreakableText text={item.primaryText} />
                  {!trafficOpen && routeItems.length > 1 ? (
                    <span className="wd-rx-more wd-rx-plus wd-tabnum">
                      +{routeItems.length - 1}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
            {trafficOpen
              ? previews.map((p) => (
                  <li key={p.url} className="wd-rx-row">
                    <span className="wd-rx-k">
                      <StatusPill state={p.enabled} onLabel="On" offLabel="Off" />
                    </span>
                    <span className="wd-mono wd-rx-host">
                      <BreakableText text={p.hostPath} />
                      <span className="wd-rx-more"> preview of {p.versionShort}</span>
                    </span>
                  </li>
                ))
              : null}
            {urlCount === 0 && !traffic.workersDevIncomplete && noTriggers ? (
              <li className="wd-rx-empty">No URL reaches this Worker</li>
            ) : null}
            {traffic.workersDevIncomplete ? (
              <li className="wd-rx-row wd-warn-inline">
                <span className="wd-rx-k">URL</span>
                <span>{traffic.workersDevCoverageNote ?? 'workers.dev: not fully read'}</span>
              </li>
            ) : null}
            {traffic.customDomainsIncomplete ? (
              <li className="wd-rx-row wd-warn-inline">
                <span className="wd-rx-k">Domain</span>
                <span>{traffic.customDomainsCoverageNote ?? 'Custom domains: not fully read'}</span>
              </li>
            ) : null}
            {traffic.routesIncomplete ? (
              <li className="wd-rx-row wd-warn-inline">
                <span className="wd-rx-k">Route</span>
                <span>{traffic.routesCoverageNote ?? 'Routes: not fully read'}</span>
              </li>
            ) : null}
          </ul>

          {noTriggers ? null : (
            <ul className="wd-rx" aria-label="Triggers">
              {triggerKinds.flatMap(({ kind, items }) =>
                (trafficOpen ? items : items.slice(0, 1)).map((item) => (
                  <li key={item.id} className="wd-rx-row">
                    <span className="wd-rx-k">{triggerLabel(kind)}</span>
                    <span className={kind === 'schedule' ? 'wd-mono wd-cron-mono' : 'wd-rx-val'}>
                      {item.primaryText}
                      {trafficOpen && item.secondaryText ? (
                        <span className="wd-muted"> · {item.secondaryText}</span>
                      ) : null}
                      {!trafficOpen && items.length > 1 ? (
                        <span className="wd-muted wd-rx-plus wd-tabnum">+{items.length - 1}</span>
                      ) : null}
                    </span>
                  </li>
                ))
              )}
              {triggerGaps.map((g) => (
                <li key={g} className="wd-rx-empty wd-warn-inline">
                  {g}
                </li>
              ))}
            </ul>
          )}
        </div>

        <ArrowDownIcon className="wd-connector" size={16} aria-hidden="true" />

        {/* Logs, Traces and rollout */}
        <div className="wd-health-strip" data-section="health">
          <span className="wd-health-mark">
            <WorkerIcon />
            <span className="wd-health-name" title={model.workerName}>
              {model.workerName}
            </span>
          </span>
          <div className="wd-health-obs">
            <span className="wd-health-item">
              <span className="wd-health-lbl">Logs</span>
              <StatusPill state={observability.logs} onLabel="On" offLabel="Off" />
            </span>
            <span className="wd-health-item">
              <span className="wd-health-lbl">Traces</span>
              <StatusPill state={observability.traces} onLabel="On" offLabel="Off" />
            </span>
          </div>
          {host.canFullscreen ? (
            <button
              type="button"
              className="wd-btn wd-btn-ghost wd-tap-target wd-full-map"
              data-action="displayMode"
              onClick={() => void host.requestDisplayMode('fullscreen').catch(() => undefined)}
            >
              <CornersOutIcon size={12} weight="bold" aria-hidden="true" />
              Full map
            </button>
          ) : null}
          {deployment && !deployment.isGradual ? (
            <div className="wd-health-deploy">
              <DeployedLine deployment={deployment} />
            </div>
          ) : deployment ? (
            <div className="wd-health-deploy">
              <div className="wd-deploy-line">
                <span className="wd-rollout-label" data-rollout="">
                  Gradual {deployment.splitLabel}
                </span>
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

        <ArrowDownIcon className="wd-connector" size={16} aria-hidden="true" />

        {/* Bindings: type · NAME → resource, then outbound tails and DLQs */}
        <div
          className="wd-section"
          data-section="bindings"
          data-incomplete={bindings.incomplete ? '' : undefined}
        >
          <div className="wd-sec-head">
            <div className="wd-sec-title-group">
              <span className="wd-sec-title">Bindings</span>
              <CountBadge
                text={bindings.badgeText}
                count={bindings.count}
                incomplete={bindings.incomplete}
              />
            </div>
            {hiddenBindings > 0 ? (
              <DisclosureButton
                id="bindings"
                open={bindingsOpen}
                label={`Show ${hiddenBindings} more`}
                openLabel="Show fewer"
                onToggle={() => setBindingsOpen((v) => !v)}
              />
            ) : null}
          </div>
          {bindings.items.length === 0 ? (
            <p className="wd-empty-line">
              {bindings.incomplete ? bindings.coverageNote : 'No bindings'}
            </p>
          ) : (
            <ul className="wd-bind-list" aria-label="Configured bindings">
              {visibleBindings.map((item) => (
                <li key={item.id} className="wd-bind-item">
                  <span className="wd-b-type">{item.typeShort}</span>
                  <BindingPair item={item} />
                </li>
              ))}
            </ul>
          )}
          {outputs.count > 0 || outputs.incomplete ? (
            <ul className="wd-rx wd-bind-out" data-section="outbound" aria-label="Outbound">
              {outputs.items.map((item) => (
                <li className="wd-rx-row" key={item.id}>
                  <span className="wd-rx-k">{item.typeShort}</span>
                  <span className="wd-rx-val">{item.primaryText}</span>
                </li>
              ))}
              {outputs.incomplete ? (
                <li className="wd-rx-empty wd-warn-inline">
                  {outputs.coverageNote ?? 'Outbound: not fully read'}
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      </div>

      {host.canOpenLinks ? (
        <footer className="wd-footer">
          <div className="wd-footer-acts">
            <OpenInCloudflare
              workerName={model.workerName}
              onOpen={() => void host.openLink(model.workerUrls.overview).catch(() => undefined)}
            />
          </div>
        </footer>
      ) : null}
    </section>
  )
}

/** Fullscreen Workbench: full Stratus diagram + docked collapsible inspector sidebar (responsive by container width). */
function FullscreenWorkbench({ model, host }: { model: CompactWorkerModel; host: HostBridge }) {
  // Open on entry with the Worker selected, so the inspector is never empty.
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [inputsOpen, setInputsOpen] = useState(false)
  const activeInputs = inputGroupsToDraw(model.inputs)
  const [selection, setSelection] = useState<FullscreenSelection>({ kind: 'worker' })
  const sidebarRef = useRef<HTMLElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const [focusTick, setFocusTick] = useState(0)
  const [draftState, setDraftState] = useState<SidebarDraftState | null>(null)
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
    const sidebar = sidebarRef.current
    sidebar?.querySelector<HTMLElement>('[data-insp-heading]')?.focus({ preventScroll: true })
    // Reveal the panel, not just its heading at the fold. Leave an already visible
    // docked inspector in place, even when the map beside it is taller than the screen.
    if (sidebar) {
      sidebar.scrollIntoView({
        block: sidebar.getBoundingClientRect().top < 0 ? 'start' : 'nearest'
      })
    }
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
      // Another Worker is another context: ask in chat, so the model answers with a new card.
      if (action.kind === 'ask-in-chat' && action.message) {
        await host.sendMessage(action.message).catch((error: unknown) => {
          setToolError(error instanceof Error ? error.message : 'Host declined the message.')
        })
      }
    },
    [host]
  )

  const sendDraft = useCallback(async () => {
    if (!draftState) {
      return
    }
    const msg = draftState.draft.message
    // The host may answer after another draft has opened: settle only the draft that was sent.
    const sentId = draftState.draft.id
    setDraftState((curr) => (curr ? { ...curr, status: 'sending', errorText: undefined } : null))
    try {
      await host.sendMessage(msg)
      setDraftState((curr) => (curr?.draft.id === sentId ? { ...curr, status: 'sent' } : curr))
    } catch (error) {
      setDraftState((curr) =>
        curr?.draft.id === sentId
          ? {
              ...curr,
              status: 'error',
              errorText: error instanceof Error ? error.message : 'Host declined the message.'
            }
          : curr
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
                <CheckCircleIcon size={14} weight="bold" aria-hidden="true" />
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
                <PaperPlaneRightIcon size={12} weight="bold" aria-hidden="true" />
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
              <CountBadge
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
            {model.reads.operations} reads · {formatShortDate(model.fetchedAt)}. Denied or partial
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
              <StatusPill state={model.observability.logs} />
            </div>
            <div className="wd-kv-row">
              <span>Workers Traces</span>
              <span className="wd-leader" aria-hidden="true" />
              <StatusPill state={model.observability.traces} />
            </div>
            <div className="wd-kv-row">
              <span>Version Previews</span>
              <span className="wd-leader" aria-hidden="true" />
              <StatusPill state={model.observability.previews} />
            </div>
          </div>

          {model.deployment && !model.deployment.isGradual ? (
            <div className="wd-sb-card">
              <DeployedLine deployment={model.deployment} />
              {model.deployment.previews.length > 0 ? (
                <div className="wd-fs-previews">
                  <span className="wd-sec-label">Preview URL</span>
                  {model.deployment.previews.map((p, idx) => (
                    <span key={idx} className="wd-mono wd-fs-preview-host">
                      <BreakableText text={p.hostPath} />
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : model.deployment ? (
            <div className="wd-sb-card">
              <div className="wd-deploy-top">
                <span className="wd-sec-label">Gradual ({model.deployment.splitLabel})</span>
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
                      <BreakableText text={p.hostPath} />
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
                host={host}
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
    let dashboardAction: GroundedAction | undefined = model.bindings.dashboardAction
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
              <CountBadge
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
            <GapIcon tone={model.coverage.tone} />
            <span>{coverageNote}. Missing entries do not mean none.</span>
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
                    <dd className="wd-mono wd-strong wd-break">
                      <BreakableText text={activeItem.bindingName} />
                    </dd>
                  </div>
                ) : null}
                {activeItem.status ? (
                  <div className="wd-detail-kv">
                    <dt>Status</dt>
                    <dd>
                      <StatusPill state={activeItem.status} />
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
                    <dt>{q.label}</dt>
                    <dd className="wd-mono wd-break">{safeText(q.value)}</dd>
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
                  host={host}
                  onRun={(a) => void runAction(a)}
                />
              ))}
              {draftActions.map((act) => (
                <FullscreenActionButton
                  key={act.id}
                  action={act}
                  host={host}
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
              {dashboardAction ? (
                <FullscreenActionButton
                  action={dashboardAction}
                  host={host}
                  primaryOverride={true}
                  onRun={(a) => void runAction(a)}
                />
              ) : null}
              {draftActions.map((act) => (
                <FullscreenActionButton
                  key={act.id}
                  action={act}
                  host={host}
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
      data-gap-tone={model.coverage.tone ?? undefined}
      aria-label={`Worker architecture map: ${model.workerName}`}
    >
      <header className="wd-head">
        <div className="wd-meta">
          <button
            type="button"
            className="wd-ghost"
            data-disclosure="toggle-inspector"
            aria-expanded={inspectorOpen}
            onClick={(event) => {
              const sidebar = sidebarRef.current
              if (sidebar && sidebar.getBoundingClientRect().top < window.innerHeight) {
                setInspectorOpen(false)
              } else {
                // An open but offscreen inspector needs revealing, not closing.
                returnFocusRef.current = event.currentTarget
                setInspectorOpen(true)
                setFocusTick((n) => n + 1)
              }
            }}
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
          {host.canOpenLinks ? (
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
          ) : null}
        </div>
      </header>

      {model.coverage.hasGaps && model.coverage.bannerText ? (
        <div className="wd-warn-strip" role="status" data-coverage-banner="">
          <GapIcon tone={model.coverage.tone} className="wd-warn-ico" />
          <span className="wd-warn-text">{model.coverage.bannerText}</span>
        </div>
      ) : null}

      <div className="wd-fs-layout" data-sidebar-open={inspectorOpen ? '' : undefined}>
        <div className="wd-fs-stage">
          <div className="wd-fs-canvas" data-inputs={activeInputs.length > 0 ? undefined : 'none'}>
            <FullscreenWires
              depKey={`${model.requestId}:${model.totalRelationships}:${inspectorOpen ? 'open' : 'closed'}`}
            />
            {activeInputs.length > 0 ? (
              <>
                <button
                  type="button"
                  className="wd-input-summary"
                  aria-expanded={inputsOpen}
                  onClick={() => setInputsOpen((open) => !open)}
                >
                  <span className="wd-sec-head">
                    <span className="wd-sec-title">Traffic in</span>
                    <span className="wd-muted">
                      {inputsOpen ? 'Hide inputs' : 'All inputs'}{' '}
                      <CaretDownIcon
                        size={12}
                        aria-hidden="true"
                        data-open={inputsOpen ? '' : undefined}
                        className="wd-disc-caret"
                      />
                    </span>
                  </span>
                  {!inputsOpen &&
                    activeInputs.map((group) => (
                      <span className="wd-summary-row" key={group.id}>
                        <span className="wd-muted">{group.label}</span>
                        <span>
                          {group.preview}
                          {group.incomplete ? ' · incomplete' : ''}
                        </span>
                      </span>
                    ))}
                </button>
                <div className="wd-fs-col wd-fs-col-in">
                  {activeInputs.map((group) => {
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
                            <CountBadge
                              text={group.badgeText}
                              count={group.count}
                              incomplete={group.incomplete}
                            />
                          </button>
                          {group.draftActions[0] && actionAvailable(group.draftActions[0], host) ? (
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
                              {group.incomplete ? group.coverageNote : 'None configured'}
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
                                          inspectorOpen && selectedItemId === item.id
                                            ? ''
                                            : undefined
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
                                          <BreakableText text={item.primaryText} />
                                        </span>
                                        {group.id === 'domains' && item.kind !== 'route' ? (
                                          <StatusPill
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
                                      <BreakableText text={item.primaryText} />
                                    </span>
                                    {item.secondaryText && item.kind === 'serviceBinding' ? (
                                      <span className="wd-fs-meta" title={item.secondaryText}>
                                        {item.secondaryText}
                                      </span>
                                    ) : null}
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>

                <ArrowDownIcon className="wd-map-connector" size={16} aria-hidden="true" />
              </>
            ) : null}
            <div className="wd-fs-col wd-fs-col-mid">
              <div className="wd-service-shell" data-fs-worker="">
                <div className="wd-service-card">
                  <button
                    type="button"
                    className="wd-service-head"
                    data-fs-anchor=""
                    data-disclosure="inspect-worker"
                    onClick={() =>
                      selectAndInspect(
                        { kind: 'worker' },
                        `Inspecting Worker ${model.workerName} observability and deployment`
                      )
                    }
                  >
                    <WorkerIcon className="wd-code-ico" />
                    <span className="wd-service-name">{model.workerName}</span>
                    {/* The Worker is the inspected node, as a ring marks any other. */}
                    {showCanvasSelect && selection.kind === 'worker' ? <WorkerDot /> : null}
                  </button>
                  <div className="wd-service-sec">
                    <div className="wd-sec-label">Observability</div>
                    <div className="wd-kv-row">
                      <span>Workers Logs</span>
                      <span className="wd-leader" aria-hidden="true" />
                      <StatusPill state={model.observability.logs} />
                    </div>
                    <div className="wd-kv-row">
                      <span>Workers Traces</span>
                      <span className="wd-leader" aria-hidden="true" />
                      <StatusPill state={model.observability.traces} />
                    </div>
                  </div>
                  {model.deployment && !model.deployment.isGradual ? (
                    <div className="wd-service-sec">
                      <DeployedLine deployment={model.deployment} />
                      {model.deployment.previews.length > 0 ? (
                        <div className="wd-fs-previews">
                          <span className="wd-sec-label">Preview URL</span>
                          {model.deployment.previews.map((p, idx) => (
                            <span key={idx} className="wd-mono wd-fs-preview-host">
                              <BreakableText text={p.hostPath} />
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : model.deployment ? (
                    <div className="wd-service-sec">
                      <div className="wd-deploy-top">
                        <span className="wd-sec-label">Deployment</span>
                        <span className="wd-rollout-label">
                          Gradual {model.deployment.splitLabel}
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
                              <BreakableText text={p.hostPath} />
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <ArrowDownIcon className="wd-map-connector" size={16} aria-hidden="true" />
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
                    <CountBadge
                      text={model.bindings.badgeText}
                      count={model.bindings.count}
                      incomplete={model.bindings.incomplete}
                    />
                  </button>
                  {actionAvailable(model.bindings.addAction, host) ? (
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
                  ) : null}
                </div>
                <div className="wd-fs-body">
                  {groupedBindings.length === 0 ? (
                    <p className="wd-fs-empty">
                      {model.bindings.incomplete ? model.bindings.coverageNote : 'No bindings'}
                    </p>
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
                                <BindingPair item={item} />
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
                      <CountBadge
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
    </section>
  )
}

export function Diagram({
  diagram,
  host,
  displayMode
}: {
  diagram: WorkerDiagram
  host: HostBridge
  displayMode: 'inline' | 'fullscreen'
}) {
  const model = useMemo(() => buildCompactModel(diagram), [diagram])
  const [kbdMode, setKbdMode] = useState(false)
  // Below the family breakpoint the flow can't hold its two-dimensional shape: show the receipt in node shells.
  const wrapRef = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  // Measured before the first paint, so a narrow card never flashes the wide flow's fixed columns.
  useLayoutEffect(() => {
    const el = wrapRef.current
    if (!el) {
      return
    }
    // The wide flow reserves 232px for the Worker plus a 26px wire and node padding.
    // Leave at least 200px for the binding columns. Keep the skeleton breakpoint in sync.
    const flowMinWidth = 520
    setNarrow(el.getBoundingClientRect().width < flowMinWidth)
    const ro = new ResizeObserver(([entry]) => {
      if (entry) {
        setNarrow(entry.contentRect.width < flowMinWidth)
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
      {/* The card's own shape: Domains & routes and Triggers over the Worker and its Bindings. */}
      <div className="wd-skel-flow" aria-hidden="true">
        <div className="wd-skel-node" data-skel="urls">
          <span className="wd-skel-head">
            <span className="wd-skel-line wd-skel-w40" />
          </span>
          <span className="wd-skel-line wd-skel-w80" />
          <span className="wd-skel-line wd-skel-w60" />
        </div>
        <div className="wd-skel-node" data-skel="triggers">
          <span className="wd-skel-head">
            <span className="wd-skel-line wd-skel-w40" />
          </span>
          <span className="wd-skel-line wd-skel-w70" />
        </div>
        <div className="wd-skel-node" data-skel="worker">
          <span className="wd-skel-head">
            <span className="wd-skel-line wd-skel-w60" />
          </span>
          <span className="wd-skel-line wd-skel-w80" />
          <span className="wd-skel-line wd-skel-w70" />
        </div>
        <div className="wd-skel-node" data-skel="bindings">
          <span className="wd-skel-head">
            <span className="wd-skel-line wd-skel-w30" />
          </span>
          <span className="wd-skel-line wd-skel-w80" />
          <span className="wd-skel-line wd-skel-w70" />
          <span className="wd-skel-line wd-skel-w60" />
        </div>
      </div>
      <footer className="wd-footer">
        <span className="wd-footer-note" role="status">
          {scriptName
            ? `Reading ${safeText(scriptName)}: domains, triggers, observability and bindings…`
            : 'Reading domains, triggers, observability and bindings…'}
        </span>
      </footer>
    </section>
  )
}

export function ErrorCard({
  scriptName,
  kind,
  message,
  onRetry,
  onSendList
}: {
  scriptName?: string
  kind: ErrorKind
  message: string
  onRetry?: () => void
  onSendList?: (draftMessage: string) => Promise<void>
}) {
  const [listState, setListState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle')
  const copy = shortStateCopy(kind, safeText(message))

  const listMessage = scriptName
    ? `List the Workers in my Cloudflare account so I can find the right Worker name instead of "${scriptName}".`
    : 'List the Workers in my Cloudflare account so I can choose which Worker to inspect.'

  const handleList = () => {
    if (!onSendList || listState === 'sending' || listState === 'sent') {
      return
    }
    setListState('sending')
    void onSendList(listMessage)
      .then(() => setListState('sent'))
      .catch(() => setListState('error'))
  }

  const action = onRetry
    ? { label: 'Try again', onClick: onRetry }
    : onSendList
      ? {
          label:
            listState === 'sending'
              ? 'Asking…'
              : listState === 'sent'
                ? 'Asked in chat'
                : 'List my Workers',
          onClick: handleList
        }
      : undefined

  return (
    <ShortState
      state={kind}
      tone={copy.tone}
      live={copy.tone === 'danger' ? 'alert' : 'status'}
      title={copy.title}
      subject={scriptName ? safeText(scriptName) : undefined}
      body={listState === 'error' ? `${copy.body} Couldn’t send the message to chat.` : copy.body}
      action={action}
    />
  )
}
