import { otherBindingLabel } from './binding-types'
import type { WorkerDiagram } from './contract'

type Relationship = WorkerDiagram['relationships'][number]
type CoverageKey = keyof WorkerDiagram['coverage']
type Coverage = WorkerDiagram['coverage'][CoverageKey]
type ResourceType = Extract<Relationship, { kind: 'resourceBinding' }>['endpoint']['resourceType']
type Reason = Extract<Coverage, { state: 'partial' }>['reasons'][number]

/** The most items one line names before "and N more". */
const LINE_ITEMS = 24

const RESOURCE_LABELS = {
  d1: 'D1',
  kv: 'KV',
  r2: 'R2',
  durableObject: 'Durable Object',
  workflow: 'Workflow',
  vectorize: 'Vectorize',
  analyticsEngine: 'Analytics Engine',
  hyperdrive: 'Hyperdrive',
  assets: 'Assets',
  ai: 'Workers AI',
  browser: 'Browser Rendering',
  email: 'Email'
} satisfies Record<Exclude<ResourceType, 'other'>, string>

const COVERAGE_NAMES: Record<CoverageKey, string> = {
  workerSettings: 'settings',
  logs: 'Logs',
  traces: 'Traces',
  deployment: 'deployment',
  deployedBindings: 'deployed bindings',
  previews: 'preview URLs',
  d1Names: 'D1 names',
  kvNames: 'KV names',
  durableObjectNames: 'Durable Object names',
  deadLetters: 'dead-letter queues',
  workersDev: 'workers.dev',
  customDomains: 'custom domains',
  routes: 'routes',
  schedules: 'cron triggers',
  incomingServices: 'calling Workers',
  queues: 'queues',
  incomingTails: 'incoming tails',
  outgoingTails: 'outgoing tails',
  resourceBindings: 'bindings',
  emailTriggers: 'email triggers'
}

const REASONS = {
  budget: 'read limit reached',
  deadline: 'time limit reached',
  pageLimit: 'too many pages',
  rowLimit: 'too many rows',
  unsupportedPagination: 'more pages than read',
  unprovenEnumeration: 'list not proven complete',
  readFailure: 'a read failed',
  unknownBindingType: 'a binding type not recognised',
  versionLimit: 'more deployed versions than read'
} satisfies Record<Reason, string>

/** " (25% version 20000000)" for a relationship only some deployed versions carry. */
function version(edge: { deployedVersion?: { id: string; percentage: number } }): string {
  const v = edge.deployedVersion
  return v ? ` (${v.percentage}% version ${v.id.slice(0, 8)})` : ''
}

function list(items: ReadonlyArray<string>): string {
  const shown = items.slice(0, LINE_ITEMS).join('; ')
  return items.length > LINE_ITEMS ? `${shown}; and ${items.length - LINE_ITEMS} more` : shown
}

function entryPoint(edge: Relationship): string | undefined {
  switch (edge.kind) {
    case 'workersDev':
      return `workers.dev ${edge.endpoint.hostname} (${edge.enabled ? 'on' : 'off'})`
    case 'customDomain':
      return `custom domain ${edge.endpoint.hostname} (${edge.enabled ? 'on' : 'off'})`
    case 'route':
      return `route ${edge.endpoint.pattern}`
    case 'schedule':
      return `cron ${edge.endpoint.cron}`
    case 'queue':
      return edge.direction === 'incoming'
        ? `consumes queue ${edge.endpoint.name ?? edge.endpoint.id}`
        : undefined
    case 'serviceBinding':
      return edge.direction === 'incoming'
        ? `called by Worker ${edge.endpoint.name} (${edge.bindingName})${version(edge)}`
        : undefined
    default:
      return undefined
  }
}

function binding(edge: Relationship): string | undefined {
  switch (edge.kind) {
    case 'serviceBinding':
      return edge.direction === 'outgoing'
        ? `service ${edge.bindingName} → ${edge.endpoint.name}${edge.entrypoint ? ` (${edge.entrypoint})` : ''}${edge.environment ? ` [${edge.environment}]` : ''}${version(edge)}`
        : undefined
    case 'queue':
      return edge.direction === 'outgoing'
        ? `queue ${edge.bindingName ? `${edge.bindingName} → ` : ''}${edge.endpoint.name ?? edge.endpoint.id}${version(edge)}`
        : undefined
    case 'resourceBinding': {
      const ep = edge.endpoint
      const type =
        ep.resourceType === 'other'
          ? otherBindingLabel(ep.bindingType).label
          : RESOURCE_LABELS[ep.resourceType]
      const target = ep.name ?? ep.className ?? ep.id
      return `${type} ${edge.bindingName}${target ? ` → ${target}` : ''}${ep.scriptName ? ` (in ${ep.scriptName})` : ''}${version(edge)}`
    }
    default:
      return undefined
  }
}

function sideline(edge: Relationship): string | undefined {
  switch (edge.kind) {
    case 'tail':
      return edge.direction === 'outgoing'
        ? `sends tails to ${edge.endpoint.name}`
        : `receives tails from ${edge.endpoint.name}`
    case 'deadLetter':
      return `dead letters ${edge.source.name ?? edge.source.id} → ${edge.endpoint.name ?? edge.endpoint.id}`
    case 'preview':
      return `preview ${edge.endpoint.url}${version(edge)}`
    default:
      return undefined
  }
}

/** What a category that wasn't read in full is missing, or undefined when it was. */
function gap(coverage: Coverage): string | undefined {
  switch (coverage.state) {
    case 'partial':
      return `partly read: ${coverage.reasons.map((reason) => REASONS[reason]).join(', ')}`
    case 'denied':
      return `not readable with this sign-in${coverage.scope ? `; grant ${coverage.scope}` : ''}`
    case 'failed':
      return 'could not be read'
    case 'notAttempted':
      return coverage.reason === 'dependency'
        ? 'not read: it depends on a read that did not complete'
        : `not read: ${coverage.reason === 'budget' ? 'read limit reached' : 'time limit reached'}`
    default:
      return undefined
  }
}

/**
 * The result as short plain text for a client that draws no view: the Worker, its entry points,
 * bindings and what wasn't read in full. It names nothing the client can't see, so the model
 * describes the Worker in its own words rather than pointing at a picture.
 */
export function workerDiagramText(diagram: WorkerDiagram): string {
  const { worker } = diagram
  const deployment = worker.deployment
  const split = deployment
    ? deployment.versions.length > 1
      ? `gradual deployment ${deployment.versions.map((v) => `${v.id.slice(0, 8)} ${v.percentage}%`).join(', ')}`
      : `deployed version ${deployment.versions[0].id.slice(0, 8)}`
    : 'no active deployment read'
  const observability = (['logs', 'traces'] as const).flatMap((key) =>
    worker[key] && worker[key] !== 'unknown'
      ? [`${key === 'logs' ? 'Logs' : 'Traces'} ${worker[key] === 'enabled' ? 'on' : 'off'}`]
      : []
  )
  const sections: Array<[string, (edge: Relationship) => string | undefined]> = [
    ['Entry points', entryPoint],
    ['Bindings', binding],
    ['Also', sideline]
  ]
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- coverage holds exactly the schema's keys.
  const gaps = (Object.keys(diagram.coverage) as Array<CoverageKey>).flatMap((key) => {
    if (key === 'emailTriggers') {
      return []
    }
    const missing = gap(diagram.coverage[key])
    return missing ? [`${COVERAGE_NAMES[key]} ${missing}`] : []
  })
  return [
    `Worker ${worker.name} in account ${diagram.accountId}: ${[split, ...observability].join('; ')}.`,
    ...sections.map(([label, describe]) => {
      const items = diagram.relationships.flatMap((edge) => describe(edge) ?? [])
      return `${label}: ${items.length ? list(items) : 'none found'}.`
    }),
    gaps.length
      ? `Not read in full, so "none found" there is not proof of absence: ${list(gaps)}.`
      : 'Every category was read in full. Email input triggers are not read.',
    'This is deployed configuration, not observed traffic.'
  ].join('\n')
}
