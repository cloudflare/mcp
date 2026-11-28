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
  script_name: Label.describe(
    'Exact Worker script name whose configured connections, triggers, and bindings you want to inspect. Select one Worker, not a search query.'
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

const Coverage = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('complete'), reads: Reads }),
  z.strictObject({
    state: z.literal('partial'),
    reads: Reads,
    reasons: z.array(IncompleteReason).min(1).max(8),
    omittedVersions: z.number().int().positive().max(3200).optional()
  }),
  z.strictObject({ state: z.literal('denied'), reads: Reads }),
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
        'email'
      ]),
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
  reads: z.strictObject({ operations: Reads, attempts: Reads })
})
export type WorkerDiagram = z.infer<typeof WorkerDiagramSchema>

export const DIAGRAM_TOOL_NAME = 'workers_diagram'
export const DIAGRAM_TOOL_TITLE = 'Worker architecture diagram'
/** What the model does once the card is on screen, so it doesn't draw the diagram a second time. */
export const DIAGRAM_WHEN_SHOWN =
  "Don't draw it again: no Mermaid, ASCII art, image, or table or list of its bindings, triggers or coverage. Reply in one to three sentences that answer the user's question with the few facts that matter most, such as the Workers and storage it connects to, and leave the rest to the card. The JSON is for answering follow-up questions."
export const DIAGRAM_TOOL_DESCRIPTION =
  'Inspect what one Worker is connected to, what triggers it, and which bindings it uses. In MCP Apps-capable chat, show the linked interactive architecture view, not a model redraw. The diagram is the primary answer: do not repeat its bindings, entry points, statuses or coverage in another table, list or prose summary. Returns a one-hop architecture diagram with named incoming/outgoing service bindings, resource bindings, queues, dead-letter relationships, domains/routes, workers.dev, cron schedules, tails, deployed-version preview URLs, and per-category discovery coverage. Use for configured relationships, not request counts, CPU/latency metrics, log or trace contents, source code, listing all Workers, or mutations such as deploy, delete, or changing bindings/schedules. Call it directly with the Worker name; account_id is optional. Read-only bounded scan; coverage can be incomplete, including reverse discovery. Email input triggers are unsupported; email sending bindings are distinct. Configuration is not observed traffic or exclusive reachability.'
