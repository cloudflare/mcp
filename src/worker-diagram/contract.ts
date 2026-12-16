import { z } from 'zod'

export const DIAGRAM_RESOURCE_URI = 'ui://cloudflare/worker-diagram.html'

const Label = z.string().min(1).max(256).regex(/\S/)
const AccountId = z.string().regex(/^[a-fA-F0-9]{32}$/)
const Reads = z.number().int().min(0).max(48)
const Direction = z.enum(['incoming', 'outgoing'])

export const DiagramInputSchema = z.strictObject({
  account_id: AccountId.optional().describe(
    'Cloudflare account ID containing the selected Worker. Omit it when you do not already know it: the tool finds the account that has this Worker, so no account lookup is needed first. Never pass an account name.'
  ),
  // `.` and `..` would name no Worker: in a path they normalize away (/scripts/./settings).
  // No lookahead: clients that check patterns with Go's regexp (RE2) reject the whole server.
  script_name: Label.regex(/^(?:[^.]|\.[^.]|\.\.[\s\S])/).describe(
    'Exact name of the deployed Worker (the `name` in its wrangler config) whose architecture, connections, triggers and bindings you want to inspect. Select one Worker, not a search query.'
  )
})
export type DiagramInput = z.infer<typeof DiagramInputSchema>

const IncompleteReason = z.enum([
  'budget',
  'deadline',
  'pageLimit',
  'rowLimit',
  'unsupportedPagination',
  'unprovenEnumeration',
  'readFailure',
  'unknownBindingType',
  'versionLimit'
])

/** An OAuth scope a `denied` category may name: every catalog scope today matches. */
export const DENIED_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/

const Coverage = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('complete'), reads: Reads }),
  z.strictObject({
    state: z.literal('partial'),
    reads: Reads,
    reasons: z.array(IncompleteReason).min(1).max(8),
    omittedVersions: z.number().int().positive().max(3200).optional()
  }),
  z.strictObject({
    state: z.literal('denied'),
    reads: Reads,
    /** The OAuth scope that would let this connection read the category, when one stands out. */
    scope: z.string().regex(DENIED_SCOPE_PATTERN).optional()
  }),
  z.strictObject({ state: z.literal('unsupported'), reads: z.literal(0) }),
  z.strictObject({ state: z.literal('failed'), reads: Reads }),
  z.strictObject({
    state: z.literal('notAttempted'),
    reads: z.literal(0),
    reason: z.enum(['budget', 'deadline', 'dependency'])
  })
])

const VersionAttribution = z.strictObject({ id: z.uuid(), percentage: z.number().min(0).max(100) })
const WorkerEndpoint = z.strictObject({ kind: z.literal('worker'), name: Label })
const Relationship = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('workersDev'),
    endpoint: z.strictObject({ kind: z.literal('workersDev'), hostname: Label }),
    enabled: z.boolean()
  }),
  z.strictObject({
    kind: z.literal('customDomain'),
    endpoint: z.strictObject({ kind: z.literal('customDomain'), hostname: Label }),
    enabled: z.boolean()
  }),
  z.strictObject({
    kind: z.literal('route'),
    endpoint: z.strictObject({
      kind: z.literal('route'),
      pattern: z.string().min(1).max(512),
      zoneId: Label
    })
  }),
  z.strictObject({
    kind: z.literal('schedule'),
    endpoint: z.strictObject({ kind: z.literal('schedule'), cron: Label })
  }),
  z.strictObject({
    kind: z.literal('serviceBinding'),
    direction: Direction,
    endpoint: WorkerEndpoint,
    bindingName: Label,
    environment: Label.optional(),
    entrypoint: Label.optional(),
    deployedVersion: VersionAttribution.optional()
  }),
  z.strictObject({
    kind: z.literal('queue'),
    direction: Direction,
    endpoint: z.strictObject({ kind: z.literal('queue'), id: Label, name: Label.optional() }),
    bindingName: Label.optional(),
    deployedVersion: VersionAttribution.optional()
  }),
  z.strictObject({
    kind: z.literal('tail'),
    direction: Direction,
    endpoint: WorkerEndpoint,
    environment: Label.optional()
  }),
  z.strictObject({
    kind: z.literal('resourceBinding'),
    endpoint: z.strictObject({
      kind: z.literal('resource'),
      resourceType: z.enum([
        'd1',
        'kv',
        'r2',
        'durableObject',
        'workflow',
        'vectorize',
        'analyticsEngine',
        'hyperdrive',
        'assets',
        'ai',
        'browser',
        'email',
        'other'
      ]),
      bindingType: Label.optional().describe(
        "The binding's raw `type` from its settings, for `other` resources (such as worker_loader or ratelimit)."
      ),
      id: Label.optional(),
      name: Label.optional(),
      className: Label.optional(),
      scriptName: Label.optional(),
      environment: Label.optional()
    }),
    bindingName: Label,
    deployedVersion: VersionAttribution.optional()
  }),
  z.strictObject({
    kind: z.literal('preview'),
    endpoint: z.strictObject({ kind: z.literal('preview'), url: z.string().url().max(2048) }),
    enabled: z.enum(['enabled', 'disabled', 'unknown']),
    deployedVersion: VersionAttribution
  }),
  z.strictObject({
    kind: z.literal('deadLetter'),
    source: z.strictObject({ id: Label, name: Label.optional() }),
    endpoint: z.strictObject({ kind: z.literal('queue'), id: Label, name: Label.optional() })
  })
])

/** Safe one-hop configuration data, not observed traffic or an atomic account snapshot. */
export const WorkerDiagramSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal('cloudflare-api'),
  requestId: z.uuid(),
  fetchedAt: z.iso.datetime(),
  accountId: AccountId,
  worker: z.strictObject({
    name: Label,
    logs: z.enum(['enabled', 'disabled', 'unknown']).optional(),
    traces: z.enum(['enabled', 'disabled', 'unknown']).optional(),
    previews: z.enum(['enabled', 'disabled', 'unknown']).optional(),
    deployment: z
      .strictObject({
        id: z.uuid(),
        createdOn: z.iso.datetime(),
        versions: z.array(VersionAttribution).min(1).max(100),
        omittedVersions: z.number().int().min(0).max(100)
      })
      .optional()
  }),
  relationships: z.array(Relationship).max(200),
  coverage: z.strictObject({
    workerSettings: Coverage,
    logs: Coverage,
    traces: Coverage,
    deployment: Coverage,
    deployedBindings: Coverage,
    previews: Coverage,
    d1Names: Coverage,
    kvNames: Coverage,
    durableObjectNames: Coverage,
    deadLetters: Coverage,
    workersDev: Coverage,
    customDomains: Coverage,
    routes: Coverage,
    schedules: Coverage,
    incomingServices: Coverage,
    queues: Coverage,
    incomingTails: Coverage,
    outgoingTails: Coverage,
    resourceBindings: Coverage,
    emailTriggers: Coverage
  }),
  /**
   * The budgeted reads the collection made (at most 48). Each may be retried up to 3 times on a
   * short 429, and the account lookup's reads are outside the budget.
   */
  reads: z.strictObject({ operations: Reads })
})
export type WorkerDiagram = z.infer<typeof WorkerDiagramSchema>

export const DIAGRAM_TOOL_NAME = 'workers_diagram'
export const DIAGRAM_TOOL_TITLE = 'Worker architecture diagram'
/** What the model does once the card is on screen, so it doesn't draw the diagram a second time. */
export const DIAGRAM_WHEN_SHOWN =
  "Don't draw it again: no Mermaid, ASCII art, image, or table or list of its bindings, triggers or coverage. Reply in one to three sentences that answer the user's question with the few facts that matter most, such as the Workers and storage it connects to, and leave the rest to the card. The JSON is for answering follow-up questions."
export const DIAGRAM_TOOL_DESCRIPTION =
  "Use this when the user names a Worker and asks about its architecture, an overview of it, how it is wired or set up, what it is connected to, what calls or triggers it, which URLs reach it, or whether a binding, domain or route is in place. A hyphenated name such as my-app-api is usually a Worker name. Call it even when the Worker's source code or wrangler config is open locally: those show what the code intends, this shows what is deployed on Cloudflare, including the other Workers that call it, which the source cannot show. Read local code afterwards only if the user asks how the code itself works. When the user asks for a Worker's bindings, routes or triggers from the Cloudflare API, call this: it reads that API. In MCP Apps-capable chat it shows an interactive architecture diagram. The diagram is the primary answer: do not redraw it or repeat its bindings, entry points, statuses or coverage in a table, list or prose summary. Returns a one-hop diagram of named incoming/outgoing service bindings, resource bindings, queues, dead-letter relationships, domains/routes, workers.dev, cron schedules, tails, deployed-version preview URLs, and per-category discovery coverage. Do not use it for request counts, CPU/latency metrics, log or trace contents, listing all Workers, or mutations such as deploy, delete, or changing bindings/schedules. If the user names a D1 database, R2 bucket or KV namespace, this isn't the tool, even when a Worker has the same name. Call it directly with the Worker name; account_id is optional. Read-only bounded scan; coverage can be incomplete, including reverse discovery. Email input triggers are unsupported; email sending bindings are distinct. Configuration is not observed traffic or exclusive reachability."

/**
 * The description for a client that draws no view (H8-01): the same routing sentences, but the
 * result comes back as text for the model to answer from, so nothing promises a picture or asks
 * the model not to redraw one.
 */
export const DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW = DIAGRAM_TOOL_DESCRIPTION.replace(
  'In MCP Apps-capable chat it shows an interactive architecture diagram. The diagram is the primary answer: do not redraw it or repeat its bindings, entry points, statuses or coverage in a table, list or prose summary. Returns a one-hop diagram of',
  'It returns a short plain-text summary to answer from in prose, with the full result as JSON: one hop of'
)

/** "Did you mean "a"?", "Did you mean "a" or "b"?", "Did you mean "a", "b" or "c"?" */
function didYouMean(names: ReadonlyArray<string>): string {
  const quoted = names.map((name) => `"${name}"`)
  const list =
    quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`
  return `Did you mean ${list}?`
}

/**
 * The collector's error results. The card reads which one it got to choose its advice, so each is
 * written once here and matched by `diagramErrorKind`.
 */
export const DIAGRAM_ERRORS = {
  cancelled: 'Worker diagram collection cancelled.',
  noAccounts:
    'This sign-in can’t read any Cloudflare account. Sign in with the account that has this Worker.',
  tooManyAccounts:
    'This sign-in reaches too many accounts to search. Pass account_id for the account that has this Worker.',
  accountMismatch: 'Worker diagram account does not match this account credential.',
  rootDenied:
    'This sign-in can’t read this Worker’s settings. It needs Workers Scripts Read on the account.',
  rootFailed: 'Cloudflare didn’t return this Worker’s settings.',
  failedSafely:
    'Couldn’t map this Worker: something went wrong reading it. Nothing in your account changed.',
  notFoundIn: (accounts: number, closest: ReadonlyArray<string> = []) =>
    `No Worker with that name was found in ${accounts === 1 ? 'the account' : `the ${accounts} accounts`} this sign-in can read. ${
      closest.length ? `${didYouMean(closest)} Otherwise check` : 'Check'
    } the Worker name. If the Worker is in another account, this sign-in needs access to that account.`,
  accountNotConnected: (accountId: string) =>
    `Account ${accountId} isn’t one this sign-in can read. Sign in with access to that account, or leave account_id out to search the accounts this sign-in can read.`,
  noVersions: (scriptName: string, accountId: string) =>
    `Worker "${scriptName}" exists in account ${accountId} but has no versions yet, so it has no code, settings or bindings to map. Upload and deploy a version, then try again.`,
  notFoundInAccount: (scriptName: string, accountId: string, closest: ReadonlyArray<string> = []) =>
    `No Worker named "${scriptName}" in account ${accountId}. ${
      closest.length
        ? didYouMean(closest)
        : 'A binding to it may name a deleted Worker, or one in another account.'
    }`,
  ambiguous: (accounts: string) =>
    `More than one account has a Worker with that name: ${accounts}. Pass account_id for the one you mean.`
} as const

/**
 * What kind of error a `workers_diagram` error result is:
 * - `notFound`: no Worker by that name, and `needsAccount`: the account is missing or wrong.
 *   Asking again gives the same answer.
 * - `noVersions`: the Worker exists but nothing was uploaded to it. Asking again after a deploy
 *   gives the diagram.
 * - `refused`: the sign-in lacks a permission. Asking again gives the same answer.
 * - `failed`: Cloudflare didn't answer, which can pass.
 * - `cancelled`: the request was stopped.
 * - `other`: any other text, such as a scope step-up's.
 */
export type DiagramErrorKind =
  | 'notFound'
  | 'noVersions'
  | 'needsAccount'
  | 'refused'
  | 'failed'
  | 'cancelled'
  | 'other'

export function diagramErrorKind(text: string): DiagramErrorKind {
  if (text === DIAGRAM_ERRORS.cancelled) {
    return 'cancelled'
  }
  if (text.startsWith('No Worker with that name') || text.startsWith('No Worker named "')) {
    return 'notFound'
  }
  if (/^Worker ".+" exists in account \S+ but has no versions yet/.test(text)) {
    return 'noVersions'
  }
  if (
    text === DIAGRAM_ERRORS.tooManyAccounts ||
    text === DIAGRAM_ERRORS.accountMismatch ||
    /^Account \S+ isn’t one this sign-in can read\./.test(text) ||
    text.startsWith('More than one account has a Worker with that name')
  ) {
    return 'needsAccount'
  }
  if (text === DIAGRAM_ERRORS.rootDenied || text === DIAGRAM_ERRORS.noAccounts) {
    return 'refused'
  }
  if (text === DIAGRAM_ERRORS.rootFailed || text === DIAGRAM_ERRORS.failedSafely) {
    return 'failed'
  }
  return 'other'
}
