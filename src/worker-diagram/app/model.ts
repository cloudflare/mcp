import type { WorkerDiagram } from '../contract'
import { presentationValue } from './presentation-contract'
import { otherBindingLabel } from '../binding-types'

export type Relationship = WorkerDiagram['relationships'][number]
export type CoverageKey = keyof WorkerDiagram['coverage']
export type CoverageEntry = WorkerDiagram['coverage'][CoverageKey]
export type ResourceType = Extract<
  Relationship,
  { kind: 'resourceBinding' }
>['endpoint']['resourceType']

export interface DraftSpec {
  readonly id: string
  readonly title: string
  readonly label: string
  readonly message: string
}

export interface GroundedAction {
  readonly id: string
  readonly label: string
  /** `ask-in-chat` sends `message` as the user's next turn, so the model answers it with a new card. */
  readonly kind: 'open-link' | 'ask-in-chat' | 'draft'
  readonly url?: string
  readonly message?: string
  readonly draft?: DraftSpec
  readonly primary?: boolean
}

/** One fact the inspector lists under its own label, such as Script · vidgrid2-worker. */
export interface Qualifier {
  readonly label: string
  readonly value: string
}

export interface CompactItem {
  readonly id: string
  readonly kind: Relationship['kind']
  readonly group: 'domains' | 'workers' | 'queues' | 'triggers' | 'bindings' | 'outputs'
  readonly subSection: string
  readonly typeShort: string
  readonly typeLabel: string
  readonly bindingName?: string
  readonly primaryText: string
  readonly secondaryText?: string
  readonly status?: 'enabled' | 'disabled' | 'unknown'
  readonly unresolvedName?: boolean
  readonly unresolvedReason?: string
  readonly qualifiers: ReadonlyArray<Qualifier>
  readonly actions: ReadonlyArray<GroundedAction>
  readonly raw: Relationship
}

export interface InputGroup {
  readonly id: 'domains' | 'workers' | 'queues' | 'triggers'
  readonly label: string
  readonly count: number
  readonly badgeText: string
  readonly incomplete: boolean
  readonly coverageNote: string | null
  readonly preview: string
  readonly previewLead: string
  readonly previewMore?: string
  readonly previewMono?: boolean
  readonly items: ReadonlyArray<CompactItem>
  /** The node's own dashboard page, when one shows what the node does. */
  readonly dashboardAction?: GroundedAction
  readonly draftActions: ReadonlyArray<GroundedAction>
}

export interface CoverageItem {
  readonly key: CoverageKey
  readonly label: string
  readonly state: CoverageEntry['state']
  readonly summary: string
  readonly isGap: boolean
  readonly isUnsupported: boolean
}

export interface PreviewUrlInfo {
  readonly url: string
  readonly hostPath: string
  readonly enabled: 'enabled' | 'disabled' | 'unknown'
  readonly versionShort: string
  readonly percentage: number
}

export interface DeploymentSummary {
  readonly id: string
  readonly createdOn: string
  readonly versions: ReadonlyArray<{
    readonly id: string
    readonly shortId: string
    readonly percentage: number
  }>
  readonly omittedVersions: number
  readonly isGradual: boolean
  readonly splitLabel: string | null
  readonly previews: ReadonlyArray<PreviewUrlInfo>
}

export interface TrafficReceipt {
  readonly workersDev: {
    readonly hostname: string
    readonly enabled: boolean
  } | null
  readonly workersDevIncomplete: boolean
  readonly workersDevCoverageNote: string | null
  readonly customDomains: ReadonlyArray<CompactItem>
  readonly customDomainsIncomplete: boolean
  readonly customDomainsCoverageNote: string | null
  readonly routes: ReadonlyArray<CompactItem>
  readonly routesIncomplete: boolean
  readonly routesCoverageNote: string | null
  readonly incomingWorkers: ReadonlyArray<CompactItem>
  readonly incomingWorkersIncomplete: boolean
  readonly incomingWorkersCoverageNote: string | null
  readonly incomingQueues: ReadonlyArray<CompactItem>
  readonly incomingQueuesIncomplete: boolean
  readonly incomingQueuesCoverageNote: string | null
  readonly schedules: ReadonlyArray<CompactItem>
  readonly schedulesIncomplete: boolean
  readonly schedulesCoverageNote: string | null
  readonly totalEntryPoints: number
  readonly totalTriggers: number
  readonly hasExpandableDetail: boolean
}

export interface CompactWorkerModel {
  readonly accountId: string
  readonly workerName: string
  readonly fetchedAt: string
  readonly requestId: string
  readonly reads: WorkerDiagram['reads']
  readonly totalRelationships: number
  readonly headerCountLabel: string
  readonly observability: {
    readonly logs: 'enabled' | 'disabled' | 'unknown'
    readonly traces: 'enabled' | 'disabled' | 'unknown'
    readonly previews: 'enabled' | 'disabled' | 'unknown'
    readonly logsIncomplete: boolean
    readonly tracesIncomplete: boolean
  }
  readonly deployment: DeploymentSummary | null
  readonly traffic: TrafficReceipt
  readonly inputs: readonly [InputGroup, InputGroup, InputGroup, InputGroup]
  readonly bindings: {
    readonly items: ReadonlyArray<CompactItem>
    readonly inlineItems: ReadonlyArray<CompactItem>
    readonly overflowCount: number
    readonly overflowSummary: string
    readonly count: number
    readonly badgeText: string
    readonly incomplete: boolean
    readonly coverageNote: string | null
    readonly dashboardAction: GroundedAction
    readonly addAction: GroundedAction
  }
  readonly outputs: {
    readonly items: ReadonlyArray<CompactItem>
    readonly count: number
    readonly badgeText: string
    readonly incomplete: boolean
    readonly coverageNote: string | null
    readonly preview: string
    readonly dashboardAction: GroundedAction
  }
  readonly coverage: {
    readonly items: ReadonlyArray<CoverageItem>
    readonly gaps: ReadonlyArray<CoverageItem>
    readonly unsupported: ReadonlyArray<CoverageItem>
    readonly hasGaps: boolean
    readonly bannerText: string | null
    /** `notice` when every gap is a limit retrying can't change (no access, a list limit); `warn` when a read failed or the scan stopped early. */
    readonly tone: CoverageTone | null
  }
  readonly workerUrls: {
    readonly overview: string
    readonly domains: string
    readonly triggers: string
    readonly bindings: string
    readonly observability: string
    readonly deployments: string
    readonly settings: string
  }
  readonly workerActions: ReadonlyArray<GroundedAction>
}

const DASH = 'https://dash.cloudflare.com'
const enc = encodeURIComponent

export function safeText(value: string): string {
  return presentationValue(value)
}

const COVERAGE_LABELS: Record<CoverageKey, string> = {
  workerSettings: 'Worker settings',
  logs: 'Workers Logs',
  traces: 'Workers Traces',
  deployment: 'Active deployment',
  deployedBindings: 'Deployed bindings',
  previews: 'Version previews',
  d1Names: 'D1 names',
  kvNames: 'KV names',
  durableObjectNames: 'DO names',
  deadLetters: 'Dead-letter queues',
  workersDev: 'workers.dev',
  customDomains: 'Custom domains',
  routes: 'Routes',
  schedules: 'Cron triggers',
  incomingServices: 'Incoming services',
  queues: 'Queues',
  incomingTails: 'Incoming tails',
  outgoingTails: 'Outgoing tails',
  resourceBindings: 'Resource bindings',
  emailTriggers: 'Email triggers'
}

const RESOURCE_META: Record<ResourceType, { short: string; label: string }> = {
  d1: { short: 'D1', label: 'D1 database' },
  kv: { short: 'KV', label: 'KV namespace' },
  r2: { short: 'R2', label: 'R2 bucket' },
  durableObject: { short: 'DO', label: 'Durable Object' },
  workflow: { short: 'Workflow', label: 'Workflow' },
  vectorize: { short: 'Vectorize', label: 'Vectorize' },
  analyticsEngine: { short: 'Analytics', label: 'Analytics Engine' },
  hyperdrive: { short: 'Hyperdrive', label: 'Hyperdrive' },
  assets: { short: 'Assets', label: 'Static assets' },
  ai: { short: 'AI', label: 'Workers AI' },
  browser: { short: 'Browser', label: 'Browser' },
  email: { short: 'Email', label: 'Email Service' },
  other: { short: 'Other', label: 'Other bindings' }
}

/** The overflow summary names each type in full; only the row label is shortened. */
const OVERFLOW_LABEL = new Map<string, string>([
  ['Analytics', 'Analytics Engine'],
  ['DO', 'Durable Object']
])

/** A relationship's identity apart from which deployed version carries it. */
function withoutVersion(edge: Relationship): string {
  return JSON.stringify(edge, (key, value: unknown) =>
    key === 'deployedVersion' ? undefined : value
  )
}

interface DrawnRelationship {
  readonly edge: Relationship
  /** Its position in `relationships`, which names its view item. */
  readonly index: number
  /** Every deployed version carries it, so it is drawn once with no version qualifier. */
  readonly everyVersion: boolean
}

/**
 * The relationships to draw, one per configured connection. The collector sends a binding once
 * for each deployed version that carries it; a binding every deployed version carries is drawn
 * once, without a version qualifier, and one only some versions carry keeps each version's row.
 */
export function collapseVersionedRelationships(
  graph: WorkerDiagram
): ReadonlyArray<DrawnRelationship> {
  const versionCount = graph.worker.deployment?.versions.length ?? 0
  const versionsByKey = new Map<string, Set<string>>()
  for (const edge of graph.relationships) {
    if ('deployedVersion' in edge && edge.deployedVersion) {
      const key = withoutVersion(edge)
      const versions = versionsByKey.get(key) ?? new Set<string>()
      versions.add(edge.deployedVersion.id)
      versionsByKey.set(key, versions)
    }
  }
  const drawn = new Set<string>()
  return graph.relationships.flatMap((edge, index): Array<DrawnRelationship> => {
    if (!('deployedVersion' in edge) || !edge.deployedVersion) {
      return [{ edge, index, everyVersion: false }]
    }
    const key = withoutVersion(edge)
    const everyVersion = versionCount > 0 && (versionsByKey.get(key)?.size ?? 0) >= versionCount
    if (!everyVersion) {
      return [{ edge, index, everyVersion }]
    }
    if (drawn.has(key)) {
      return []
    }
    drawn.add(key)
    return [{ edge, index, everyVersion }]
  })
}

function isCoverageGap(entry: CoverageEntry): boolean {
  return (
    entry.state === 'denied' ||
    entry.state === 'partial' ||
    entry.state === 'failed' ||
    entry.state === 'notAttempted'
  )
}

function describeCoverage(entry: CoverageEntry): string {
  switch (entry.state) {
    case 'complete':
      return `Complete (${entry.reads} ${entry.reads === 1 ? 'read' : 'reads'})`
    case 'partial':
      return `Partial (${entry.reasons.join(', ')}${entry.omittedVersions ? `, ${entry.omittedVersions} omitted` : ''})`
    case 'denied':
      return entry.scope ? `No access (needs ${entry.scope})` : 'No access'
    case 'unsupported':
      return 'Not read by this tool'
    case 'failed':
      return 'Read failed'
    case 'notAttempted':
      return `Not attempted (${entry.reason})`
  }
}

/**
 * What a gap is called in the banner, mid-sentence, in the order the banner lists them: the Worker,
 * then what reaches it, then what it uses, each resource before its sub-resources (queues before
 * dead-letter queues, bindings before the names they resolve).
 */
const GAP_NAMES: Record<CoverageKey, string> = {
  workerSettings: 'Worker settings',
  logs: 'Workers Logs',
  traces: 'Workers Traces',
  deployment: 'the active deployment',
  previews: 'version previews',
  workersDev: 'workers.dev',
  customDomains: 'custom domains',
  routes: 'routes',
  schedules: 'cron triggers',
  incomingServices: 'calling Workers',
  incomingTails: 'calling Workers',
  queues: 'queues',
  deadLetters: 'dead-letter queues',
  deployedBindings: 'bindings',
  resourceBindings: 'bindings',
  d1Names: 'D1 names',
  kvNames: 'KV names',
  durableObjectNames: 'Durable Object names',
  outgoingTails: 'tail Workers',
  emailTriggers: 'email triggers'
}

/** The gap names that take "isn't"; every other one is plural. */
const SINGULAR_GAP_NAMES: ReadonlySet<string> = new Set(['workers.dev', 'the active deployment'])

type GapCause = 'denied' | 'failed' | 'readFailure' | 'stopped' | 'partial'

export type CoverageTone = 'notice' | 'warn'

const WARM_CAUSES: ReadonlySet<GapCause> = new Set(['failed', 'readFailure', 'stopped'])

/**
 * How loudly the card shows its gaps. A refusal or a list limit is a fact about the sign-in or
 * the API, shown calmly; a failed read or an early stop could go away, so it stays warm.
 */
export function coverageTone(graph: WorkerDiagram): CoverageTone | null {
  const causes = Object.values(graph.coverage).flatMap((entry) =>
    isCoverageGap(entry) ? [gapCause(entry)] : []
  )
  if (causes.length === 0) {
    return null
  }
  return causes.some((cause) => WARM_CAUSES.has(cause)) ? 'warn' : 'notice'
}

function gapCause(entry: CoverageEntry): GapCause {
  switch (entry.state) {
    case 'denied':
      return 'denied'
    case 'failed':
      return 'failed'
    case 'partial':
      return entry.reasons.includes('readFailure')
        ? 'readFailure'
        : entry.reasons.some((r) => r === 'budget' || r === 'deadline')
          ? 'stopped'
          : 'partial'
    default:
      return entry.state === 'notAttempted' && entry.reason !== 'dependency' ? 'stopped' : 'partial'
  }
}

/** "a", "a and b", "a, b and c"; past three, "a, b and 4 more" so the banner stays short. */
function listOf(names: ReadonlyArray<string>): string {
  if (names.length > 3) {
    return `${names[0]}, ${names[1]} and ${names.length - 2} more`
  }
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** The text with a capital first letter, except a domain such as workers.dev, which keeps its case. */
function capitalised(text: string): string {
  return text.startsWith('workers.dev') ? text : text.charAt(0).toUpperCase() + text.slice(1)
}

/**
 * The banner over a partial diagram: what wasn't read, grouped by why, and that everything else
 * was. A refusal names the sign-in, so nobody reads it as a broken Worker.
 */
export function coverageBannerText(graph: WorkerDiagram): string {
  const byCause = new Map<GapCause, Array<string>>()
  const named = new Set<string>()
  const causes: ReadonlyArray<GapCause> = ['denied', 'failed', 'readFailure', 'stopped', 'partial']
  for (const cause of causes) {
    for (const key of Object.keys(GAP_NAMES)) {
      const entry = isCoverageKey(key) ? graph.coverage[key] : undefined
      const name = isCoverageKey(key) ? GAP_NAMES[key] : ''
      if (entry && isCoverageGap(entry) && gapCause(entry) === cause && !named.has(name)) {
        named.add(name)
        byCause.set(cause, [...(byCause.get(cause) ?? []), name])
      }
    }
  }
  const sentence = (cause: GapCause, names: ReadonlyArray<string>): string => {
    const list = listOf(names)
    switch (cause) {
      case 'denied':
        return names.length === 1
          ? `${capitalised(list)} ${SINGULAR_GAP_NAMES.has(list) ? 'isn’t' : 'aren’t'} shown: this sign-in can’t read ${SINGULAR_GAP_NAMES.has(list) ? 'it' : 'them'}.`
          : `${capitalised(list)} aren’t shown: this sign-in can’t read them.`
      case 'failed':
        return `Couldn’t read ${list}.`
      case 'readFailure':
        return `Some reads failed: part of ${list} wasn’t read.`
      case 'stopped':
        return `Stopped early: part of ${list} wasn’t read.`
      case 'partial':
        return `Part of ${list} wasn’t read.`
    }
  }
  // Each scope a refused category asks for, with the categories granting it fills in. A category
  // refused despite a held scope (the user's role) names none, so no scope claims to show it.
  const byScope = new Map<string, Array<string>>()
  for (const key of Object.keys(GAP_NAMES)) {
    const entry = isCoverageKey(key) ? graph.coverage[key] : undefined
    if (isCoverageKey(key) && entry?.state === 'denied' && entry.scope) {
      const names = byScope.get(entry.scope) ?? []
      if (!names.includes(GAP_NAMES[key])) {
        byScope.set(entry.scope, [...names, GAP_NAMES[key]])
      }
    }
  }
  const grants = (denied: ReadonlyArray<string>): Array<string> => {
    const [only] = byScope.entries()
    // One scope for every refused category: "Grant d1.read to see them."
    if (byScope.size === 1 && only[1].length === denied.length) {
      const pronoun = denied.length === 1 && SINGULAR_GAP_NAMES.has(denied[0]) ? 'it' : 'them'
      return [`Grant ${only[0]} to see ${pronoun}.`]
    }
    return [...byScope].map(([scope, names]) => `Grant ${scope} to see ${listOf(names)}.`)
  }
  const sentences = causes.flatMap((cause) => {
    const names = byCause.get(cause)
    if (!names) {
      return []
    }
    return cause === 'denied'
      ? [sentence(cause, names), ...grants(names)]
      : [sentence(cause, names)]
  })
  const anyReadInFull = Object.values(graph.coverage).some((entry) => entry.state === 'complete')
  return [...sentences, ...(anyReadInFull ? ['Everything else was read in full.'] : [])].join(' ')
}

interface CoverageCheck {
  readonly incomplete: boolean
  readonly note: string | null
}

/** How a gap reads in a node: one wording per cause, "X: no access" for a refusal. */
function gapWords(state: CoverageEntry['state']): string {
  return state === 'denied' ? 'no access' : state === 'failed' ? 'couldn’t read' : 'not fully read'
}

const GAP_ORDER: ReadonlyArray<CoverageEntry['state']> = [
  'denied',
  'failed',
  'partial',
  'notAttempted'
]

/**
 * A node's coverage note. With `label`, the node's own name and its gaps' most telling cause
 * ("Queues: no access"); without, each gap by its coverage label.
 */
function groupCoverageCheck(
  graph: WorkerDiagram,
  keys: ReadonlyArray<CoverageKey>,
  label?: string
): CoverageCheck {
  const gaps = keys.flatMap((key) => {
    const entry = graph.coverage[key]
    return isCoverageGap(entry) ? [{ key, entry }] : []
  })
  if (gaps.length === 0) {
    return { incomplete: false, note: null }
  }
  if (label) {
    const worst = GAP_ORDER.find((state) => gaps.some(({ entry }) => entry.state === state))
    return { incomplete: true, note: `${label}: ${gapWords(worst ?? 'partial')}` }
  }
  const note = gaps
    .map(({ key, entry }) => `${COVERAGE_LABELS[key]}: ${gapWords(entry.state)}`)
    .join(', ')
  return { incomplete: true, note }
}

/**
 * The input groups the full map draws: those with something in them or something unread. An
 * empty group read in full ("Workers 0, None configured") says nothing, so it isn't drawn.
 */
export function inputGroupsToDraw(inputs: ReadonlyArray<InputGroup>): ReadonlyArray<InputGroup> {
  return inputs.filter((group) => group.items.length > 0 || group.incomplete)
}

/** The day a deployment was made: "Dec 11", with the year only when it isn't this year. */
export function formatDeployedOn(iso: string, now: Date = new Date()): string {
  const day = new Date(iso)
  if (Number.isNaN(day.getTime())) {
    return iso
  }
  const format: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
  if (day.getFullYear() !== now.getFullYear()) {
    format.year = 'numeric'
  }
  return day.toLocaleDateString('en-US', format)
}

/** A node's count: `3+` when more may be unread, `?` when none were read, never `0+`. */
export function formatBadgeCount(count: number, incomplete: boolean): string {
  if (!incomplete) {
    return String(count)
  }
  return count > 0 ? `${count}+` : '?'
}

/**
 * A bound Worker's dashboard page. The dashboard serves only view/{script}/production: another
 * environment ("staging") redirects to the base Worker or finds none, so a binding to one gets
 * no link.
 */
function boundWorkerUrl(
  accountId: string,
  workerName: string,
  environment: string | undefined
): string | undefined {
  return !environment || environment === 'production'
    ? workerUrlsFor(accountId, workerName).overview
    : undefined
}

/** Verified Stratus routes from stratus/src/apps/dash/react/routes/zoneless-workers/index.ts */
function workerUrlsFor(accountId: string, workerName: string) {
  const base = `${DASH}/${enc(accountId)}/workers/services/view/${enc(workerName)}/production`
  return {
    overview: base,
    domains: `${base}/domains`,
    // The dashboard redirects /triggers to settings#domains; the crons are in Trigger events.
    triggers: `${base}/settings#trigger-events`,
    bindings: `${base}/bindings`,
    observability: `${base}/observability`,
    deployments: `${base}/deployments`,
    settings: `${base}/settings`,
    // Settings' sections, by their ids: Tail Workers are under Observability.
    settingsObservability: `${base}/settings#observability`
  }
}

function makeDraft(id: string, title: string, label: string, body: string): DraftSpec {
  return {
    id,
    title,
    label,
    message: `${body} Show me the proposed change and wait for my confirmation before applying it.`
  }
}

interface DashboardLink {
  readonly url: string
  readonly label: string
}

function resourceDashboardUrl(
  accountId: string,
  workerName: string,
  endpoint: Extract<Relationship, { kind: 'resourceBinding' }>['endpoint']
): DashboardLink {
  const acct = enc(accountId)
  // D1, KV and Durable Objects are named from the account's list. Named, the ID is in the account;
  // unnamed, it may not be (a deleted resource's detail page is a 404), so the link is the list.
  const listed = Boolean(endpoint.id && endpoint.name)
  switch (endpoint.resourceType) {
    case 'd1':
      // pages/d1/routes.ts: routes.studio / routes.root
      return listed && endpoint.id
        ? {
            url: `${DASH}/${acct}/workers/d1/databases/${enc(endpoint.id)}/studio`,
            label: 'Open D1 Studio'
          }
        : { url: `${DASH}/${acct}/workers/d1`, label: 'Open D1' }
    case 'kv':
      // routes/zoneless-workers/index.ts: routes.kvNamespace / routes.kvStore
      return listed && endpoint.id
        ? { url: `${DASH}/${acct}/workers/kv/namespaces/${enc(endpoint.id)}`, label: 'Open KV' }
        : { url: `${DASH}/${acct}/workers/kv/namespaces`, label: 'Open KV' }
    case 'r2':
      // pages/r2/routes.ts: routes.bucketDetails / routes.overview. The collector puts the
      // binding's bucket_name in the endpoint's id.
      return endpoint.id
        ? {
            url: `${DASH}/${acct}/r2/default/buckets/${enc(endpoint.id)}`,
            label: 'Open R2 bucket'
          }
        : { url: `${DASH}/${acct}/r2/overview`, label: 'Open R2' }
    case 'durableObject':
      // pages/durable-objects/routes.ts: routes.durableObjectDetails / routes.root
      return listed && endpoint.id
        ? {
            url: `${DASH}/${acct}/workers/durable-objects/view/${enc(endpoint.id)}`,
            label: 'Open Durable Object'
          }
        : { url: `${DASH}/${acct}/workers/durable-objects`, label: 'Open Durable Objects' }
    case 'hyperdrive':
      // pages/hyperdrive/routes.ts: routes.details / routes.root
      return endpoint.id
        ? {
            url: `${DASH}/${acct}/workers/hyperdrive/${enc(endpoint.id)}`,
            label: 'Open Hyperdrive'
          }
        : { url: `${DASH}/${acct}/workers/hyperdrive`, label: 'Open Hyperdrive' }
    case 'workflow':
      // pages/workflows/routes.ts: routes.workflow / routes.root. The collector puts the
      // binding's workflow_name in the endpoint's id.
      return endpoint.id
        ? { url: `${DASH}/${acct}/workers/workflows/${enc(endpoint.id)}`, label: 'Open Workflow' }
        : { url: `${DASH}/${acct}/workers/workflows`, label: 'Open Workflows' }
    case 'vectorize':
      // routes/ai/routes.ts: routes.aiVectorize
      return { url: `${DASH}/${acct}/ai/vectorize`, label: 'Open Vectorize' }
    case 'ai':
      // routes/ai/routes.ts: routes.aiWorkers
      return { url: `${DASH}/${acct}/ai/workers-ai`, label: 'Open Workers AI' }
    case 'analyticsEngine':
      // routes/zoneless-workers/index.ts: routes.analyticsEngine
      return { url: `${DASH}/${acct}/workers/analytics-engine`, label: 'Open Analytics Engine' }
    case 'assets':
    case 'browser':
    case 'email':
    case 'other':
      // routes/zoneless-workers/index.ts: routes.serviceDetailsBindings
      return {
        url: `${DASH}/${acct}/workers/services/view/${enc(workerName)}/production/bindings`,
        label: 'Open Bindings'
      }
  }
}

function buildCompactItem(
  edge: Relationship,
  index: number,
  graph: WorkerDiagram,
  urls: ReturnType<typeof workerUrlsFor>,
  everyVersion: boolean
): CompactItem | null {
  if (edge.kind === 'preview') {
    return null
  }
  const id = `r${String(index + 1).padStart(2, '0')}`
  const accountId = graph.accountId
  const workerName = graph.worker.name
  const qualifiers: Array<Qualifier> = []
  if ('environment' in edge && edge.environment) {
    qualifiers.push({ label: 'Environment', value: edge.environment })
  }
  if ('entrypoint' in edge && edge.entrypoint) {
    qualifiers.push({ label: 'Entrypoint', value: edge.entrypoint })
  }
  if ('deployedVersion' in edge && edge.deployedVersion && !everyVersion) {
    qualifiers.push({
      label: 'Version',
      value: `${edge.deployedVersion.id.slice(0, 8)} · ${edge.deployedVersion.percentage}%`
    })
  }

  switch (edge.kind) {
    case 'workersDev':
      return {
        id,
        kind: edge.kind,
        group: 'domains',
        subSection: 'workers.dev',
        typeShort: 'dev',
        typeLabel: 'workers.dev',
        primaryText: safeText(edge.endpoint.hostname),
        status: edge.enabled ? 'enabled' : 'disabled',
        qualifiers,
        actions: [
          {
            id: `${id}-dash`,
            label: 'Manage in dashboard',
            kind: 'open-link',
            url: urls.domains,
            primary: true
          }
        ],
        raw: edge
      }

    case 'customDomain':
      return {
        id,
        kind: edge.kind,
        group: 'domains',
        subSection: 'Custom domains',
        typeShort: 'Domain',
        typeLabel: 'Custom domain',
        primaryText: safeText(edge.endpoint.hostname),
        status: edge.enabled ? 'enabled' : 'disabled',
        qualifiers,
        actions: [
          {
            id: `${id}-dash`,
            label: 'Open Domains',
            kind: 'open-link',
            url: urls.domains,
            primary: true
          }
        ],
        raw: edge
      }

    case 'route':
      return {
        id,
        kind: edge.kind,
        group: 'domains',
        subSection: 'Routes',
        typeShort: 'Route',
        typeLabel: 'Route',
        primaryText: safeText(edge.endpoint.pattern),
        secondaryText: `zone ${edge.endpoint.zoneId.slice(0, 8)}…`,
        qualifiers: [{ label: 'Zone', value: edge.endpoint.zoneId }, ...qualifiers],
        actions: [
          {
            id: `${id}-dash`,
            label: 'Open Domains',
            kind: 'open-link',
            url: urls.domains,
            primary: true
          }
        ],
        raw: edge
      }

    case 'schedule':
      return {
        id,
        kind: edge.kind,
        group: 'triggers',
        subSection: 'Cron triggers',
        typeShort: 'Cron',
        typeLabel: 'Cron trigger',
        primaryText: safeText(edge.endpoint.cron),
        qualifiers,
        actions: [
          {
            id: `${id}-dash`,
            label: 'Open Triggers',
            kind: 'open-link',
            url: urls.triggers,
            primary: true
          }
        ],
        raw: edge
      }

    case 'serviceBinding': {
      const target = edge.endpoint.name
      const targetUrl = boundWorkerUrl(accountId, target, edge.environment)
      const actions: Array<GroundedAction> = [
        ...(targetUrl
          ? [
              {
                id: `${id}-dash`,
                label: 'Open Worker',
                kind: 'open-link' as const,
                url: targetUrl,
                primary: true
              }
            ]
          : []),
        {
          id: `${id}-map`,
          label: `Map ${safeText(target)} in chat`,
          kind: 'ask-in-chat',
          message: `Show me the Worker diagram for "${safeText(target)}" in account ${accountId}.`
        }
      ]
      if (edge.direction === 'incoming') {
        return {
          id,
          kind: edge.kind,
          group: 'workers',
          subSection: 'Service bindings',
          typeShort: 'Service',
          typeLabel: 'Incoming service',
          bindingName: safeText(edge.bindingName),
          primaryText: safeText(target),
          secondaryText: `${safeText(edge.bindingName)}${edge.environment ? ` · ${safeText(edge.environment)}` : ''}`,
          qualifiers: [{ label: 'Caller binding', value: edge.bindingName }, ...qualifiers],
          actions,
          raw: edge
        }
      }
      return {
        id,
        kind: edge.kind,
        group: 'bindings',
        subSection: 'Service',
        typeShort: 'Service',
        typeLabel: 'Service binding',
        bindingName: safeText(edge.bindingName),
        primaryText: safeText(target),
        secondaryText: edge.environment ? safeText(edge.environment) : undefined,
        qualifiers,
        actions,
        raw: edge
      }
    }

    case 'queue': {
      const qName = edge.endpoint.name ?? edge.endpoint.id
      // pages/queues-2/routes.ts: routes.queues.queue.root
      const qUrl = `${DASH}/${enc(accountId)}/workers/queues/${enc(edge.endpoint.id)}`
      const actions: Array<GroundedAction> = [
        {
          id: `${id}-dash`,
          label: 'Open Queue',
          kind: 'open-link',
          url: qUrl,
          primary: true
        }
      ]
      if (edge.direction === 'incoming') {
        return {
          id,
          kind: edge.kind,
          group: 'queues',
          subSection: 'Queue consumers',
          typeShort: 'Queue',
          typeLabel: 'Queue consumer',
          primaryText: safeText(qName),
          secondaryText: edge.endpoint.name ? edge.endpoint.id : undefined,
          qualifiers: [{ label: 'Queue ID', value: edge.endpoint.id }, ...qualifiers],
          actions,
          raw: edge
        }
      }
      return {
        id,
        kind: edge.kind,
        group: 'bindings',
        subSection: 'Queue',
        typeShort: 'Queue',
        typeLabel: 'Queue producer',
        bindingName: edge.bindingName ? safeText(edge.bindingName) : undefined,
        primaryText: safeText(qName),
        secondaryText: edge.endpoint.name ? edge.endpoint.id : undefined,
        qualifiers: [{ label: 'Queue ID', value: edge.endpoint.id }, ...qualifiers],
        actions,
        raw: edge
      }
    }

    case 'tail': {
      const target = edge.endpoint.name
      const targetUrl = boundWorkerUrl(accountId, target, edge.environment)
      const actions: Array<GroundedAction> = targetUrl
        ? [
            {
              id: `${id}-dash`,
              label: 'Open Worker',
              kind: 'open-link',
              url: targetUrl,
              primary: true
            }
          ]
        : []
      return {
        id,
        kind: edge.kind,
        group: edge.direction === 'incoming' ? 'workers' : 'outputs',
        subSection: edge.direction === 'incoming' ? 'Tail producers' : 'Outgoing tails',
        typeShort: 'Tail',
        typeLabel: edge.direction === 'incoming' ? 'Tail producer' : 'Tail consumer',
        primaryText: safeText(target),
        secondaryText: edge.environment ? safeText(edge.environment) : undefined,
        qualifiers,
        actions,
        raw: edge
      }
    }

    case 'deadLetter': {
      const src = edge.source.name ?? edge.source.id
      const dst = edge.endpoint.name ?? edge.endpoint.id
      const dstUrl = `${DASH}/${enc(accountId)}/workers/queues/${enc(edge.endpoint.id)}`
      return {
        id,
        kind: edge.kind,
        group: 'outputs',
        subSection: 'Dead-letter queues',
        typeShort: 'DLQ',
        typeLabel: 'Dead-letter queue',
        primaryText: `${safeText(src)} → ${safeText(dst)}`,
        secondaryText: safeText(dst),
        qualifiers: [
          { label: 'Source ID', value: edge.source.id },
          { label: 'Target ID', value: edge.endpoint.id }
        ],
        actions: [
          {
            id: `${id}-dash`,
            label: 'Open Queue',
            kind: 'open-link',
            url: dstUrl,
            primary: true
          }
        ],
        raw: edge
      }
    }

    case 'resourceBinding': {
      const ep = edge.endpoint
      const other = ep.resourceType === 'other' ? otherBindingLabel(ep.bindingType) : undefined
      const meta = other ?? RESOURCE_META[ep.resourceType]
      const nameCov =
        ep.resourceType === 'd1'
          ? graph.coverage.d1Names
          : ep.resourceType === 'kv'
            ? graph.coverage.kvNames
            : ep.resourceType === 'durableObject'
              ? graph.coverage.durableObjectNames
              : undefined
      const unresolvedName =
        !ep.name && !ep.className && Boolean(ep.id) && Boolean(nameCov && isCoverageGap(nameCov))
      const unresolvedReason = unresolvedName && nameCov ? describeCoverage(nameCov) : undefined
      // Its names list was read in full and doesn't have this id: the binding points at a
      // resource that isn't in the account, and its dashboard page would be a 404.
      const notInAccount = !ep.name && Boolean(ep.id) && nameCov?.state === 'complete'
      // An `other` binding is named by its type; its target id, when it has one, is a qualifier.
      const targetLabel = other ? other.label : (ep.name ?? ep.className ?? ep.id ?? meta.label)
      if (ep.id && (other || ep.name || ep.className)) {
        qualifiers.unshift({ label: 'ID', value: ep.id })
      }
      if (other && ep.bindingType && other.label !== ep.bindingType) {
        qualifiers.unshift({ label: 'Type', value: ep.bindingType })
      }
      if (ep.className && ep.name && ep.className !== ep.name) {
        qualifiers.unshift({ label: 'Class', value: ep.className })
      }
      if (ep.environment) {
        qualifiers.unshift({ label: 'Environment', value: ep.environment })
      }
      if (ep.scriptName) {
        qualifiers.unshift({ label: 'Script', value: ep.scriptName })
      }

      const scriptUrl = ep.scriptName
        ? boundWorkerUrl(accountId, ep.scriptName, ep.environment)
        : undefined
      const dashLink = notInAccount
        ? scriptUrl
          ? { url: scriptUrl, label: 'Open Worker' }
          : undefined
        : resourceDashboardUrl(accountId, workerName, ep)
      const actions: Array<GroundedAction> = dashLink
        ? [
            {
              id: `${id}-dash`,
              label: dashLink.label,
              kind: 'open-link',
              url: dashLink.url,
              primary: true
            }
          ]
        : []

      return {
        id,
        kind: edge.kind,
        group: 'bindings',
        subSection: other ? RESOURCE_META.other.label : meta.label,
        typeShort: meta.short,
        typeLabel: meta.label,
        bindingName: safeText(edge.bindingName),
        primaryText: safeText(targetLabel),
        secondaryText: unresolvedName
          ? 'name unknown'
          : notInAccount
            ? 'not in this account'
            : undefined,
        unresolvedName,
        unresolvedReason,
        qualifiers,
        actions,
        raw: edge
      }
    }
  }
}

/** Show all bindings when <= 8; otherwise pick 6 representative across distinct types + overflow summary. */
interface InlineBindingSelection {
  readonly inlineItems: ReadonlyArray<CompactItem>
  readonly overflowCount: number
  readonly overflowSummary: string
}

function selectInlineBindings(items: ReadonlyArray<CompactItem>): InlineBindingSelection {
  if (items.length <= 8) {
    return { inlineItems: items, overflowCount: 0, overflowSummary: '' }
  }
  const limit = 6
  const picked: Array<CompactItem> = []
  const pickedIds = new Set<string>()
  const seenTypes = new Set<string>()

  for (const item of items) {
    if (picked.length >= limit) {
      break
    }
    if (!seenTypes.has(item.typeShort)) {
      seenTypes.add(item.typeShort)
      picked.push(item)
      pickedIds.add(item.id)
    }
  }
  for (const item of items) {
    if (picked.length >= limit) {
      break
    }
    if (!pickedIds.has(item.id)) {
      picked.push(item)
      pickedIds.add(item.id)
    }
  }

  const remaining = items.filter((item) => !pickedIds.has(item.id))
  const counts = new Map<string, number>()
  for (const item of remaining) {
    const label = OVERFLOW_LABEL.get(item.typeShort) ?? item.typeShort
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const overflowSummary = Array.from(counts.entries())
    .map(([k, n]) => (n > 1 ? `${n} ${k}` : k))
    .join(' · ')

  return {
    inlineItems: picked,
    overflowCount: remaining.length,
    overflowSummary
  }
}

function bindingSortOrder(item: CompactItem): number {
  return item.kind === 'serviceBinding' ? 0 : item.kind === 'queue' ? 1 : 2
}

function isCoverageKey(key: string): key is CoverageKey {
  return key in COVERAGE_LABELS
}

export function buildCompactModel(graph: WorkerDiagram): CompactWorkerModel {
  const workerName = safeText(graph.worker.name)
  const urls = workerUrlsFor(graph.accountId, graph.worker.name)

  const previewRels = graph.relationships.filter(
    (r): r is Extract<Relationship, { kind: 'preview' }> => r.kind === 'preview'
  )
  const allItems = collapseVersionedRelationships(graph)
    .map(({ edge, index, everyVersion }) =>
      buildCompactItem(edge, index, graph, urls, everyVersion)
    )
    .filter((item): item is CompactItem => item !== null)

  const domainItems = allItems.filter((i) => i.group === 'domains')
  const workerItems = allItems.filter((i) => i.group === 'workers')
  const queueItems = allItems.filter((i) => i.group === 'queues')
  const triggerItems = allItems.filter((i) => i.group === 'triggers')
  const bindingItems = allItems
    .filter((i) => i.group === 'bindings')
    .sort((a, b) => bindingSortOrder(a) - bindingSortOrder(b))
  const outputItems = allItems.filter((i) => i.group === 'outputs')

  const devItem = domainItems.find((i) => i.kind === 'workersDev')
  const hasEnabledPreview = previewRels.some((p) => p.enabled === 'enabled')
  const devCount = devItem?.status === 'enabled' || hasEnabledPreview ? 1 : 0
  const customDomainItems = domainItems.filter((i) => i.kind === 'customDomain')
  const routeItems = domainItems.filter((i) => i.kind === 'route')
  const domainCount = devCount + customDomainItems.length + routeItems.length

  const domainsCov = groupCoverageCheck(graph, ['workersDev', 'customDomains', 'routes'])
  const workersDevCov = groupCoverageCheck(graph, ['workersDev'], 'workers.dev')
  const customDomainsCov = groupCoverageCheck(graph, ['customDomains'], 'Custom domains')
  const routesCov = groupCoverageCheck(graph, ['routes'], 'Routes')
  const workersCov = groupCoverageCheck(
    graph,
    ['incomingServices', 'incomingTails'],
    'Calling Workers'
  )
  const queuesCov = groupCoverageCheck(graph, ['queues'], 'Queues')
  const triggersCov = groupCoverageCheck(graph, ['schedules'], 'Crons')
  const bindingsCov = groupCoverageCheck(
    graph,
    ['deployedBindings', 'resourceBindings'],
    'Bindings'
  )
  const outputsCov = groupCoverageCheck(graph, ['outgoingTails', 'deadLetters'])

  const primaryCustom =
    customDomainItems.find((i) => i.status === 'enabled') ?? customDomainItems[0] ?? routeItems[0]
  const devFlag =
    devItem?.status === 'enabled'
      ? 'workers.dev on'
      : devItem?.status === 'disabled'
        ? 'workers.dev off'
        : null
  const domainsPreviewLead = primaryCustom
    ? devFlag
      ? `${devFlag} · ${primaryCustom.primaryText}`
      : primaryCustom.primaryText
    : devItem
      ? devItem.status === 'enabled'
        ? 'workers.dev on'
        : 'workers.dev off'
      : domainsCov.incomplete
        ? 'Incomplete'
        : 'None'
  const shownDomainUnits = (primaryCustom ? 1 : 0) + (devCount > 0 ? 1 : 0)
  const extraDomains = Math.max(0, domainCount - shownDomainUnits)
  const domainsPreviewMore = extraDomains > 0 ? `+${extraDomains}` : undefined
  const domainsPreview = domainsPreviewMore
    ? `${domainsPreviewLead} ${domainsPreviewMore}`
    : domainsPreviewLead

  const workersPreviewLead =
    workerItems.length === 0
      ? workersCov.incomplete
        ? 'Unknown'
        : 'None'
      : workerItems[0].primaryText
  const workersPreviewMore = workerItems.length > 1 ? `+${workerItems.length - 1}` : undefined
  const workersPreview = workersPreviewMore
    ? `${workersPreviewLead} ${workersPreviewMore}`
    : workersPreviewLead

  const queuesPreviewLead =
    queueItems.length === 0
      ? queuesCov.incomplete
        ? 'Unknown'
        : 'None'
      : queueItems[0].primaryText
  const queuesPreviewMore = queueItems.length > 1 ? `+${queueItems.length - 1}` : undefined
  const queuesPreview = queuesPreviewMore
    ? `${queuesPreviewLead} ${queuesPreviewMore}`
    : queuesPreviewLead

  const triggersPreviewLead =
    triggerItems.length === 0
      ? triggersCov.incomplete
        ? 'Unknown'
        : 'None'
      : triggerItems[0].primaryText
  const triggersPreviewMore = triggerItems.length > 1 ? `+${triggerItems.length - 1}` : undefined
  const triggersPreview = triggersPreviewMore
    ? `${triggersPreviewLead} ${triggersPreviewMore}`
    : triggersPreviewLead

  const inputs: [InputGroup, InputGroup, InputGroup, InputGroup] = [
    {
      id: 'domains',
      label: 'Domains',
      count: domainCount,
      badgeText: formatBadgeCount(domainCount, domainsCov.incomplete),
      incomplete: domainsCov.incomplete,
      coverageNote: domainsCov.note,
      preview: domainsPreview,
      previewLead: domainsPreviewLead,
      previewMore: domainsPreviewMore,
      items: domainItems,
      dashboardAction: {
        id: 'open-domains',
        label: 'Open Domains',
        kind: 'open-link',
        url: urls.domains,
        primary: true
      },
      draftActions: [
        {
          id: 'add-domain-route',
          label: 'Add custom domain or route',
          kind: 'draft',
          draft: makeDraft(
            'add-domain-route',
            'Add custom domain or route',
            'Add custom domain or route',
            `Help me add a custom domain or route to Worker "${graph.worker.name}". Ask me whether to attach a custom domain hostname or a route pattern (with its zone).`
          )
        }
      ]
    },
    {
      id: 'workers',
      label: 'Workers',
      count: workerItems.length,
      badgeText: formatBadgeCount(workerItems.length, workersCov.incomplete),
      incomplete: workersCov.incomplete,
      coverageNote: workersCov.note,
      preview: workersPreview,
      previewLead: workersPreviewLead,
      previewMore: workersPreviewMore,
      items: workerItems,
      // No dashboard page lists a Worker's callers (its Bindings page is its own outgoing ones);
      // each row opens its caller.
      draftActions: []
    },
    {
      id: 'queues',
      label: 'Queues',
      count: queueItems.length,
      badgeText: formatBadgeCount(queueItems.length, queuesCov.incomplete),
      incomplete: queuesCov.incomplete,
      coverageNote: queuesCov.note,
      preview: queuesPreview,
      previewLead: queuesPreviewLead,
      previewMore: queuesPreviewMore,
      items: queueItems,
      dashboardAction: {
        id: 'open-queues',
        label: 'Open Queues',
        kind: 'open-link',
        // This Worker's queue consumers are in its Settings › Trigger events, not the account list.
        url: urls.triggers,
        primary: true
      },
      draftActions: []
    },
    {
      id: 'triggers',
      label: 'Triggers',
      count: triggerItems.length,
      badgeText: formatBadgeCount(triggerItems.length, triggersCov.incomplete),
      incomplete: triggersCov.incomplete,
      coverageNote: triggersCov.note,
      preview: triggersPreview,
      previewLead: triggersPreviewLead,
      previewMore: triggersPreviewMore,
      previewMono: triggerItems.length > 0,
      items: triggerItems,
      dashboardAction: {
        id: 'open-triggers',
        label: 'Open Triggers',
        kind: 'open-link',
        url: urls.triggers,
        primary: true
      },
      draftActions: []
    }
  ]

  const totalEntryPoints = domainCount
  const totalTriggers = workerItems.length + queueItems.length + triggerItems.length
  const hasExpandableDetail =
    customDomainItems.length + routeItems.length > 2 ||
    workerItems.length > 1 ||
    queueItems.length > 1 ||
    triggerItems.length > 1

  const traffic: TrafficReceipt = {
    workersDev: devItem
      ? { hostname: devItem.primaryText, enabled: devItem.status === 'enabled' }
      : null,
    workersDevIncomplete: workersDevCov.incomplete,
    workersDevCoverageNote: workersDevCov.note,
    customDomains: customDomainItems,
    customDomainsIncomplete: customDomainsCov.incomplete,
    customDomainsCoverageNote: customDomainsCov.note,
    routes: routeItems,
    routesIncomplete: routesCov.incomplete,
    routesCoverageNote: routesCov.note,
    incomingWorkers: workerItems,
    incomingWorkersIncomplete: workersCov.incomplete,
    incomingWorkersCoverageNote: workersCov.note,
    incomingQueues: queueItems,
    incomingQueuesIncomplete: queuesCov.incomplete,
    incomingQueuesCoverageNote: queuesCov.note,
    schedules: triggerItems,
    schedulesIncomplete: triggersCov.incomplete,
    schedulesCoverageNote: triggersCov.note,
    totalEntryPoints,
    totalTriggers,
    hasExpandableDetail
  }

  const coverageItems = Object.keys(COVERAGE_LABELS)
    .flatMap((key) => (isCoverageKey(key) ? [[key, COVERAGE_LABELS[key]] as const] : []))
    .map(([key, label]): CoverageItem => {
      const entry = graph.coverage[key]
      return {
        key,
        label,
        state: entry.state,
        summary: describeCoverage(entry),
        isGap: isCoverageGap(entry),
        isUnsupported: entry.state === 'unsupported'
      }
    })
  const gaps = coverageItems.filter((c) => c.isGap)
  const unsupported = coverageItems.filter((c) => c.isUnsupported)

  const bannerText = gaps.length > 0 ? coverageBannerText(graph) : null

  const totalRelationships = graph.relationships.length
  const headerCountLabel =
    gaps.length > 0
      ? `${totalRelationships} returned`
      : `${totalRelationships} ${totalRelationships === 1 ? 'connection' : 'connections'}`

  const dep = graph.worker.deployment
  const previewsList: Array<PreviewUrlInfo> = previewRels.map((p) => ({
    url: p.endpoint.url,
    hostPath: safeText(p.endpoint.url.replace(/^https?:\/\//, '')),
    enabled: p.enabled,
    versionShort: p.deployedVersion.id.slice(0, 8),
    percentage: p.deployedVersion.percentage
  }))
  const deployment: DeploymentSummary | null = dep
    ? {
        id: dep.id,
        createdOn: dep.createdOn,
        versions: dep.versions.map((v) => ({
          id: v.id,
          shortId: v.id.slice(0, 8),
          percentage: v.percentage
        })),
        omittedVersions: dep.omittedVersions,
        isGradual: dep.versions.length > 1,
        splitLabel:
          dep.versions.length > 1
            ? dep.versions.map((v) => `${Math.round(v.percentage)}`).join('/')
            : null,
        previews: previewsList
      }
    : null

  const logs = graph.worker.logs ?? 'unknown'
  const traces = graph.worker.traces ?? 'unknown'
  const previews = graph.worker.previews ?? 'unknown'

  const enableLogsAction: GroundedAction | null =
    logs === 'disabled'
      ? {
          id: 'enable-logs',
          label: 'Turn on Workers Logs',
          kind: 'draft',
          draft: makeDraft(
            'enable-logs',
            'Turn on Workers Logs',
            'Turn on Workers Logs',
            `Help me turn on Workers Logs for Worker "${graph.worker.name}".`
          )
        }
      : null

  const enableTracesAction: GroundedAction | null =
    traces === 'disabled'
      ? {
          id: 'enable-traces',
          label: 'Turn on Traces',
          kind: 'draft',
          draft: makeDraft(
            'enable-traces',
            'Turn on Workers Traces',
            'Turn on Traces',
            `Help me turn on Workers Traces for Worker "${graph.worker.name}".`
          )
        }
      : null

  const workerActions: Array<GroundedAction> = [
    {
      id: 'open-observability',
      label: 'Open Observability',
      kind: 'open-link',
      url: urls.observability,
      primary: true
    },
    {
      id: 'open-deployments',
      label: 'Open Deployments',
      kind: 'open-link',
      url: urls.deployments
    },
    ...(enableLogsAction ? [enableLogsAction] : []),
    ...(enableTracesAction ? [enableTracesAction] : [])
  ]

  const bindingSelection = selectInlineBindings(bindingItems)

  const outputPreview =
    outputItems.length === 0
      ? outputsCov.incomplete
        ? 'Unknown'
        : 'None'
      : outputItems
          .map((item) =>
            item.kind === 'deadLetter' ? `DLQ ${item.primaryText}` : `Tail ${item.primaryText}`
          )
          .join(' · ')

  return {
    accountId: graph.accountId,
    workerName,
    fetchedAt: graph.fetchedAt,
    requestId: graph.requestId,
    reads: graph.reads,
    totalRelationships,
    headerCountLabel,
    observability: {
      logs,
      traces,
      previews,
      logsIncomplete: isCoverageGap(graph.coverage.logs),
      tracesIncomplete: isCoverageGap(graph.coverage.traces)
    },
    deployment,
    traffic,
    inputs,
    bindings: {
      items: bindingItems,
      inlineItems: bindingSelection.inlineItems,
      overflowCount: bindingSelection.overflowCount,
      overflowSummary: bindingSelection.overflowSummary,
      count: bindingItems.length,
      badgeText: formatBadgeCount(bindingItems.length, bindingsCov.incomplete),
      incomplete: bindingsCov.incomplete,
      coverageNote: bindingsCov.note,
      dashboardAction: {
        id: 'open-bindings',
        label: 'Open Bindings',
        kind: 'open-link',
        url: urls.bindings,
        primary: true
      },
      addAction: {
        id: 'add-binding',
        label: 'Add binding',
        kind: 'draft',
        draft: makeDraft(
          'add-binding',
          'Add binding',
          'Add binding',
          `Help me add a binding to Worker "${graph.worker.name}". Ask me which resource type (D1, KV, R2, Durable Object, Queue, Service, or AI), variable name, and target resource to attach.`
        )
      }
    },
    outputs: {
      items: outputItems,
      count: outputItems.length,
      badgeText: formatBadgeCount(outputItems.length, outputsCov.incomplete),
      incomplete: outputsCov.incomplete,
      coverageNote: outputsCov.note,
      preview: outputPreview,
      dashboardAction: {
        id: 'open-settings',
        label: 'Open Settings',
        kind: 'open-link',
        url: urls.settingsObservability,
        primary: true
      }
    },
    coverage: {
      items: coverageItems,
      gaps,
      unsupported,
      hasGaps: gaps.length > 0,
      bannerText,
      tone: coverageTone(graph)
    },
    workerUrls: urls,
    workerActions
  }
}
