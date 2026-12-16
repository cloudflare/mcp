import { z } from 'zod'
import { env } from 'cloudflare:workers'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'
import { authorize, isCatalogScope } from '../api-permissions'
import type { Connection } from '../api-permissions'
import { fillPathParams } from '../api-path-template'
import type { CallPlan } from '../forge-tools/plan'
import { ApiReadError, apiReader } from '../mcp-apps/api-read'
import { WWW_AUTHENTICATE_META_KEY } from '../scope-challenge'
import { ScopeChallenge } from '../scope-challenge'
import { DENIED_SCOPE_PATTERN, DIAGRAM_ERRORS, WorkerDiagramSchema } from './contract'
import type { DiagramInput, WorkerDiagram } from './contract'
import { projectConfiguration } from './project'
import type { DeployedVersion, QueueProducer } from './project'
import {
  Label,
  Settings,
  Deployment,
  DeploymentPage,
  Deployments,
  Version,
  ACTIVE_VERSION_LIMIT,
  observabilityState,
  NamePage,
  nameLists
} from './data'

type CoverageKey = keyof WorkerDiagram['coverage']
type Coverage = WorkerDiagram['coverage'][CoverageKey]
type Reason = Extract<Coverage, { state: 'partial' }>['reasons'][number]
type Relationship = WorkerDiagram['relationships'][number]
const Envelope = z.object({
  result: z.unknown(),
  success: z.boolean().optional(),
  result_info: z.unknown().optional()
})
const Page = z.object({
  page: z.number().int().positive(),
  total_pages: z.number().int().nonnegative(),
  total_count: z.number().int().nonnegative().optional(),
  per_page: z.number().int().positive().optional()
})
const operations = {
  account: ['accounts_get', '/accounts/{account_id}'],
  settings: [
    'workers_legacy_scripts_scriptAndVersionSettings_get',
    '/accounts/{account_id}/workers/scripts/{script_name}/settings'
  ],
  subdomain: ['workers_subdomains_get', '/accounts/{account_id}/workers/subdomain'],
  enabled: [
    'workers_legacy_scripts_subdomain_get',
    '/accounts/{account_id}/workers/scripts/{script_name}/subdomain'
  ],
  domains: ['workers_domains_list', '/accounts/{account_id}/workers/domains'],
  schedules: [
    'workers_scripts_schedules_get',
    '/accounts/{account_id}/workers/scripts/{script_name}/schedules'
  ],
  zones: ['zones_list', '/zones'],
  routes: ['workers_routes_list', '/zones/{zone_id}/workers/routes'],
  scripts: ['workers_legacy_scripts_list', '/accounts/{account_id}/workers/scripts'],
  workers: ['workers_list', '/accounts/{account_id}/workers/workers'],
  queues: ['queues_list', '/accounts/{account_id}/queues'],
  deployments: [
    'workers_deployments_list',
    '/accounts/{account_id}/workers/scripts/{script_name}/deployments'
  ],
  version: [
    'workers_versions_get',
    '/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}'
  ],
  d1: ['d1_list', '/accounts/{account_id}/d1/database'],
  kv: ['kv_namespaces_list', '/accounts/{account_id}/storage/kv/namespaces'],
  namespaces: [
    'durableObjects_namespaces_list',
    '/accounts/{account_id}/workers/durable_objects/namespaces'
  ]
} as const

type Operation = keyof typeof operations
class Stop extends Error {
  constructor(readonly reason: 'budget' | 'deadline' | 'cancelled') {
    super(reason)
  }
}
class Challenge extends Error {
  constructor(readonly result: CallToolResult) {
    super('authorization')
  }
}
/** Cloudflare's rate limit held a read longer than a retry waits: the run ends, saying how long. */
class RateLimited extends Error {
  constructor(readonly result: CallToolResult) {
    super('rateLimited')
  }
}
class ReadFailure extends Error {
  constructor(
    readonly denied = false,
    readonly status?: number,
    /** For a refused read, the OAuth scope the connection lacks, as authorize() names it. */
    readonly scope?: string,
    /** Cloudflare's `errors[].code` values, to tell one 404 from another. */
    readonly codes: ReadonlyArray<number> = []
  ) {
    super('readFailure')
  }
}

// The collector stops, steps up and records failures through these private error classes.
// oxlint-disable-next-line @nkzw/no-instanceof -- Thrown only by this module, never across a realm.
const isStop = (error: unknown): error is Stop => error instanceof Stop
// oxlint-disable-next-line @nkzw/no-instanceof -- Thrown only by this module, never across a realm.
const isChallenge = (error: unknown): error is Challenge => error instanceof Challenge
// oxlint-disable-next-line @nkzw/no-instanceof -- Thrown only by this module, never across a realm.
const isReadFailure = (error: unknown): error is ReadFailure => error instanceof ReadFailure
// oxlint-disable-next-line @nkzw/no-instanceof -- Thrown only by this module, never across a realm.
const isRateLimited = (error: unknown): error is RateLimited => error instanceof RateLimited
/** A step-up challenge or a long rate limit: either ends the whole run with its own tool error. */
const endsRun = (error: unknown) => isChallenge(error) || isRateLimited(error)
/** Which failure a lane reports when several fail: a challenge, then a rate limit, then the first. */
const rank = (error: unknown) => (isChallenge(error) ? 2 : isRateLimited(error) ? 1 : 0)
const isApiReadError = (error: unknown): error is ApiReadError => error instanceof ApiReadError
/** What the collector reads with: the request's credential, connection and step-up challenge. */
type CollectorContext = {
  readonly props: AuthProps
  readonly connection: Connection
  readonly scopeChallenge: ScopeChallenge
}
/** Names the App in fetchWithRetry's logs. */
const CALLER = 'workers_diagram'

/**
 * Cloudflare's 404 code for a Worker that exists but has no versions: one created with
 * `POST /workers/workers` and never given code. Its list, get and search all name it, but its
 * script settings answer 404 with this code, not 10007, so it isn't "not found".
 */
const NO_VERSIONS_CODE = 10_222
/** Whether a 404 is the one for a Worker with no versions. */
const hasNoVersions = (status: number | undefined, codes: ReadonlyArray<number>) =>
  status === 404 && codes.includes(NO_VERSIONS_CODE)

/** Every reader leaves Cloudflare's response body out of its errors, which a run may pass on. */
const READER_OPTIONS = { withoutErrorBody: true }

/**
 * A refused or rate-limited read's tool error, kept for its explanation, wait and step-up `_meta`.
 * The readers already leave the response body out (READER_OPTIONS); this cuts the text to 2 KB.
 */
function capped(result: CallToolResult): CallToolResult {
  return {
    ...result,
    content: result.content.map((content) => ({
      type: 'text' as const,
      text:
        content.type === 'text'
          ? content.text.slice(0, 2048)
          : 'Worker diagram authorization required.'
    }))
  }
}
function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

/**
 * Runs `run` over `items`, at most `limit` at a time, and rethrows the first failure after all
 * settle. A step-up Challenge wins over an earlier failure, and a rate limit over any other, so a
 * Stop from one lane can't hide another lane's missing scope, or how long to wait, from the client.
 */
async function inParallel<T>(items: Array<T>, limit: number, run: (item: T) => Promise<void>) {
  let next = 0
  let failed = false
  let failure: unknown
  const lane = async () => {
    while (next < items.length && !failed) {
      const item = items[next++]
      try {
        await run(item)
      } catch (error) {
        if (!failed || rank(error) > rank(failure)) {
          failure = error
        }
        failed = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  if (failed) {
    throw failure
  }
}

/**
 * Whether the sign-in's account list has this account. Asked only once Cloudflare refused a read,
 * since the list is the one stored at sign-in and may be older than an account's membership. An
 * empty list (too many accounts to store) proves nothing, so it counts as having it.
 */
function signInHasAccount(props: AuthProps, accountId: string): boolean {
  if (props.type === 'account_token') {
    return props.account.id.toLowerCase() === accountId.toLowerCase()
  }
  return (
    !props.accounts.length ||
    props.accounts.some((account) => account.id.toLowerCase() === accountId.toLowerCase())
  )
}

/**
 * The account that has this Worker, when the caller did not name one. Probes the Worker's settings
 * in each account the sign-in can read, in parallel, through the App reader, outside the
 * collection's read budget. Only a 200 says the Worker is there and only a 404 that it isn't: a
 * refusal steps up or is the root refusal, a long 429 says how long to wait, and anything else is
 * the root failure, never "not found" (sandmich's and sam-huckaby's review of #454).
 */
async function findWorkerAccount(
  scriptName: string,
  context: CollectorContext,
  signal: AbortSignal,
  deadlineAt: number
): Promise<string | CallToolResult> {
  const { props, scopeChallenge } = context
  if (props.type === 'account_token') {
    return props.account.id
  }
  const accounts = props.accounts.filter((account) => /^[a-fA-F0-9]{32}$/.test(account.id))
  if (!accounts.length) {
    // The grant keeps no list for a sign-in with too many accounts, only their count.
    return failure(props.accountCount ? DIAGRAM_ERRORS.tooManyAccounts : DIAGRAM_ERRORS.noAccounts)
  }
  const reader = apiReader(context, lookupSignal(signal, deadlineAt), CALLER, READER_OPTIONS)
  const probes = await Promise.all(
    accounts.map(async (account) => {
      try {
        await reader.get(
          `/accounts/${account.id}/workers/scripts/${encodeURIComponent(scriptName)}/settings`,
          z.unknown()
        )
        return { account, found: true as const }
      } catch (error) {
        return { account, found: false as const, error }
      }
    })
  )
  if (signal.aborted) {
    return failure(DIAGRAM_ERRORS.cancelled)
  }
  // A Worker with no versions is there too: the collector reads it again and says so.
  const matches = probes.flatMap((probe) =>
    probe.found ||
    (isApiReadError(probe.error) && hasNoVersions(probe.error.status, probe.error.codes))
      ? [probe.account]
      : []
  )
  if (matches.length > 1) {
    return failure(
      DIAGRAM_ERRORS.ambiguous(
        matches.map((account) => `${account.name} (${account.id})`).join(', ')
      )
    )
  }
  if (matches.length === 1) {
    return matches[0].id
  }
  const unproven = probes.flatMap((probe) =>
    !probe.found && !(isApiReadError(probe.error) && probe.error.status === 404)
      ? [probe.error]
      : []
  )
  if (unproven.length) {
    const refused = unproven.filter(isApiReadError)
    const challenge = refused.find((error) => error.result._meta?.[WWW_AUTHENTICATE_META_KEY])
    if (challenge || scopeChallenge.response) {
      return capped((challenge ?? refused[0]).result)
    }
    const limited = refused.find((error) => error.status === 429)
    if (limited) {
      return capped(limited.result)
    }
    return failure(
      refused.some((error) => error.status === 401 || error.status === 403)
        ? DIAGRAM_ERRORS.rootDenied
        : DIAGRAM_ERRORS.rootFailed
    )
  }
  const names = await workerNamesIn(
    accounts.map((account) => account.id),
    context,
    signal,
    deadlineAt
  )
  if (signal.aborted) {
    return failure(DIAGRAM_ERRORS.cancelled)
  }
  return failure(DIAGRAM_ERRORS.notFoundIn(accounts.length, closestWorkerNames(scriptName, names)))
}

/** Levenshtein distance, with a swap of two neighbours counted once ("companoin"). */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  )
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2][j - 2] + 1)
      }
      rows[i][j] = best
    }
  }
  return rows[a.length][b.length]
}

/** The longest Worker name Cloudflare accepts. */
const WORKER_NAME_MAX = 63
/** The most Worker names compared for one call, across every account read. */
export const WORKER_NAMES_COMPARED_MAX = 10_000

/**
 * The Worker names closest to a misspelt one, nearest first, at most three: within two edits, or
 * a quarter of the name's length for a long one. Case is ignored.
 */
export function closestWorkerNames(
  target: string,
  names: ReadonlyArray<string>,
  /** How far apart two names are; a test passes its own to see which names it's asked about. */
  distanceOf: (a: string, b: string) => number = editDistance
): Array<string> {
  const wanted = target.toLowerCase()
  // A Worker name is a DNS label, at most 63 characters: a longer one names no Worker. With the
  // cap on names, for the whole call however many accounts were read, the work stays at
  // 10,000 names of 63² cells at most.
  if (wanted.length > WORKER_NAME_MAX) {
    return []
  }
  const limit = Math.max(2, Math.floor(wanted.length / 4))
  return [...new Set(names)]
    .slice(0, WORKER_NAMES_COMPARED_MAX)
    .flatMap((name) => {
      // Lengths further apart than the limit are further apart in edits too: skip the matrix.
      if (Math.abs(name.length - wanted.length) > limit) {
        return []
      }
      const distance = distanceOf(wanted, name.toLowerCase())
      return name !== target && distance <= limit ? [{ name, distance }] : []
    })
    .sort((x, y) => x.distance - y.distance || x.name.localeCompare(y.name))
    .slice(0, 3)
    .map(({ name }) => name)
}

const ScriptNames = z.object({
  result: z.array(z.object({ id: z.string().min(1).max(256) })).max(10_000)
})

/**
 * The names of the Workers in these accounts, to suggest one for a name that wasn't found. One
 * list read per account through the App reader (at most 1 MB each), in parallel, outside the
 * collection's read budget; an account that refuses or fails adds no names, and records no
 * step-up: the suggestion is optional.
 */
async function workerNamesIn(
  accountIds: ReadonlyArray<string>,
  context: CollectorContext,
  signal: AbortSignal,
  deadlineAt: number
): Promise<Array<string>> {
  const reader = apiReader(
    { ...context, scopeChallenge: new ScopeChallenge(undefined) },
    lookupSignal(signal, deadlineAt),
    CALLER,
    READER_OPTIONS
  )
  const lists = await Promise.all(
    accountIds.map((accountId) =>
      reader
        .get(`/accounts/${accountId}/workers/scripts`, ScriptNames)
        .then((body) => body.result.map((script) => script.id))
        .catch(() => [])
    )
  )
  return lists.flat()
}

/** The listener a cancellable wait starts with, before it has one to remove. */
const ignore = (): void => undefined

/** A URL's query parameters in a stable order, to compare two URLs' queries. */
const sortedQuery = (value: URL) =>
  [...value.searchParams]
    .map((pair) => JSON.stringify(pair))
    .sort()
    .join(',')

/** `result_info` of a list read, which some endpoints send without `total_pages`. */
const ListPage = z.object({
  page: z.number().int().positive(),
  total_pages: z.number().int().nonnegative().optional(),
  total_count: z.number().int().nonnegative().optional(),
  count: z.number().int().nonnegative().optional()
})

/**
 * Mark a list read partial unless its `result_info` proves one complete page of `count` items:
 * page 1 of at most one page holding `total_count` items. An endpoint that sends no `total_pages`
 * (`/workers/domains`) proves it with `count` and `total_count` both equal to the rows it sent.
 */
function enumeration(info: unknown, partial: (reason: Reason) => void, count: number) {
  const parsed = ListPage.safeParse(info)
  if (!parsed.success) {
    partial('unprovenEnumeration')
    return
  }
  const page = parsed.data
  if (page.total_pages === undefined) {
    if (page.page !== 1 || page.count === undefined) {
      partial('unprovenEnumeration')
    } else if (page.count !== count) {
      partial('readFailure')
    }
  } else {
    if (page.page !== 1 || page.total_pages > 1) {
      partial('unsupportedPagination')
    }
    if (page.total_pages === 0 && count > 0) {
      partial('readFailure')
    }
  }
  if (page.total_count !== count) {
    partial('unprovenEnumeration')
  }
}

/**
 * Mark a read of an unpaginated list partial only if it claims more than one page. Such an
 * endpoint (`/zones/{zone_id}/workers/routes`) takes no page parameters and sends no
 * `result_info`, so a successful answer is the whole list.
 */
function unpaginated(info: unknown, partial: (reason: Reason) => void) {
  const parsed = ListPage.safeParse(info)
  if (parsed.success && (parsed.data.page !== 1 || (parsed.data.total_pages ?? 1) > 1)) {
    partial('unsupportedPagination')
  }
}

const WorkerInventoryRow = z.object({
  name: Label,
  references: z.unknown().optional(),
  tail_consumers: z.array(z.object({ name: Label }))
})
const WorkerServiceReferences = z.object({ workers: z.array(z.object({ name: Label })) })
const WORKER_INVENTORY_PAGE_SIZE = 100
const WORKER_INVENTORY_PAGE_LIMIT = 5

/** How long one call may take, account lookup included: well inside the TS SDK's 60 s timeout. */
export const DIAGRAM_DEADLINE_MS = 45_000
/** The most an account lookup or a name lookup may take, within what's left of the deadline. */
export const LOOKUP_TIMEOUT_MS = 10_000

/** The ms a lookup may take now: its own cap, cut to what's left of the call's deadline. */
export function lookupWindow(deadlineAt: number, now = Date.now()): number {
  return Math.max(0, Math.min(LOOKUP_TIMEOUT_MS, deadlineAt - now))
}

function lookupSignal(signal: AbortSignal, deadlineAt: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(lookupWindow(deadlineAt))])
}

/** Request-local bounds only. An external admission gate must enforce any run-wide approval. */
export async function collectWorkerDiagram(
  requested: DiagramInput,
  { signal, ...context }: CollectorContext & { signal: AbortSignal }
): Promise<CallToolResult> {
  const { props, connection, scopeChallenge } = context
  // One deadline for the whole call: the account lookup spends from it (sam-huckaby's review).
  const deadlineAt = Date.now() + DIAGRAM_DEADLINE_MS
  const account =
    requested.account_id ??
    (await findWorkerAccount(requested.script_name, context, signal, deadlineAt))
  if (typeof account !== 'string') {
    return account
  }
  const input = { account_id: account, script_name: requested.script_name }
  if (props.type === 'account_token' && props.account.id !== input.account_id) {
    return failure(DIAGRAM_ERRORS.accountMismatch)
  }

  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, Math.max(0, deadlineAt - Date.now()))
  const rootReader = apiReader(
    { props, connection, scopeChallenge },
    controller.signal,
    CALLER,
    READER_OPTIONS
  )
  // A scratch challenge: a refused secondary read explains itself but records no step-up.
  const reader = apiReader(
    { props, connection, scopeChallenge: new ScopeChallenge(undefined) },
    controller.signal,
    CALLER,
    READER_OPTIONS
  )
  let attempts = 0
  let rootEstablished = false
  let rootMissing = false
  let rootUnversioned = false
  let rootDenied = false
  // The account read itself was refused: a settings refusal after it answered is a permission.
  let accountDenied = false
  const worker: WorkerDiagram['worker'] = { name: input.script_name }
  const relationships: Array<Relationship> = []
  const relationshipKeys = new Set<string>()
  const queueProducers: Array<QueueProducer> = []
  const deployedVersions: Array<{ id: string; percentage: number; urls: Array<string> }> = []
  let omittedRootVersions = 0
  let omittedReverseVersions = 0
  let inventoryTailCoverage: Coverage | undefined
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- One entry per key of the coverage schema, so it is the coverage object.
  const coverage = Object.fromEntries(
    Object.keys(WorkerDiagramSchema.shape.coverage.shape).map((key) => [
      key,
      { state: 'notAttempted', reads: 0, reason: 'dependency' }
    ])
  ) as WorkerDiagram['coverage']
  coverage.emailTriggers = { state: 'unsupported', reads: 0 }
  const verifiedZones = new Set<string>()
  const check = () => {
    if (signal.aborted) {
      throw new Stop('cancelled')
    }
    if (controller.signal.aborted || Date.now() >= deadlineAt) {
      throw new Stop('deadline')
    }
    if (attempts >= 48) {
      throw new Stop('budget')
    }
  }
  async function wait<T>(promise: Promise<T>): Promise<T> {
    let onAbort: () => void = ignore
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Stop(signal.aborted ? 'cancelled' : 'deadline'))
      controller.signal.addEventListener('abort', onAbort, { once: true })
      if (controller.signal.aborted || signal.aborted) {
        onAbort()
      }
    })
    try {
      return await Promise.race([promise, cancelled])
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
    }
  }
  const add = (edge: Relationship) => {
    if (signal.aborted) {
      throw new Stop('cancelled')
    }
    if (controller.signal.aborted || Date.now() >= deadlineAt) {
      throw new Stop('deadline')
    }
    const safe = WorkerDiagramSchema.shape.relationships.element.parse(edge)
    const key = JSON.stringify(safe)
    if (relationshipKeys.has(key)) {
      return
    }
    if (relationships.length >= 200) {
      throw new Stop('budget')
    }
    relationshipKeys.add(key)
    relationships.push(safe)
  }

  /**
   * One budgeted GET. A refusal of a `root` read (the account, the Worker's settings) steps up
   * when the connection lacks a scope, since nothing can be drawn without it; any other read's
   * refusal is its category's `denied`, which names the scope the connection lacks when one stands out, and keeps the rest of the map.
   */
  async function read(
    op: Operation,
    path: Record<string, string> = {},
    query?: Record<string, string | number>,
    { root = false }: { root?: boolean } = {}
  ) {
    check()
    const [name, template] = operations[op]
    const args = { ...(Object.keys(path).length && { path }), ...(query && { query }) }
    const plan = await wait<CallPlan>(
      env.FORGE_TOOLS.plan(name, args, {
        baseUrl: env.CLOUDFLARE_API_BASE
      })
    )
    check()
    if (plan.kind !== 'request') {
      throw new ReadFailure()
    }
    const base = new URL(env.CLOUDFLARE_API_BASE)
    const url = new URL(plan.url)
    const expectedPath = fillPathParams(template, (key) => encodeURIComponent(path[key] ?? ''))
    const expectedPathname = base.pathname.replace(/\/$/, '') + expectedPath
    const expected = new URL(base.origin + expectedPathname)
    for (const [key, value] of Object.entries(query ?? {})) {
      expected.searchParams.set(key, String(value))
    }
    if (
      plan.method !== 'GET' ||
      plan.body !== undefined ||
      plan.template !== template ||
      url.origin !== base.origin ||
      url.pathname !== expectedPathname ||
      url.username ||
      url.password ||
      url.hash ||
      sortedQuery(url) !== sortedQuery(expected) ||
      (path.account_id !== undefined && path.account_id !== input.account_id) ||
      (op === 'zones' && query?.['account.id'] !== input.account_id) ||
      (op === 'routes' && !verifiedZones.has(path.zone_id))
    ) {
      throw new ReadFailure()
    }
    check()
    attempts++
    let envelope: z.infer<typeof Envelope>
    try {
      envelope = await wait((root ? rootReader : reader).get(expectedPath + url.search, Envelope))
    } catch (error) {
      if (signal.aborted) {
        throw new Stop('cancelled')
      }
      if (controller.signal.aborted || Date.now() >= deadlineAt) {
        throw new Stop('deadline')
      }
      if (isStop(error)) {
        throw error
      }
      if (!isApiReadError(error)) {
        // Too large, not JSON, or not an envelope.
        throw new ReadFailure()
      }
      if (root && (scopeChallenge.response || error.result._meta?.[WWW_AUTHENTICATE_META_KEY])) {
        throw new Challenge(capped(error.result))
      }
      if (error.status === 429) {
        // fetchWithRetry already waited out a short hold; a longer one ends the run with its wait.
        throw new RateLimited(capped(error.result))
      }
      const denied = error.status === 401 || error.status === 403
      throw new ReadFailure(
        denied,
        error.status,
        denied ? missingScope(plan, expectedPath) : undefined,
        error.codes
      )
    }
    if (signal.aborted) {
      throw new Stop('cancelled')
    }
    if (controller.signal.aborted || Date.now() >= deadlineAt) {
      throw new Stop('deadline')
    }
    if (envelope.success === false) {
      throw new ReadFailure()
    }
    return envelope
  }

  /**
   * The one catalog scope a refused read asks for, so a `denied` category can say what to grant.
   * A scope the contract can't carry is dropped: the worst case is a missing hint, never a failed
   * diagram.
   */
  function missingScope(plan: Extract<CallPlan, { kind: 'request' }>, path: string) {
    const authorization = authorize(
      connection,
      { method: 'GET', path, template: plan.template },
      plan.permissions
    )
    return authorization.kind === 'missing' &&
      authorization.scope &&
      isCatalogScope(authorization.scope) &&
      DENIED_SCOPE_PATTERN.test(authorization.scope)
      ? authorization.scope
      : undefined
  }

  const accountPath = { account_id: input.account_id }
  const scriptPath = { ...accountPath, script_name: input.script_name }

  // The target's references list service callers. Tail consumers point the other way:
  // inspect every inventory row's outgoing tails to discover who sends tails to the target.
  async function readIncomingWorkerInventory() {
    const workers = new Map<string, z.infer<typeof WorkerInventoryRow>>()
    let total: number | undefined
    for (let page = 1; page <= WORKER_INVENTORY_PAGE_LIMIT; page++) {
      const body = await read('workers', accountPath, {
        page,
        per_page: WORKER_INVENTORY_PAGE_SIZE,
        order_by: 'name',
        order: 'asc'
      })
      const info = ListPage.safeParse(body.result_info).data
      const rows = z.array(WorkerInventoryRow).safeParse(body.result).data
      if (
        !rows ||
        info?.page !== page ||
        info.total_count === undefined ||
        (info.count !== undefined && info.count !== rows.length) ||
        (total !== undefined && total !== info.total_count) ||
        info.total_count > WORKER_INVENTORY_PAGE_SIZE * WORKER_INVENTORY_PAGE_LIMIT
      ) {
        return
      }
      total = info.total_count
      for (const row of rows) {
        if (workers.has(row.name)) {
          return
        }
        workers.set(row.name, row)
      }
      if (workers.size > total) {
        return
      }
      if (workers.size === total) {
        if (info.total_pages !== undefined && info.total_pages !== page) {
          return
        }
        const target = workers.get(input.script_name)
        const references = WorkerServiceReferences.safeParse(target?.references).data
        if (!references) {
          return
        }
        return {
          serviceCallers: references.workers.map(({ name }) => name),
          tailSources: [...workers.values()].filter((row) =>
            row.tail_consumers.some(({ name }) => name === input.script_name)
          )
        }
      }
      if (!rows.length || (info.total_pages !== undefined && info.total_pages <= page)) {
        return
      }
    }
  }

  async function category(
    keys: Array<CoverageKey>,
    action: (partial: (reason: Reason) => void) => Promise<void>
  ) {
    const start = attempts
    const edgeStart = relationships.length
    const reasons = new Set<Reason>()
    try {
      await action((reason) => reasons.add(reason))
      for (const key of keys) {
        coverage[key] = reasons.size
          ? { state: 'partial', reads: attempts - start, reasons: [...reasons] }
          : { state: 'complete', reads: attempts - start }
      }
    } catch (error) {
      if (endsRun(error) || (isStop(error) && error.reason === 'cancelled')) {
        throw error
      }
      for (const key of keys) {
        if (isStop(error)) {
          coverage[key] =
            attempts === start && relationships.length === edgeStart
              ? {
                  state: 'notAttempted',
                  reads: 0,
                  reason: error.reason === 'deadline' ? 'deadline' : 'budget'
                }
              : {
                  state: 'partial',
                  reads: attempts - start,
                  reasons: [error.reason === 'deadline' ? 'deadline' : 'budget']
                }
        } else {
          coverage[key] =
            relationships.length > edgeStart || attempts - start > 1
              ? {
                  state: 'partial',
                  reads: attempts - start,
                  reasons: [...new Set<Reason>([...reasons, 'readFailure'])]
                }
              : {
                  ...(isReadFailure(error) && error.denied
                    ? { state: 'denied', ...(error.scope && { scope: error.scope }) }
                    : { state: 'failed' }),
                  reads: attempts - start
                }
        }
      }
      if (isStop(error)) {
        throw error
      }
    }
  }

  function project(
    settings: z.infer<typeof Settings>,
    source: string,
    partial: (reason: Reason) => void,
    deployedVersion?: DeployedVersion
  ) {
    projectConfiguration(settings, {
      source,
      target: input.script_name,
      partial,
      add,
      deployedVersion,
      producer(binding) {
        queueProducers.push(binding)
        coverage.queues = { state: 'partial', reads: 0, reasons: ['unprovenEnumeration'] }
      }
    })
  }

  async function activeDeployment(name: string) {
    const response = await read(
      'deployments',
      { ...accountPath, script_name: name },
      { page: 1, per_page: 1 }
    )
    DeploymentPage.parse(response.result_info)
    const body = Deployments.parse(response.result)
    return Deployment.parse(body.deployments[0])
  }

  try {
    if (props.type === 'user_token') {
      z.object({ id: z.literal(input.account_id) }).parse(
        (
          await read('account', accountPath, undefined, { root: true }).catch((error: unknown) => {
            if (isReadFailure(error) && error.denied) {
              rootDenied = true
              accountDenied = true
            }
            throw error
          })
        ).result
      )
    }
    const rootStart = attempts
    const root = Settings.parse(
      (
        await read('settings', scriptPath, undefined, { root: true }).catch((error: unknown) => {
          if (isReadFailure(error) && hasNoVersions(error.status, error.codes)) {
            rootUnversioned = true
          } else if (isReadFailure(error) && error.status === 404) {
            rootMissing = true
          }
          if (isReadFailure(error) && error.denied) {
            rootDenied = true
          }
          throw error
        })
      ).result
    )
    rootEstablished = true
    for (const field of ['logs', 'traces'] as const) {
      const state = observabilityState(root.observability, field)
      if (state !== 'unknown') {
        worker[field] = state
      }
      coverage[field] =
        state === 'unknown'
          ? { state: 'partial', reads: attempts - rootStart, reasons: ['unprovenEnumeration'] }
          : { state: 'complete', reads: attempts - rootStart }
    }
    coverage.workerSettings = { state: 'complete', reads: attempts - rootStart }
    await category(['outgoingTails'], async (partial) => {
      project({ ...root, bindings: [] }, input.script_name, partial)
    })
    await category(['deployment'], async () => {
      const deployment = await activeDeployment(input.script_name)
      const active = deployment.versions.filter((version) => version.percentage > 0)
      worker.deployment = {
        id: deployment.id,
        createdOn: deployment.created_on,
        versions: deployment.versions.map((version) => ({
          id: version.version_id,
          percentage: version.percentage
        })),
        omittedVersions: Math.max(0, active.length - ACTIVE_VERSION_LIMIT)
      }
      omittedRootVersions = worker.deployment.omittedVersions
    })
    const { deployment } = worker
    if (deployment) {
      await category(['deployedBindings', 'resourceBindings'], async (partial) => {
        const active = deployment.versions.filter((version) => version.percentage > 0)
        if (active.length > ACTIVE_VERSION_LIMIT) {
          partial('versionLimit')
        }
        for (const version of active.slice(0, ACTIVE_VERSION_LIMIT)) {
          try {
            const detail = Version.parse(
              (
                await read('version', {
                  ...accountPath,
                  worker_id: input.script_name,
                  version_id: version.id
                })
              ).result
            )
            if (detail.id !== version.id) {
              throw new ReadFailure()
            }
            deployedVersions.push({ ...version, urls: detail.urls })
            project(
              { bindings: detail.bindings, tail_consumers: [] },
              input.script_name,
              partial,
              active.length > 1 ? version : undefined
            )
          } catch (error) {
            if (isStop(error) || endsRun(error)) {
              throw error
            }
            partial('readFailure')
          }
        }
      })
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- nameLists is a literal object, so its entries are its own keys and values.
    for (const [key, config] of Object.entries(nameLists) as Array<
      [keyof typeof nameLists, (typeof nameLists)[keyof typeof nameLists]]
    >) {
      await category([key], async (partial) => {
        const edges = relationships.filter(
          (edge) => edge.kind === 'resourceBinding' && edge.endpoint.resourceType === config.type
        )
        if (coverage.deployedBindings.state !== 'complete') {
          partial('unprovenEnumeration')
        }
        if (!edges.length) {
          return
        }
        const body = await read(config.operation, accountPath, config.query)
        const rows = config.rows.parse(body.result)
        const names = new Map<string, string | null>()
        for (const row of rows) {
          names.set(row.id, names.has(row.id) ? null : row.name)
        }
        // The list is read only to name the bound IDs, so naming every one of them is complete
        // whatever the list's size; only an ID left unnamed needs the list proven whole.
        let unnamed = false
        let ambiguous = false
        for (const edge of edges) {
          if (edge.kind !== 'resourceBinding') {
            continue
          }
          const name = edge.endpoint.id && names.get(edge.endpoint.id)
          if (name) {
            edge.endpoint.name = name
          } else {
            unnamed = true
            ambiguous ||= Boolean(edge.endpoint.id && names.has(edge.endpoint.id))
          }
        }
        if (!unnamed) {
          return
        }
        const info = NamePage.safeParse(body.result_info)
        if (
          !ambiguous &&
          info.success &&
          info.data.total_count === rows.length &&
          (info.data.total_pages ?? 1) <= 1 &&
          (info.data.count === undefined || info.data.count === rows.length)
        ) {
          // The whole list was read and has none of the unnamed IDs, so they aren't in the
          // account: the binding points at a deleted resource, and the card must not link to it.
          return
        }
        partial('unprovenEnumeration')
        if (info.success) {
          if (info.data.total_pages !== undefined && info.data.total_pages > 1) {
            partial('unsupportedPagination')
          }
          if (
            (info.data.count !== undefined && info.data.count !== rows.length) ||
            (info.data.total_pages === 0 && rows.length > 0)
          ) {
            partial('readFailure')
          }
        }
      })
    }
    let previewState: boolean | undefined
    await category(['workersDev'], async () => {
      const domain = z
        .object({ subdomain: Label })
        .parse((await read('subdomain', accountPath)).result)
      const enabled = z
        .object({ enabled: z.boolean(), previews_enabled: z.boolean().optional() })
        .parse((await read('enabled', scriptPath)).result)
      add({
        kind: 'workersDev',
        endpoint: {
          kind: 'workersDev',
          hostname: `${input.script_name}.${domain.subdomain}.workers.dev`
        },
        enabled: enabled.enabled
      })
      previewState = enabled.previews_enabled
    })
    await category(['previews'], async (partial) => {
      worker.previews =
        previewState === undefined ? 'unknown' : previewState ? 'enabled' : 'disabled'
      if (worker.previews === 'unknown' || coverage.deployedBindings.state !== 'complete') {
        partial('unprovenEnumeration')
      }
      if (worker.deployment?.omittedVersions) {
        partial('versionLimit')
      }
      for (const version of deployedVersions) {
        for (const url of version.urls) {
          const parsed = new URL(url)
          if (
            parsed.protocol !== 'https:' ||
            parsed.username ||
            parsed.password ||
            parsed.port ||
            parsed.search ||
            parsed.hash ||
            !parsed.hostname.endsWith('.workers.dev')
          ) {
            partial('readFailure')
            continue
          }
          add({
            kind: 'preview',
            endpoint: { kind: 'preview', url },
            enabled: worker.previews,
            deployedVersion: { id: version.id, percentage: version.percentage }
          })
        }
      }
    })
    await category(['customDomains'], async (partial) => {
      const body = await read('domains', accountPath, { service: input.script_name })
      const domains = z
        .array(z.object({ service: Label, hostname: Label, enabled: z.boolean() }))
        .parse(body.result)
      for (const domain of domains) {
        if (domain.service === input.script_name) {
          add({
            kind: 'customDomain',
            endpoint: { kind: 'customDomain', hostname: domain.hostname },
            enabled: domain.enabled
          })
        }
      }
      enumeration(body.result_info, partial, domains.length)
    })
    await category(['schedules'], async () => {
      const schedules = z
        .object({ schedules: z.array(z.object({ cron: Label })) })
        .parse((await read('schedules', scriptPath)).result)
      for (const schedule of schedules.schedules) {
        add({ kind: 'schedule', endpoint: { kind: 'schedule', cron: schedule.cron } })
      }
    })
    await category(['routes'], async (partial) => {
      let zoneCount = 0
      const seenZones = new Set<string>()
      let expectedPages: number | undefined
      for (let page = 1; page <= 5; page++) {
        const body = await read('zones', {}, { 'account.id': input.account_id, page, per_page: 50 })
        const zones = z
          .array(z.object({ id: Label, account: z.object({ id: Label }).optional() }))
          .parse(body.result)
        // Cloudflare filters /zones to what the credential may see and says nothing. An OAuth
        // connection's emptied list comes back refused (refusalFor); a direct token's can't be
        // told apart from an account with no zones, so "no routes" is unproven.
        if (page === 1 && !zones.length && connection.kind === 'direct') {
          partial('unprovenEnumeration')
        }
        const info = Page.safeParse(body.result_info)
        if (
          info.success &&
          (info.data.page !== page ||
            (expectedPages !== undefined && info.data.total_pages !== expectedPages))
        ) {
          throw new ReadFailure()
        }
        if (info.success) {
          expectedPages = info.data.total_pages
        }
        const batch: Array<string> = []
        let limited = false
        for (const zone of zones) {
          if (seenZones.has(zone.id)) {
            throw new ReadFailure()
          }
          seenZones.add(zone.id)
          if (zone.account?.id !== input.account_id) {
            partial('unprovenEnumeration')
            continue
          }
          if (zoneCount >= 10) {
            partial('rowLimit')
            limited = true
            break
          }
          zoneCount++
          verifiedZones.add(zone.id)
          batch.push(zone.id)
        }
        await inParallel(batch, 10, async (zoneId) => {
          try {
            const routeBody = await read('routes', { zone_id: zoneId })
            const routes = z
              .array(
                z.object({
                  script: Label.nullable().optional(),
                  pattern: z.string().min(1).max(512)
                })
              )
              .parse(routeBody.result)
            unpaginated(routeBody.result_info, partial)
            for (const route of routes) {
              if (route.script === input.script_name) {
                add({
                  kind: 'route',
                  endpoint: { kind: 'route', zoneId, pattern: route.pattern }
                })
              }
            }
          } catch (error) {
            if (isStop(error) || endsRun(error)) {
              throw error
            }
            partial('readFailure')
          }
        })
        if (limited) {
          return
        }
        if (!info.success) {
          partial('unprovenEnumeration')
          return
        }
        if (
          info.data.total_pages < page &&
          !(page === 1 && zones.length === 0 && info.data.total_pages === 0)
        ) {
          throw new ReadFailure()
        }
        if (info.data.total_pages <= page) {
          if (info.data.total_count !== seenZones.size) {
            partial('unprovenEnumeration')
          }
          return
        }
        if (!zones.length) {
          throw new ReadFailure()
        }
        if (page === 5) {
          partial('pageLimit')
        }
      }
    })
    let unknownDeadLetterConfiguration = false
    await category(['queues', 'deadLetters'], async (partial) => {
      if (coverage.deployedBindings.state !== 'complete') {
        partial('unprovenEnumeration')
      }
      if (omittedRootVersions) {
        partial('versionLimit')
      }
      const body = await read('queues', accountPath)
      const queues = z
        .array(
          z.object({
            queue_id: Label,
            queue_name: Label.optional(),
            consumers_total_count: z.number().int().nonnegative().optional(),
            consumers: z
              .array(
                z.object({
                  type: z.string().optional(),
                  script_name: Label.optional(),
                  // The list sends a consumer's Worker as `script`; `script_name` is the older name.
                  script: Label.optional(),
                  dead_letter_queue: z.union([Label, z.literal('')]).optional()
                })
              )
              .optional()
          })
        )
        .parse(body.result)
      enumeration(body.result_info, partial, queues.length)
      const queueByName = new Map<string, (typeof queues)[number] | null>()
      for (const queue of queues) {
        if (queue.queue_name) {
          queueByName.set(queue.queue_name, queueByName.has(queue.queue_name) ? null : queue)
        }
      }
      for (const producer of queueProducers) {
        const queue = queueByName.get(producer.queue_name)
        if (!queue) {
          partial('unprovenEnumeration')
          continue
        }
        add({
          kind: 'queue',
          direction: 'outgoing',
          bindingName: producer.name,
          endpoint: { kind: 'queue', id: queue.queue_id, name: producer.queue_name },
          ...(producer.deployedVersion && { deployedVersion: producer.deployedVersion })
        })
      }
      for (const queue of queues) {
        if (!queue.consumers || queue.consumers_total_count !== queue.consumers.length) {
          partial('unprovenEnumeration')
        }
        for (const consumer of queue.consumers ?? []) {
          const script = consumer.script_name ?? consumer.script
          if (consumer.type !== 'http_pull' && (consumer.type !== 'worker' || !script)) {
            partial('unprovenEnumeration')
          }
          if (consumer.type === 'worker' && script === input.script_name) {
            if (consumer.dead_letter_queue === undefined) {
              unknownDeadLetterConfiguration = true
            }
            if (consumer.dead_letter_queue) {
              const target = queueByName.get(consumer.dead_letter_queue)
              if (!target) {
                partial('unprovenEnumeration')
              } else {
                add({
                  kind: 'deadLetter',
                  source: {
                    id: queue.queue_id,
                    ...(queue.queue_name && { name: queue.queue_name })
                  },
                  endpoint: {
                    kind: 'queue',
                    id: target.queue_id,
                    ...(target.queue_name && { name: target.queue_name })
                  }
                })
              }
            }
            add({
              kind: 'queue',
              direction: 'incoming',
              endpoint: {
                kind: 'queue',
                id: queue.queue_id,
                ...(queue.queue_name && { name: queue.queue_name })
              }
            })
          }
        }
      }
    })
    if (unknownDeadLetterConfiguration && coverage.deadLetters.state === 'complete') {
      coverage.deadLetters = {
        state: 'partial',
        reads: coverage.deadLetters.reads,
        reasons: ['unprovenEnumeration']
      }
    }
    await category(['incomingServices', 'incomingTails'], async (partial) => {
      const start = attempts
      const inventory = await readIncomingWorkerInventory().catch((error: unknown) => {
        if (isStop(error) || endsRun(error)) {
          throw error
        }
        return undefined
      })
      let callerNames: Array<string>
      if (inventory) {
        for (const { name } of inventory.tailSources) {
          if (name === input.script_name) {
            continue
          }
          add({ kind: 'tail', direction: 'incoming', endpoint: { kind: 'worker', name } })
        }
        inventoryTailCoverage = { state: 'complete', reads: attempts - start }
        callerNames = inventory.serviceCallers
      } else {
        if (
          coverage.resourceBindings.state !== 'complete' ||
          coverage.outgoingTails.state !== 'complete'
        ) {
          partial('readFailure')
        }
        if (omittedRootVersions) {
          partial('versionLimit')
        }
        const body = await read('scripts', accountPath)
        const scripts = z.array(z.object({ id: Label })).parse(body.result)
        enumeration(body.result_info, partial, scripts.length)
        callerNames = scripts.map((script) => script.id)
        if (new Set(callerNames).size !== callerNames.length) {
          partial('readFailure')
        }
      }
      const names = [...new Set(callerNames)].sort().filter((name) => name !== input.script_name)
      if (names.length > 32) {
        partial('rowLimit')
      }
      // Reserve one deployment and one version read per caller; the fallback also needs settings.
      // Reads reserved by Workers already under way count against the shared budget.
      const base = attempts
      let reserved = 0
      await inParallel(names.slice(0, 32), 8, async (name) => {
        if (base + reserved >= 48) {
          throw new Stop('budget')
        }
        let mine = inventory ? 2 : 3
        let used = 0
        reserved += mine
        const spend = () => {
          used++
          if (used > mine) {
            mine++
            reserved++
          }
        }
        try {
          if (!inventory) {
            spend()
            const settings = Settings.parse(
              (await read('settings', { ...accountPath, script_name: name })).result
            )
            project({ ...settings, bindings: [] }, name, partial)
          }
          spend()
          const deployment = await activeDeployment(name)
          const active = deployment.versions.filter((version) => version.percentage > 0)
          if (active.length > ACTIVE_VERSION_LIMIT) {
            partial('versionLimit')
            omittedReverseVersions += active.length - ACTIVE_VERSION_LIMIT
          }
          for (const version of active.slice(0, ACTIVE_VERSION_LIMIT)) {
            spend()
            const detail = Version.parse(
              (
                await read('version', {
                  ...accountPath,
                  worker_id: name,
                  version_id: version.version_id
                })
              ).result
            )
            if (detail.id !== version.version_id) {
              throw new ReadFailure()
            }
            project(
              { bindings: detail.bindings, tail_consumers: [] },
              name,
              partial,
              active.length > 1
                ? { id: version.version_id, percentage: version.percentage }
                : undefined
            )
          }
          if (
            inventory &&
            !relationships.some(
              (edge) =>
                edge.kind === 'serviceBinding' &&
                edge.direction === 'incoming' &&
                edge.endpoint.name === name
            )
          ) {
            // The index names a caller but does not prove which deployed binding calls the target.
            partial('unprovenEnumeration')
          }
        } catch (error) {
          if (isStop(error) || endsRun(error)) {
            throw error
          }
          partial('readFailure')
        } finally {
          reserved -= mine - used
        }
      })
    })
  } catch (error) {
    if (endsRun(error)) {
      return error.result
    }
    if (signal.aborted || (isStop(error) && error.reason === 'cancelled')) {
      return failure(DIAGRAM_ERRORS.cancelled)
    }
    if (rootMissing) {
      const names = await workerNamesIn([input.account_id], context, signal, deadlineAt)
      if (signal.aborted) {
        return failure(DIAGRAM_ERRORS.cancelled)
      }
      return failure(
        DIAGRAM_ERRORS.notFoundInAccount(
          input.script_name,
          input.account_id,
          closestWorkerNames(input.script_name, names)
        )
      )
    }
    if (rootUnversioned) {
      return failure(DIAGRAM_ERRORS.noVersions(input.script_name, input.account_id))
    }
    if (accountDenied && !signInHasAccount(props, input.account_id)) {
      return failure(DIAGRAM_ERRORS.accountNotConnected(input.account_id))
    }
    if (!rootEstablished) {
      return failure(rootDenied ? DIAGRAM_ERRORS.rootDenied : DIAGRAM_ERRORS.rootFailed)
    }
    if (!isStop(error)) {
      return failure(DIAGRAM_ERRORS.failedSafely)
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- coverage holds exactly the schema's keys.
    for (const key of Object.keys(coverage) as Array<CoverageKey>) {
      if (coverage[key].state === 'notAttempted') {
        coverage[key] = {
          state: 'notAttempted',
          reads: 0,
          reason: error.reason === 'deadline' ? 'deadline' : 'budget'
        }
      }
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    controller.abort()
  }
  if (signal.aborted) {
    return failure(DIAGRAM_ERRORS.cancelled)
  }
  if (queueProducers.length) {
    const queues = coverage.queues
    if (queues.state === 'denied' || queues.state === 'failed') {
      coverage.queues = { state: 'partial', reads: queues.reads, reasons: ['readFailure'] }
    } else if (queues.state === 'notAttempted') {
      coverage.queues = {
        state: 'partial',
        reads: 0,
        reasons: [queues.reason === 'dependency' ? 'unprovenEnumeration' : queues.reason]
      }
    }
  }
  for (const key of ['deployedBindings', 'resourceBindings', 'queues', 'previews'] as const) {
    if (omittedRootVersions && coverage[key].state === 'partial') {
      coverage[key] = { ...coverage[key], omittedVersions: omittedRootVersions }
    }
  }
  if (inventoryTailCoverage) {
    coverage.incomingTails = inventoryTailCoverage
  }
  const omittedIncomingVersions =
    omittedReverseVersions + (inventoryTailCoverage ? 0 : omittedRootVersions)
  for (const key of ['incomingServices', 'incomingTails'] as const) {
    if (omittedIncomingVersions && coverage[key].state === 'partial') {
      coverage[key] = { ...coverage[key], omittedVersions: omittedIncomingVersions }
    }
  }
  const diagram = WorkerDiagramSchema.parse({
    version: 1,
    source: 'cloudflare-api',
    requestId: crypto.randomUUID(),
    fetchedAt: new Date().toISOString(),
    accountId: input.account_id,
    worker,
    relationships: relationships.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    coverage,
    reads: { operations: attempts }
  })
  return { structuredContent: diagram, content: [{ type: 'text', text: JSON.stringify(diagram) }] }
}
