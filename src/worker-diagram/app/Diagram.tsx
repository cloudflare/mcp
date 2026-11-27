import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowSquareOutIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CodeIcon,
  CornersInIcon,
  CornersOutIcon,
  GitForkIcon,
  PaperPlaneRightIcon,
  PlusIcon,
  WarningCircleIcon
} from '@phosphor-icons/react'
import { CloudflareLogo } from '@cloudflare/kumo'
import {
  buildCompactModel,
  safeText,
  type CompactItem,
  type CompactWorkerModel,
  type DraftSpec,
  type GroundedAction,
  type InputGroup
} from './model'
import type { WorkerDiagram } from '../contract'
import { FullscreenWires } from './wires'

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

type InspectorView =
  | { kind: 'overview' }
  | { kind: 'group'; groupId: 'domains' | 'workers' | 'queues' | 'triggers'; selectedId?: string }
  | { kind: 'bindings'; selectedId?: string }
  | { kind: 'outputs'; selectedId?: string }
  | { kind: 'worker' }
  | { kind: 'coverage' }

type ViewState =
  | InspectorView
  | {
      kind: 'draft'
      draft: DraftSpec
      returnView: InspectorView
      status: 'preview' | 'sending' | 'sent' | 'error'
      errorText?: string
    }

interface FocusRecord {
  el: HTMLElement | null
  selector?: string
}

function captureFocusRecord(el: HTMLElement | null): FocusRecord {
  if (!el) return { el: null }
  const attrChecks: readonly [string, boolean][] = [
    ['data-action', true],
    ['data-node', true],
    ['data-binding', true],
    ['data-footer-draft', true],
    ['data-add-binding', false],
    ['data-open-details', false],
    ['data-show-all-bindings', false],
    ['data-collapse', false]
  ]
  for (const [attr, hasVal] of attrChecks) {
    const val = el.getAttribute(attr)
    if (val !== null) {
      return {
        el,
        selector: hasVal ? `[${attr}="${CSS.escape(val)}"]` : `[${attr}]`
      }
    }
  }
  return { el }
}

function formatShortDate(iso: string): string {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  } catch {
    return iso
  }
}

/** Allow clean line breaks after dots/slashes in long fullscreen hostnames without mid-word breaks. */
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
  items: readonly CompactItem[]
): readonly [string, readonly CompactItem[]][] {
  const map = new Map<string, CompactItem[]>()
  for (const item of items) {
    const list = map.get(item.subSection)
    if (list) list.push(item)
    else map.set(item.subSection, [item])
  }
  return Array.from(map.entries())
}

/** Stratus CountBadge: neutral-500 white text when > 0, neutral-200/800 at 0, amber on incomplete. */
function CountBadge({
  text,
  count,
  incomplete
}: {
  text: string
  count: number
  incomplete: boolean
}) {
  return (
    <span
      className="wd-count-badge"
      data-tone={incomplete ? 'warn' : count > 0 ? 'some' : 'zero'}
      aria-hidden="true"
    >
      {text}
    </span>
  )
}

function ObsBadge({ state }: { state: 'enabled' | 'disabled' | 'unknown' }) {
  const label = state === 'enabled' ? 'Enabled' : state === 'disabled' ? 'Disabled' : 'Unknown'
  return (
    <span className="wd-obs-badge" data-state={state}>
      <span className="wd-obs-dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  )
}

/** Rounded SVG bus connecting the 4 input nodes into the left-column Worker ServiceCard. */
function IncomingBusSvg() {
  return (
    <svg className="wd-bus-svg" viewBox="0 0 536 18" preserveAspectRatio="none" aria-hidden="true">
      {/* 4 input centers (~84, ~234, ~357, ~478) merge smoothly into Worker ServiceCard top center (~101) */}
      <path d="M 84 0 V 5 Q 84 9 88 9 H 97 Q 101 9 101 13 V 17" vectorEffect="non-scaling-stroke" />
      <path
        d="M 234 0 V 5 Q 234 9 230 9 H 105 Q 101 9 101 13 V 17"
        vectorEffect="non-scaling-stroke"
      />
      <path d="M 357 0 V 5 Q 357 9 353 9 H 230" vectorEffect="non-scaling-stroke" />
      <path d="M 478 0 V 5 Q 478 9 474 9 H 353" vectorEffect="non-scaling-stroke" />
      <path d="M 97 13 L 101 17 L 105 13" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function HorizontalArrowSvg() {
  return (
    <svg className="wd-h-arrow-svg" viewBox="0 0 16 14" aria-hidden="true">
      <path d="M 0 7 H 14" />
      <path d="M 10 3 L 14 7 L 10 11" />
    </svg>
  )
}

function VerticalArrowSvg() {
  return (
    <svg className="wd-v-arrow-svg" viewBox="0 0 14 12" aria-hidden="true">
      <path d="M 7 0 V 10" />
      <path d="M 3 6 L 7 10 L 11 6" />
    </svg>
  )
}

function ActionButton({
  action,
  busy,
  primaryOverride,
  onRun
}: {
  action: GroundedAction
  busy?: boolean
  primaryOverride?: boolean
  onRun: (action: GroundedAction, trigger: HTMLElement | null) => void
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
  return (
    <button
      type="button"
      className={isPrimary ? 'wd-btn wd-btn-primary' : 'wd-btn wd-btn-ghost'}
      data-action={action.id}
      disabled={busy}
      onClick={(e) => onRun(action, e.currentTarget)}
    >
      {icon}
      <span>{action.label}</span>
    </button>
  )
}

/** Master/detail inspector for Domains, Workers, Queues, Triggers, Bindings, or Outputs. */
function CollectionInspector({
  title,
  badgeText,
  count,
  incomplete,
  coverageNote,
  emptyText,
  emptyNote,
  items,
  selectedId,
  groupBySection,
  steadyHeight,
  onSelectId,
  headerDashboardAction,
  headerDraftActions,
  workerName,
  busyActionId,
  onRunAction
}: {
  title: string
  badgeText: string
  count: number
  incomplete: boolean
  coverageNote: string | null
  emptyText: string
  emptyNote?: string
  items: readonly CompactItem[]
  selectedId?: string
  groupBySection: boolean
  steadyHeight?: number
  onSelectId: (id: string) => void
  headerDashboardAction: GroundedAction
  headerDraftActions: readonly GroundedAction[]
  workerName: string
  busyActionId: string | null
  onRunAction: (action: GroundedAction, trigger: HTMLElement | null) => void
}) {
  const activeItem = items.find((i) => i.id === selectedId) ?? items[0] ?? null
  const listRef = useRef<HTMLDivElement>(null)
  const [fadeTop, setFadeTop] = useState(false)
  const [fadeBottom, setFadeBottom] = useState(false)

  const syncScrollFades = useCallback(() => {
    const el = listRef.current
    if (!el) return
    setFadeTop(el.scrollTop > 2)
    setFadeBottom(
      el.scrollHeight > el.clientHeight + 2 && el.scrollTop + el.clientHeight < el.scrollHeight - 2
    )
  }, [])

  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    syncScrollFades()
    const ro = new ResizeObserver(syncScrollFades)
    ro.observe(el)
    return () => ro.disconnect()
  }, [items.length, steadyHeight, syncScrollFades])

  const sections = useMemo(
    () => (groupBySection ? groupItemsBySection(items) : null),
    [groupBySection, items]
  )

  const renderMasterRow = (item: CompactItem, grouped: boolean) => {
    const isSelected = activeItem?.id === item.id
    const showSubLine = !grouped
    return (
      <button
        key={item.id}
        type="button"
        role="option"
        aria-selected={isSelected}
        className={grouped ? 'wd-master-row wd-master-row-compact' : 'wd-master-row'}
        data-selected={isSelected ? '' : undefined}
        data-master-item={item.bindingName ?? item.id}
        onClick={() => onSelectId(item.id)}
      >
        <span className="wd-master-top">
          <span className="wd-master-primary">
            {item.bindingName ? (
              <>
                <span className="wd-mono wd-strong">{item.bindingName}</span>
                <span className="wd-muted"> → </span>
                <span>{item.primaryText}</span>
              </>
            ) : (
              <span className={item.kind === 'route' || item.kind === 'schedule' ? 'wd-mono' : ''}>
                {item.primaryText}
              </span>
            )}
          </span>
          {item.status === 'disabled' ? (
            <span className="wd-tag" data-state="disabled">
              Off
            </span>
          ) : null}
          {item.unresolvedName ? (
            <span className="wd-tag" data-state="unknown">
              Name unknown
            </span>
          ) : null}
        </span>
        {showSubLine ? (
          <span className="wd-master-sub">
            {item.subSection}
            {item.secondaryText && !item.unresolvedName ? ` · ${item.secondaryText}` : ''}
          </span>
        ) : null}
      </button>
    )
  }

  return (
    <div
      className="wd-insp-panel"
      data-inspector=""
      style={steadyHeight ? { height: steadyHeight } : undefined}
    >
      <div className="wd-insp-bar">
        <div className="wd-insp-heading">
          <h2 className="wd-insp-title" tabIndex={-1} data-focus-heading="">
            {title}
          </h2>
          <CountBadge text={badgeText} count={count} incomplete={incomplete} />
        </div>
        <div className="wd-insp-bar-acts">
          {headerDraftActions.map((act) => (
            <ActionButton key={act.id} action={act} primaryOverride={false} onRun={onRunAction} />
          ))}
          {items.length === 0 ? (
            <ActionButton
              action={headerDashboardAction}
              primaryOverride={true}
              onRun={onRunAction}
            />
          ) : null}
        </div>
      </div>

      {incomplete && coverageNote ? (
        <p className="wd-insp-warn" role="status">
          <WarningCircleIcon size={13} weight="bold" aria-hidden="true" />
          <span>Incomplete scan: {coverageNote}. Missing entries do not mean none.</span>
        </p>
      ) : null}

      {items.length === 0 ? (
        <div className="wd-insp-empty-box">
          <p className="wd-insp-empty">{emptyText}</p>
          {emptyNote ? <p className="wd-insp-empty-sub">{emptyNote}</p> : null}
        </div>
      ) : (
        <div className="wd-split-insp">
          <div
            className="wd-master-wrap"
            data-fade-top={fadeTop ? '' : undefined}
            data-fade-bottom={fadeBottom ? '' : undefined}
          >
            <div
              ref={listRef}
              className="wd-master-list"
              role="listbox"
              aria-label={title}
              onScroll={syncScrollFades}
            >
              {sections
                ? sections.map(([secLabel, secItems]) => (
                    <div className="wd-master-group" key={secLabel}>
                      <div className="wd-master-sec">{secLabel}</div>
                      {secItems.map((item) => renderMasterRow(item, true))}
                    </div>
                  ))
                : items.map((item) => renderMasterRow(item, false))}
            </div>
            {fadeTop ? (
              <span className="wd-scroll-fade wd-scroll-fade-top" aria-hidden="true" />
            ) : null}
            {fadeBottom ? (
              <span className="wd-scroll-fade wd-scroll-fade-bottom" aria-hidden="true" />
            ) : null}
          </div>

          {activeItem ? (
            <div className="wd-detail-pane" data-detail-pane="">
              <div className="wd-detail-kicker">{activeItem.typeLabel}</div>
              <div className="wd-detail-name wd-break">{activeItem.primaryText}</div>
              <dl className="wd-detail-dl">
                {activeItem.bindingName ? (
                  <div className="wd-detail-kv">
                    <dt>Binding</dt>
                    <dd className="wd-mono">{activeItem.bindingName}</dd>
                  </div>
                ) : null}
                {activeItem.status ? (
                  <div className="wd-detail-kv">
                    <dt>Status</dt>
                    <dd>
                      <ObsBadge state={activeItem.status} />
                    </dd>
                  </div>
                ) : null}
                <div className="wd-detail-kv">
                  <dt>Direction</dt>
                  <dd className="wd-break">
                    {activeItem.group === 'bindings' || activeItem.group === 'outputs'
                      ? `${workerName} → ${activeItem.primaryText}`
                      : `${activeItem.primaryText} → ${workerName}`}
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
                <p className="wd-insp-warn" role="status">
                  <WarningCircleIcon size={13} weight="bold" aria-hidden="true" />
                  <span>
                    Friendly name unavailable ({activeItem.unresolvedReason}); showing resource ID.
                  </span>
                </p>
              ) : null}

              {emptyNote ? <p className="wd-insp-empty-sub">{emptyNote}</p> : null}

              <div className="wd-detail-actions">
                {activeItem.actions.map((act) => (
                  <ActionButton
                    key={act.id}
                    action={act}
                    busy={busyActionId === act.id}
                    onRun={onRunAction}
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

function WorkerInspectorView({
  model,
  steadyHeight,
  onRunAction
}: {
  model: CompactWorkerModel
  steadyHeight?: number
  onRunAction: (action: GroundedAction, trigger: HTMLElement | null) => void
}) {
  const { observability, deployment } = model
  return (
    <div
      className="wd-insp-panel"
      data-inspector=""
      style={steadyHeight ? { height: steadyHeight } : undefined}
    >
      <div className="wd-insp-bar">
        <div className="wd-insp-heading">
          <h2 className="wd-insp-title" tabIndex={-1} data-focus-heading="">
            Observability &amp; deployment
          </h2>
        </div>
        <div className="wd-insp-bar-acts">
          {model.workerActions.map((act) => (
            <ActionButton key={act.id} action={act} onRun={onRunAction} />
          ))}
        </div>
      </div>

      <div className="wd-worker-insp-grid">
        <div className="wd-insp-card">
          <div className="wd-insp-card-title">Observability</div>
          <div className="wd-kv-row">
            <span>Workers Logs</span>
            <span className="wd-leader" aria-hidden="true" />
            <ObsBadge state={observability.logs} />
          </div>
          <div className="wd-kv-row">
            <span>Workers Traces</span>
            <span className="wd-leader" aria-hidden="true" />
            <ObsBadge state={observability.traces} />
          </div>
          <div className="wd-kv-row">
            <span>Version Previews</span>
            <span className="wd-leader" aria-hidden="true" />
            <ObsBadge state={observability.previews} />
          </div>
        </div>

        <div className="wd-insp-card">
          <div className="wd-insp-card-title">
            <span>
              {deployment?.isGradual
                ? `Gradual deployment (${deployment.splitLabel})`
                : 'Active deployment'}
            </span>
            {deployment ? (
              <span className="wd-muted">{formatShortDate(deployment.createdOn)}</span>
            ) : null}
          </div>
          {deployment ? (
            <>
              <div className="wd-split-bar" aria-hidden="true">
                {deployment.versions.map((v, idx) => (
                  <span
                    key={v.id}
                    className={
                      idx === 0 ? 'wd-split-seg wd-split-primary' : 'wd-split-seg wd-split-alt'
                    }
                    style={{ width: `${Math.max(v.percentage, 5)}%` }}
                  />
                ))}
              </div>
              <div className="wd-ver-list">
                {deployment.versions.map((v, idx) => (
                  <span key={v.id} className="wd-ver-chip">
                    <span
                      className={
                        idx === 0 ? 'wd-ver-dot wd-ver-dot-primary' : 'wd-ver-dot wd-ver-dot-alt'
                      }
                    />
                    <span className="wd-mono">{v.shortId}</span>
                    <span>{v.percentage}%</span>
                  </span>
                ))}
              </div>
              {deployment.previews.length > 0 ? (
                <div className="wd-preview-urls">
                  <div className="wd-detail-kicker">Preview URLs</div>
                  {deployment.previews.map((p, idx) => (
                    <div key={idx} className="wd-preview-row">
                      <span className="wd-mono wd-truncate">{p.hostPath}</span>
                      <span className="wd-muted">
                        {p.versionShort} ({p.percentage}%)
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <p className="wd-insp-empty">Deployment metadata unavailable.</p>
          )}
        </div>
      </div>
    </div>
  )
}

function CoverageInspectorView({
  model,
  steadyHeight
}: {
  model: CompactWorkerModel
  steadyHeight?: number
}) {
  const sorted = useMemo(
    () =>
      [...model.coverage.items].sort((a, b) => {
        const rank = (x: typeof a) => (x.isGap ? 0 : x.isUnsupported ? 1 : 2)
        return rank(a) - rank(b)
      }),
    [model.coverage.items]
  )
  const completeCount = model.coverage.items.filter((i) => !i.isGap && !i.isUnsupported).length
  return (
    <div
      className="wd-insp-panel"
      data-inspector=""
      style={steadyHeight ? { height: steadyHeight } : undefined}
    >
      <div className="wd-insp-bar">
        <div className="wd-insp-heading">
          <h2 className="wd-insp-title" tabIndex={-1} data-focus-heading="">
            Coverage &amp; snapshot
          </h2>
          <CountBadge
            text={`${completeCount}/${model.coverage.items.length}`}
            count={completeCount}
            incomplete={model.coverage.hasGaps}
          />
        </div>
        <span className="wd-muted wd-meta-inline">
          {model.reads.attempts} reads · {formatShortDate(model.fetchedAt)}
        </span>
      </div>
      <p className="wd-insp-empty">
        Configured one-hop connections, not observed traffic. Denied, partial, or failed checks
        never mean absence.
      </p>
      <div className="wd-cov-grid">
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
    </div>
  )
}

function DraftPreviewView({
  draft,
  workerName,
  status,
  errorText,
  steadyHeight,
  onCancel,
  onSend
}: {
  draft: DraftSpec
  workerName?: string
  status: 'preview' | 'sending' | 'sent' | 'error'
  errorText?: string
  steadyHeight?: number
  onCancel: () => void
  onSend: () => void
}) {
  const receiptRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (status === 'sent') {
      receiptRef.current?.focus({ preventScroll: true })
    }
  }, [status])

  return (
    <div
      className="wd-insp-panel wd-draft-panel"
      data-draft-preview=""
      style={steadyHeight ? { height: steadyHeight } : undefined}
    >
      <div className="wd-draft-head">
        <h2 className="wd-insp-title" tabIndex={-1} data-focus-heading="">
          Draft: {draft.title}
        </h2>
        <span className="wd-muted wd-draft-note">
          Review before sending to chat. The app does not modify your Worker.
        </span>
      </div>

      <div className="wd-draft-box" role="region" aria-label="Drafted chat message">
        {draft.message}
      </div>

      {workerName ? (
        <div className="wd-draft-meta">
          <span>
            Target Worker: <span className="wd-mono wd-strong">{workerName}</span>
          </span>
          <span>Confirmation required before any change</span>
        </div>
      ) : null}

      <div className="wd-draft-foot">
        {status === 'sent' ? (
          <div
            ref={receiptRef}
            tabIndex={-1}
            className="wd-draft-receipt"
            role="status"
            data-draft-sent=""
          >
            <span className="wd-receipt-ok">
              <CheckCircleIcon size={15} weight="fill" aria-hidden="true" />
              <span>Asked in chat · the app changed nothing</span>
            </span>
            <button type="button" className="wd-btn wd-btn-ghost" onClick={onCancel}>
              Back to diagram
            </button>
          </div>
        ) : (
          <div className="wd-draft-acts">
            {status === 'error' && errorText ? (
              <span className="wd-danger-text wd-draft-err" role="alert">
                {errorText}
              </span>
            ) : null}
            <div className="wd-draft-btns">
              <button
                type="button"
                className="wd-btn wd-btn-ghost"
                data-draft-cancel=""
                disabled={status === 'sending'}
                onClick={onCancel}
              >
                Cancel
              </button>
              <button
                type="button"
                className="wd-btn wd-btn-primary"
                data-draft-send=""
                disabled={status === 'sending'}
                onClick={onSend}
              >
                {status === 'sending' ? (
                  <span className="wd-spin wd-spin-sm" aria-hidden="true" />
                ) : (
                  <PaperPlaneRightIcon size={12} weight="fill" aria-hidden="true" />
                )}
                <span>{status === 'sending' ? 'Sending…' : 'Send to chat'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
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
  const [view, setView] = useState<ViewState>({ kind: 'overview' })
  const [collapsed, setCollapsed] = useState(false)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [toolError, setToolError] = useState<string | null>(null)
  const [steadyHeight, setSteadyHeight] = useState<number | undefined>(undefined)
  const [kbdMode, setKbdMode] = useState(false)

  const cardRef = useRef<HTMLElement>(null)
  const overviewRef = useRef<HTMLDivElement>(null)
  const focusStackRef = useRef<FocusRecord[]>([])
  const pendingFocusRef = useRef<'heading' | 'restore' | null>(null)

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

  useEffect(() => {
    setView({ kind: 'overview' })
    setCollapsed(false)
    setBusyActionId(null)
    setToolError(null)
    setSteadyHeight(undefined)
    focusStackRef.current = []
    pendingFocusRef.current = null
  }, [diagram.requestId, diagram.worker.name])

  useEffect(() => {
    if (displayMode === 'fullscreen') {
      setSteadyHeight(undefined)
      setCollapsed(false)
    }
  }, [displayMode])

  const viewFocusKey =
    view.kind === 'group'
      ? `group:${view.groupId}`
      : view.kind === 'draft'
        ? `draft:${view.draft.id}`
        : view.kind

  useLayoutEffect(() => {
    const action = pendingFocusRef.current
    if (!action) return
    pendingFocusRef.current = null
    if (action === 'heading') {
      cardRef.current
        ?.querySelector<HTMLElement>('[data-focus-heading]')
        ?.focus({ preventScroll: true })
      return
    }
    const record = focusStackRef.current.pop()
    if (record?.el && record.el.isConnected) {
      record.el.focus({ preventScroll: true })
      return
    }
    if (record?.selector) {
      const found = cardRef.current?.querySelector<HTMLElement>(record.selector)
      if (found) {
        found.focus({ preventScroll: true })
        return
      }
    }
    cardRef.current
      ?.querySelector<HTMLElement>('[data-focus-heading], [data-collapse], [data-node="domains"]')
      ?.focus({ preventScroll: true })
  }, [viewFocusKey])

  const measureOverviewHeight = useCallback(() => {
    if (displayMode !== 'inline' || !overviewRef.current) return
    const h = Math.round(overviewRef.current.getBoundingClientRect().height)
    if (h > 0) setSteadyHeight(h)
  }, [displayMode])

  const closeToOverview = useCallback(() => {
    setToolError(null)
    pendingFocusRef.current = 'restore'
    setView((curr) => {
      if (curr.kind === 'draft' && curr.returnView.kind !== 'overview') {
        return curr.returnView
      }
      return { kind: 'overview' }
    })
  }, [])

  useEffect(() => {
    if (view.kind === 'overview') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeToOverview()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [view.kind, closeToOverview])

  const openInspector = useCallback(
    (next: InspectorView, contextText: string, trigger?: HTMLElement | null) => {
      if (view.kind === 'overview') {
        measureOverviewHeight()
      }
      focusStackRef.current.push(
        captureFocusRecord(trigger ?? (document.activeElement as HTMLElement | null))
      )
      pendingFocusRef.current = 'heading'
      setCollapsed(false)
      setToolError(null)
      setView(next)
      void host.updateModelContext(contextText).catch(() => undefined)
    },
    [host, measureOverviewHeight, view.kind]
  )

  const openDraft = useCallback(
    (draft: DraftSpec, trigger?: HTMLElement | null) => {
      const returnView: InspectorView = view.kind === 'draft' ? view.returnView : view
      if (view.kind === 'overview') {
        measureOverviewHeight()
      }
      focusStackRef.current.push(
        captureFocusRecord(trigger ?? (document.activeElement as HTMLElement | null))
      )
      pendingFocusRef.current = 'heading'
      setCollapsed(false)
      setToolError(null)
      setView({ kind: 'draft', draft, returnView, status: 'preview' })
    },
    [measureOverviewHeight, view]
  )

  const runAction = useCallback(
    async (action: GroundedAction, trigger?: HTMLElement | null) => {
      setToolError(null)
      if (action.kind === 'open-link' && action.url) {
        await host.openLink(action.url).catch(() => undefined)
        return
      }
      if (action.kind === 'draft' && action.draft) {
        openDraft(action.draft, trigger ?? (document.activeElement as HTMLElement | null))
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
    [host, model.accountId, onNavigateDiagram, openDraft]
  )

  const sendActiveDraft = useCallback(async () => {
    if (view.kind !== 'draft') return
    const draft = view.draft
    setView((curr) =>
      curr.kind === 'draft' ? { ...curr, status: 'sending', errorText: undefined } : curr
    )
    try {
      await host.sendMessage(draft.message)
      setView((curr) => (curr.kind === 'draft' ? { ...curr, status: 'sent' } : curr))
    } catch (err) {
      setView((curr) =>
        curr.kind === 'draft'
          ? {
              ...curr,
              status: 'error',
              errorText: err instanceof Error ? err.message : 'Host declined the message.'
            }
          : curr
      )
    }
  }, [host, view])

  const activeGroup: InputGroup | null =
    view.kind === 'group' ? (model.inputs.find((g) => g.id === view.groupId) ?? null) : null

  const crumbLabel =
    view.kind === 'group' && activeGroup
      ? activeGroup.label
      : view.kind === 'bindings'
        ? 'Bindings'
        : view.kind === 'outputs'
          ? 'Tails & DLQ'
          : view.kind === 'worker'
            ? 'Worker'
            : view.kind === 'coverage'
              ? 'Coverage'
              : view.kind === 'draft'
                ? 'Draft'
                : null

  const groupedFullscreenBindings = useMemo(
    () => groupItemsBySection(model.bindings.items),
    [model.bindings.items]
  )
  const groupedFullscreenOutputs = useMemo(
    () => groupItemsBySection(model.outputs.items),
    [model.outputs.items]
  )

  const isDrilled = view.kind !== 'overview'
  const activeSteadyHeight = displayMode === 'inline' ? steadyHeight : undefined

  return (
    <section
      ref={cardRef}
      className="wd"
      data-display={displayMode}
      data-view={view.kind}
      data-collapsed={collapsed && !isDrilled ? '' : undefined}
      data-kbd={kbdMode ? '' : undefined}
      data-incomplete={model.coverage.hasGaps ? '' : undefined}
      aria-label={`Worker architecture: ${model.workerName}`}
    >
      {/* ── Family Title Line (15/20 500, 0.75em baseline CF mark, 40px glyph/text edge) ── */}
      <header className="wd-head">
        {isDrilled ? (
          <button
            type="button"
            className="wd-glyph"
            data-back=""
            aria-label="Back to overview"
            title="Back to overview (Esc)"
            onClick={closeToOverview}
          >
            <ArrowLeftIcon size={14} weight="bold" aria-hidden="true" />
          </button>
        ) : backWorkerName && onNavigateBack ? (
          <button
            type="button"
            className="wd-glyph"
            data-back-worker=""
            aria-label={`Back to ${backWorkerName}`}
            title={`Back to ${backWorkerName}`}
            onClick={onNavigateBack}
          >
            <ArrowLeftIcon size={14} weight="bold" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="wd-glyph"
            data-collapse=""
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand architecture diagram' : 'Collapse architecture diagram'}
            title={collapsed ? 'Expand diagram' : 'Collapse diagram'}
            onClick={() => setCollapsed((c) => !c)}
          >
            <CaretRightIcon
              size={12}
              weight="bold"
              className="wd-caret"
              data-open={!collapsed || undefined}
              aria-hidden="true"
            />
          </button>
        )}

        <h1 className="wd-title">
          <CloudflareLogo variant="glyph" aria-hidden="true" className="wd-mark" />
          <span className="wd-titletext">{model.workerName}</span>
          {crumbLabel ? <span className="wd-crumb">/ {crumbLabel}</span> : null}
        </h1>

        <div className="wd-meta">
          <span className="wd-count">{model.headerCountLabel}</span>
          <span className="wd-head-icons">
            {host.canFullscreen ? (
              <button
                type="button"
                className="wd-ib"
                data-fs=""
                aria-label={
                  displayMode === 'fullscreen' ? 'Exit fullscreen' : 'Open fullscreen diagram'
                }
                title={displayMode === 'fullscreen' ? 'Exit fullscreen' : 'Fullscreen diagram'}
                onClick={() =>
                  void host
                    .requestDisplayMode(displayMode === 'fullscreen' ? 'inline' : 'fullscreen')
                    .catch(() => undefined)
                }
              >
                {displayMode === 'fullscreen' ? (
                  <CornersInIcon size={15} weight="regular" aria-hidden="true" />
                ) : (
                  <CornersOutIcon size={15} weight="regular" aria-hidden="true" />
                )}
              </button>
            ) : null}
            <button
              type="button"
              className="wd-ib"
              data-open-dashboard=""
              aria-label={`Open ${model.workerName} in Cloudflare dashboard`}
              title="Open in Cloudflare dashboard"
              onClick={() => void host.openLink(model.workerUrls.overview).catch(() => undefined)}
            >
              <ArrowSquareOutIcon size={15} weight="regular" aria-hidden="true" />
            </button>
          </span>
        </div>
      </header>

      {/* ── Collapsed One-Line Summary (Item 9: real disclosure caret control) ── */}
      {collapsed && !isDrilled ? (
        <div className="wd-collapsed-bar" data-collapsed-summary="">
          <span className="wd-collapsed-text">{model.collapsedSummary}</span>
          <button type="button" className="wd-ghost" onClick={() => setCollapsed(false)}>
            Expand
          </button>
        </div>
      ) : null}

      {/* ── Drilled Views (steady height matches measured overview body height) ── */}
      {view.kind === 'draft' ? (
        <DraftPreviewView
          draft={view.draft}
          workerName={model.workerName}
          status={view.status}
          errorText={view.errorText}
          steadyHeight={activeSteadyHeight}
          onCancel={closeToOverview}
          onSend={() => void sendActiveDraft()}
        />
      ) : view.kind === 'group' && activeGroup ? (
        <CollectionInspector
          title={activeGroup.label}
          badgeText={activeGroup.badgeText}
          count={activeGroup.count}
          incomplete={activeGroup.incomplete}
          coverageNote={activeGroup.coverageNote}
          emptyText={
            activeGroup.incomplete
              ? `0 returned, but scan was incomplete (${activeGroup.coverageNote}).`
              : `No ${activeGroup.label.toLowerCase()} configured on ${model.workerName}.`
          }
          emptyNote={activeGroup.emptyNote}
          items={activeGroup.items}
          selectedId={view.selectedId}
          groupBySection={true}
          steadyHeight={activeSteadyHeight}
          onSelectId={(id) => setView({ kind: 'group', groupId: activeGroup.id, selectedId: id })}
          headerDashboardAction={activeGroup.dashboardAction}
          headerDraftActions={activeGroup.draftActions}
          workerName={model.workerName}
          busyActionId={busyActionId}
          onRunAction={runAction}
        />
      ) : view.kind === 'bindings' ? (
        <CollectionInspector
          title="Bindings"
          badgeText={model.bindings.badgeText}
          count={model.bindings.count}
          incomplete={model.bindings.incomplete}
          coverageNote={model.bindings.coverageNote}
          emptyText={
            model.bindings.incomplete
              ? `0 returned, but scan was incomplete (${model.bindings.coverageNote}).`
              : `No bindings configured on ${model.workerName}.`
          }
          items={model.bindings.items}
          selectedId={view.selectedId}
          groupBySection={false}
          steadyHeight={activeSteadyHeight}
          onSelectId={(id) => setView({ kind: 'bindings', selectedId: id })}
          headerDashboardAction={model.bindings.dashboardAction}
          headerDraftActions={[model.bindings.addAction]}
          workerName={model.workerName}
          busyActionId={busyActionId}
          onRunAction={runAction}
        />
      ) : view.kind === 'outputs' ? (
        <CollectionInspector
          title="Tails & dead-letter queues"
          badgeText={model.outputs.badgeText}
          count={model.outputs.count}
          incomplete={model.outputs.incomplete}
          coverageNote={model.outputs.coverageNote}
          emptyText="No outgoing tails or dead-letter queues configured."
          items={model.outputs.items}
          selectedId={view.selectedId}
          groupBySection={true}
          steadyHeight={activeSteadyHeight}
          onSelectId={(id) => setView({ kind: 'outputs', selectedId: id })}
          headerDashboardAction={model.outputs.dashboardAction}
          headerDraftActions={[]}
          workerName={model.workerName}
          busyActionId={busyActionId}
          onRunAction={runAction}
        />
      ) : view.kind === 'worker' ? (
        <WorkerInspectorView
          model={model}
          steadyHeight={activeSteadyHeight}
          onRunAction={runAction}
        />
      ) : view.kind === 'coverage' ? (
        <CoverageInspectorView model={model} steadyHeight={activeSteadyHeight} />
      ) : null}

      {/* ── Overview Body (kept mounted with `hidden` while drilled so opener focus restores cleanly) ── */}
      <div ref={overviewRef} className="wd-overview-wrap" hidden={isDrilled || collapsed}>
        {/* Incomplete coverage notice (S6 only; says count once; single Coverage button sits in footer) */}
        {model.coverage.hasGaps && model.coverage.bannerText ? (
          <div className="wd-warn-strip" role="status" data-coverage-banner="">
            <WarningCircleIcon size={13} weight="fill" className="wd-warn-ico" aria-hidden="true" />
            <span className="wd-warn-text">{model.coverage.bannerText}</span>
          </div>
        ) : null}

        {displayMode === 'fullscreen' ? (
          /* ── Fullscreen Horizontal 3-Column Stratus Canvas (S9) ── */
          <div className="wd-fs-canvas">
            <FullscreenWires
              depKey={`${model.requestId}:${model.totalRelationships}:${displayMode}`}
            />
            <div className="wd-fs-col wd-fs-col-in">
              {model.inputs.map((group) => {
                const grouped = groupItemsBySection(group.items)
                const showSections = group.id === 'domains' || grouped.length > 1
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
                        onClick={(e) =>
                          openInspector(
                            { kind: 'group', groupId: group.id },
                            `Inspecting ${group.label} for Worker ${model.workerName}`,
                            e.currentTarget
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
                      {group.draftActions[0] ? (
                        <button
                          type="button"
                          className="wd-mini-add"
                          aria-label={group.draftActions[0].label}
                          title={group.draftActions[0].label}
                          onClick={(e) => void runAction(group.draftActions[0]!, e.currentTarget)}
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
                                    onClick={(e) =>
                                      openInspector(
                                        { kind: 'group', groupId: group.id, selectedId: item.id },
                                        `Inspecting ${item.typeLabel} ${item.primaryText} on ${model.workerName}`,
                                        e.currentTarget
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
                                    {item.status === 'disabled' ? (
                                      <span className="wd-tag" data-state="disabled">
                                        Off
                                      </span>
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
                                onClick={(e) =>
                                  openInspector(
                                    { kind: 'group', groupId: group.id, selectedId: item.id },
                                    `Inspecting ${item.typeLabel} ${item.primaryText} on ${model.workerName}`,
                                    e.currentTarget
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
                    data-node="worker"
                    onClick={(e) =>
                      openInspector(
                        { kind: 'worker' },
                        `Inspecting Worker ${model.workerName} observability and deployment`,
                        e.currentTarget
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
                      <ObsBadge state={model.observability.logs} />
                    </div>
                    <div className="wd-kv-row">
                      <span>Workers Traces</span>
                      <span className="wd-leader" aria-hidden="true" />
                      <ObsBadge state={model.observability.traces} />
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
                    onClick={(e) =>
                      openInspector(
                        { kind: 'bindings' },
                        `Inspecting Bindings for Worker ${model.workerName}`,
                        e.currentTarget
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
                  <button
                    type="button"
                    className="wd-mini-add"
                    aria-label="Add binding"
                    title="Add binding"
                    onClick={(e) => void runAction(model.bindings.addAction, e.currentTarget)}
                  >
                    <PlusIcon size={12} weight="bold" aria-hidden="true" />
                  </button>
                </div>
                <div className="wd-fs-body">
                  {groupedFullscreenBindings.length === 0 ? (
                    <p className="wd-fs-empty">No bindings configured</p>
                  ) : (
                    groupedFullscreenBindings.map(([sec, items]) => (
                      <div className="wd-fs-bsec" key={sec}>
                        <div className="wd-sec-label">{sec}</div>
                        <ul className="wd-fs-list">
                          {items.map((item) => (
                            <li key={item.id}>
                              <button
                                type="button"
                                className="wd-fs-brow"
                                onClick={(e) =>
                                  openInspector(
                                    { kind: 'bindings', selectedId: item.id },
                                    `Inspecting binding ${item.bindingName ?? item.primaryText} on ${model.workerName}`,
                                    e.currentTarget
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
                      onClick={(e) =>
                        openInspector(
                          { kind: 'outputs' },
                          `Inspecting Tails and DLQs for Worker ${model.workerName}`,
                          e.currentTarget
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
                    {groupedFullscreenOutputs.map(([sec, items]) => (
                      <div className="wd-fs-bsec" key={sec}>
                        <div className="wd-sec-label">{sec}</div>
                        <ul className="wd-fs-list">
                          {items.map((item) => (
                            <li key={item.id}>
                              <button
                                type="button"
                                className="wd-fs-row-flat"
                                onClick={(e) =>
                                  openInspector(
                                    { kind: 'outputs', selectedId: item.id },
                                    `Inspecting ${item.typeLabel} ${item.primaryText} on ${model.workerName}`,
                                    e.currentTarget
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
        ) : (
          /* ── Inline Compact 2-Column Stratus Architecture (Target S1 ≤ 420px, S3 ≤ 560px, S5 ≤ 480px) ── */
          <div className="wd-canvas">
            {/* Row 1: 4 Stratus Expandable Input Nodes */}
            <div className="wd-in-grid" role="group" aria-label="Incoming connections">
              {model.inputs.map((group) => (
                <div
                  className="wd-in-shell"
                  key={group.id}
                  data-incomplete={group.incomplete ? '' : undefined}
                >
                  <button
                    type="button"
                    className="wd-in-face"
                    data-node={group.id}
                    aria-label={`${group.label}: ${group.incomplete ? `incomplete (${group.badgeText})` : group.badgeText}. ${group.preview}`}
                    onClick={(e) =>
                      openInspector(
                        { kind: 'group', groupId: group.id },
                        `Inspecting ${group.label} (${group.badgeText}) for Worker ${model.workerName}`,
                        e.currentTarget
                      )
                    }
                  >
                    <span className="wd-in-head">
                      <span className="wd-in-label">{group.label}</span>
                      <CountBadge
                        text={group.badgeText}
                        count={group.count}
                        incomplete={group.incomplete}
                      />
                    </span>
                    <span className="wd-in-preview">
                      <span className={group.previewMono ? 'wd-in-lead wd-mono' : 'wd-in-lead'}>
                        {group.previewLead}
                      </span>
                      {group.previewMore ? (
                        <span className="wd-in-more">{group.previewMore}</span>
                      ) : null}
                    </span>
                  </button>
                </div>
              ))}
            </div>

            <div className="wd-bus-wrap" aria-hidden="true">
              <IncomingBusSvg />
            </div>

            {/* Row 2: Left ServiceCard (+ Tails & DLQ) | Horizontal Arrow | Right Bindings */}
            <div className="wd-body-2col">
              <div className="wd-left-col">
                <div className="wd-service-shell">
                  <div className="wd-service-card">
                    <button
                      type="button"
                      className="wd-service-head"
                      data-node="worker"
                      aria-label={`Inspect Worker ${model.workerName}: Logs ${model.observability.logs}, Traces ${model.observability.traces}${model.deployment?.splitLabel ? `, gradual rollout ${model.deployment.splitLabel}` : ''}`}
                      onClick={(e) =>
                        openInspector(
                          { kind: 'worker' },
                          `Inspecting Worker ${model.workerName} observability and deployment`,
                          e.currentTarget
                        )
                      }
                    >
                      <CodeIcon
                        size={14}
                        weight="bold"
                        className="wd-code-ico"
                        aria-hidden="true"
                      />
                      <span className="wd-service-name">{model.workerName}</span>
                      <span className="wd-live-dot" aria-hidden="true" />
                    </button>

                    <div className="wd-service-sec">
                      <div className="wd-kv-row">
                        <span>Workers Logs</span>
                        <span className="wd-leader" aria-hidden="true" />
                        <ObsBadge state={model.observability.logs} />
                      </div>
                      <div className="wd-kv-row">
                        <span>Workers Traces</span>
                        <span className="wd-leader" aria-hidden="true" />
                        <ObsBadge state={model.observability.traces} />
                      </div>
                    </div>

                    {model.deployment ? (
                      <div className="wd-service-sec wd-deploy-sec">
                        <div className="wd-deploy-top">
                          <span className="wd-deploy-lbl">Deployment</span>
                          <span
                            className={
                              model.deployment.isGradual ? 'wd-rollout-label' : 'wd-muted wd-tabnum'
                            }
                            data-rollout={model.deployment.isGradual ? '' : undefined}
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
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Desktop (560px): Tails & DLQ card directly under ServiceCard, matching Bindings bottom baseline */}
                {model.outputs.count > 0 || model.outputs.incomplete ? (
                  <div className="wd-out-desktop">
                    <div className="wd-out-arrow" aria-hidden="true">
                      <VerticalArrowSvg />
                    </div>
                    <div
                      className="wd-in-shell"
                      data-incomplete={model.outputs.incomplete ? '' : undefined}
                    >
                      <button
                        type="button"
                        className="wd-in-face"
                        data-node="outputs"
                        onClick={(e) =>
                          openInspector(
                            { kind: 'outputs' },
                            `Inspecting Tails and dead-letter queues for Worker ${model.workerName}`,
                            e.currentTarget
                          )
                        }
                      >
                        <span className="wd-in-head">
                          <span className="wd-in-label">
                            {model.outputs.items.some((i) => i.kind === 'deadLetter')
                              ? 'Tails & DLQ'
                              : 'Tail consumers'}
                          </span>
                          <CountBadge
                            text={model.outputs.badgeText}
                            count={model.outputs.count}
                            incomplete={model.outputs.incomplete}
                          />
                        </span>
                        <span className="wd-in-preview">
                          <span className="wd-in-lead">{model.outputs.preview}</span>
                        </span>
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="wd-mid-wire" aria-hidden="true">
                <HorizontalArrowSvg />
              </div>

              {/* Right column: Stratus Bindings Expandable Card */}
              <div
                className="wd-bind-shell"
                data-incomplete={model.bindings.incomplete ? '' : undefined}
              >
                <div className="wd-bind-head-face">
                  <button
                    type="button"
                    className="wd-bind-title-btn"
                    data-node="bindings"
                    onClick={(e) =>
                      openInspector(
                        { kind: 'bindings' },
                        `Inspecting Bindings for Worker ${model.workerName}`,
                        e.currentTarget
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
                  <button
                    type="button"
                    className="wd-head-add"
                    data-add-binding=""
                    onClick={(e) => openDraft(model.bindings.addAction.draft!, e.currentTarget)}
                  >
                    <PlusIcon size={12} weight="bold" aria-hidden="true" />
                    <span>Add binding</span>
                  </button>
                </div>

                <div className="wd-bind-body">
                  {model.bindings.items.length === 0 ? (
                    <div className="wd-bind-empty">
                      <span>
                        {model.bindings.incomplete
                          ? `0 returned (${model.bindings.coverageNote})`
                          : 'No bindings configured'}
                      </span>
                    </div>
                  ) : (
                    <>
                      {(() => {
                        const hasUnk = model.bindings.inlineItems.some(
                          (item) => item.unresolvedName
                        )
                        return (
                          <ul
                            className="wd-bind-list"
                            data-has-unk={hasUnk ? '' : undefined}
                            aria-label="Configured bindings"
                          >
                            {model.bindings.inlineItems.map((item) => (
                              <li key={item.id}>
                                <button
                                  type="button"
                                  className="wd-bind-row"
                                  data-binding={item.bindingName ?? item.id}
                                  title={`${item.typeLabel}: ${item.bindingName ?? ''} → ${item.primaryText}`}
                                  onClick={(e) =>
                                    openInspector(
                                      { kind: 'bindings', selectedId: item.id },
                                      `Inspecting binding ${item.bindingName ?? item.primaryText} (${item.typeLabel}) on ${model.workerName}`,
                                      e.currentTarget
                                    )
                                  }
                                >
                                  <span className="wd-b-type">{item.typeShort}</span>
                                  <span className="wd-b-name">{item.bindingName}</span>
                                  <span className="wd-b-arrow" aria-hidden="true">
                                    →
                                  </span>
                                  <span
                                    className={
                                      item.unresolvedName ? 'wd-b-target wd-mono' : 'wd-b-target'
                                    }
                                  >
                                    {item.primaryText}
                                  </span>
                                  {hasUnk ? (
                                    item.unresolvedName ? (
                                      <span className="wd-b-unk">name unknown</span>
                                    ) : (
                                      <span className="wd-b-unk-empty" aria-hidden="true" />
                                    )
                                  ) : null}
                                </button>
                              </li>
                            ))}
                          </ul>
                        )
                      })()}

                      {model.bindings.overflowCount > 0 ? (
                        <div className="wd-bind-more">
                          <span className="wd-bind-more-text">
                            +{model.bindings.overflowCount} more ({model.bindings.overflowSummary})
                          </span>
                          <button
                            type="button"
                            className="wd-link-btn"
                            data-show-all-bindings=""
                            onClick={(e) =>
                              openInspector(
                                { kind: 'bindings' },
                                `Inspecting all ${model.bindings.count} bindings for Worker ${model.workerName}`,
                                e.currentTarget
                              )
                            }
                          >
                            Show all {model.bindings.count}
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}

                  {/* Narrow (< 440px) docked Tails & DLQ strip to keep S3 ≤ 560px */}
                  {model.outputs.count > 0 || model.outputs.incomplete ? (
                    <button
                      type="button"
                      className="wd-out-narrow"
                      onClick={(e) =>
                        openInspector(
                          { kind: 'outputs' },
                          `Inspecting Tails and dead-letter queues for Worker ${model.workerName}`,
                          e.currentTarget
                        )
                      }
                    >
                      <span className="wd-b-type">Out</span>
                      <span className="wd-truncate">{model.outputs.preview}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {toolError ? (
        <p className="wd-tool-err" role="alert">
          {toolError}
        </p>
      ) : null}

      {/* ── Recessed Family Footer Band (say each count once; truthful coverage note) ── */}
      {!collapsed || isDrilled ? (
        <footer className="wd-footer">
          <span className="wd-footer-note">
            <span className="wd-wide-only">{model.coverage.footerPrimary}</span>
            <span className="wd-narrow-only">{model.coverage.footerNarrow}</span>
          </span>
          <div className="wd-footer-acts">
            {view.kind === 'overview' && model.footerDraftAction ? (
              <button
                type="button"
                className="wd-ghost"
                data-footer-draft={model.footerDraftAction.id}
                onClick={(e) => openDraft(model.footerDraftAction!.draft!, e.currentTarget)}
              >
                <span>{model.footerDraftAction.label}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="wd-ghost"
              data-open-details=""
              onClick={(e) =>
                view.kind === 'coverage'
                  ? closeToOverview()
                  : openInspector(
                      { kind: 'coverage' },
                      `Inspecting coverage for Worker ${model.workerName}`,
                      e.currentTarget
                    )
              }
            >
              <span>
                {view.kind === 'coverage'
                  ? 'Overview'
                  : model.coverage.hasGaps
                    ? 'Coverage'
                    : 'Details'}
              </span>
            </button>
          </div>
        </footer>
      ) : null}
    </section>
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
        <div className="wd-skel-in">
          {(['Domains', 'Workers', 'Queues', 'Triggers'] as const).map((lbl) => (
            <div key={lbl} className="wd-skel-node">
              <span className="wd-skel-lbl">{lbl}</span>
              <span className="wd-skel-line" />
            </div>
          ))}
        </div>
        <div className="wd-skel-cols">
          <span className="wd-skel-card" />
          <span className="wd-skel-card" />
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
  const [draftOpen, setDraftOpen] = useState(false)
  const [draftStatus, setDraftStatus] = useState<'preview' | 'sending' | 'sent' | 'error'>(
    'preview'
  )
  const [draftErr, setDraftErr] = useState<string | undefined>(undefined)
  const cardRef = useRef<HTMLElement>(null)
  const listBtnRef = useRef<HTMLButtonElement>(null)
  const prevOpenRef = useRef(false)

  useLayoutEffect(() => {
    if (draftOpen && !prevOpenRef.current) {
      cardRef.current
        ?.querySelector<HTMLElement>('[data-focus-heading]')
        ?.focus({ preventScroll: true })
    } else if (!draftOpen && prevOpenRef.current) {
      listBtnRef.current?.focus({ preventScroll: true })
    }
    prevOpenRef.current = draftOpen
  }, [draftOpen])

  useEffect(() => {
    if (!draftOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setDraftOpen(false)
        setDraftStatus('preview')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draftOpen])

  const listDraft: DraftSpec = useMemo(
    () => ({
      id: 'list-workers',
      title: 'List my Workers',
      label: 'List my Workers',
      message: scriptName
        ? `List the Workers in my Cloudflare account so I can find the right Worker name instead of "${scriptName}".`
        : 'List the Workers in my Cloudflare account so I can choose which Worker to inspect.'
    }),
    [scriptName]
  )

  return (
    <section ref={cardRef} className="wd wd-state" aria-label="Worker architecture error">
      <header className="wd-head">
        {draftOpen ? (
          <button
            type="button"
            className="wd-glyph"
            aria-label="Back to error"
            onClick={() => {
              setDraftOpen(false)
              setDraftStatus('preview')
            }}
          >
            <ArrowLeftIcon size={14} weight="bold" aria-hidden="true" />
          </button>
        ) : (
          <span className="wd-glyph wd-glyph-danger" aria-hidden="true">
            <WarningCircleIcon size={16} weight="fill" />
          </span>
        )}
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
      {draftOpen ? (
        <DraftPreviewView
          draft={listDraft}
          status={draftStatus}
          errorText={draftErr}
          onCancel={() => {
            setDraftOpen(false)
            setDraftStatus('preview')
          }}
          onSend={() => {
            if (!onSendList) return
            setDraftStatus('sending')
            setDraftErr(undefined)
            void onSendList(listDraft.message)
              .then(() => setDraftStatus('sent'))
              .catch((err) => {
                setDraftStatus('error')
                setDraftErr(err instanceof Error ? err.message : 'Host declined the message.')
              })
          }}
        />
      ) : (
        <>
          <div className="wd-err-body" role="alert">
            <p className="wd-err-msg">{safeText(message)}</p>
          </div>
          <footer className="wd-footer">
            <span className="wd-footer-note">Check the Worker name or token permissions.</span>
            <div className="wd-footer-acts">
              {onRetry ? (
                <button type="button" className="wd-ghost" onClick={onRetry}>
                  Try again
                </button>
              ) : null}
              {onSendList ? (
                <button
                  ref={listBtnRef}
                  type="button"
                  className="wd-btn wd-btn-primary"
                  onClick={() => setDraftOpen(true)}
                >
                  <PaperPlaneRightIcon size={12} weight="fill" aria-hidden="true" />
                  <span>List my Workers</span>
                </button>
              ) : null}
            </div>
          </footer>
        </>
      )}
    </section>
  )
}
