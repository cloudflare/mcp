import { PresentationSchema, PRESENTATION_VERSION } from './presentation-contract'
import type { Presentation } from './presentation-contract'
import type { WorkerDiagram } from '../contract'
import { otherBindingLabel } from '../binding-types'

type Relationship = WorkerDiagram['relationships'][number]

type CoverageKey = keyof WorkerDiagram['coverage']
const coverageLabels: Record<CoverageKey, string> = {
  workerSettings: 'Script-level Worker settings',
  logs: 'Workers Logs state',
  traces: 'Workers Traces state',
  deployment: 'Active deployment metadata',
  deployedBindings: 'Deployed version bindings and outgoing services',
  previews: 'Deployed version preview URLs',
  d1Names: 'D1 friendly names',
  kvNames: 'KV friendly names',
  durableObjectNames: 'Durable Object friendly names',
  deadLetters: 'Dead-letter queues',
  workersDev: 'workers.dev',
  customDomains: 'Custom domains',
  routes: 'Routes',
  schedules: 'Schedules',
  incomingServices: 'Incoming service bindings',
  queues: 'Queues',
  incomingTails: 'Incoming tails',
  outgoingTails: 'Outgoing tails',
  resourceBindings: 'Resource bindings',
  emailTriggers: 'Email triggers'
}

function isCoverageKey(key: string): key is CoverageKey {
  return key in coverageLabels
}

function coverageText(coverage: WorkerDiagram['coverage'][CoverageKey]): string {
  switch (coverage.state) {
    case 'complete':
      return `Complete · ${coverage.reads} reads`
    case 'partial':
      return `Partial · ${coverage.reads} reads · ${coverage.reasons.join(', ')}${coverage.omittedVersions ? ` · ${coverage.omittedVersions} active versions omitted` : ''}`
    case 'denied':
      return `Unknown · access denied · ${coverage.reads} reads`
    case 'unsupported':
      return 'Unknown · unsupported · 0 reads'
    case 'failed':
      return `Unknown · read failed · ${coverage.reads} reads`
    case 'notAttempted':
      return `Unknown · not attempted · ${coverage.reason} · 0 reads`
  }
}

function relationshipText(r: Relationship): string {
  const version =
    'deployedVersion' in r && r.deployedVersion
      ? ` · deployed version ${r.deployedVersion.id} · ${r.deployedVersion.percentage}%`
      : ''
  switch (r.kind) {
    case 'workersDev':
      return `workers.dev: ${r.endpoint.hostname} · ${r.enabled ? 'enabled' : 'disabled'}`
    case 'customDomain':
      return `Custom domain: ${r.endpoint.hostname} · ${r.enabled ? 'enabled' : 'disabled'}`
    case 'route':
      return `Route: ${r.endpoint.pattern} · zone ${r.endpoint.zoneId}`
    case 'schedule':
      return `Schedule: ${r.endpoint.cron}`
    case 'serviceBinding':
      return `Service binding: ${r.endpoint.name} · binding ${r.bindingName}${r.environment ? ` · environment ${r.environment}` : ''}${r.entrypoint ? ` · entrypoint ${r.entrypoint}` : ''}${version}`
    case 'queue':
      return `Queue: ${r.endpoint.name ?? r.endpoint.id}${r.endpoint.name ? ` · id ${r.endpoint.id}` : ''}${r.bindingName ? ` · binding ${r.bindingName}` : ''}${version}`
    case 'tail':
      return `Tail: ${r.endpoint.name}${r.environment ? ` · environment ${r.environment}` : ''}`
    case 'resourceBinding':
      return `Resource binding: ${r.endpoint.resourceType}${r.endpoint.bindingType ? ` (${r.endpoint.bindingType})` : ''} · binding ${r.bindingName}${r.endpoint.name ? ` · ${r.endpoint.name}` : ''}${r.endpoint.id ? ` · id ${r.endpoint.id}` : ''}${r.endpoint.className ? ` · class ${r.endpoint.className}` : ''}${r.endpoint.scriptName ? ` · script ${r.endpoint.scriptName}` : ''}${r.endpoint.environment ? ` · environment ${r.endpoint.environment}` : ''}${version}`
    case 'preview':
      return `Version preview URL: ${r.endpoint.url} · ${r.enabled}${version}`
    case 'deadLetter':
      return `Dead-letter queue: ${r.source.name ?? r.source.id} · source id ${r.source.id} → ${r.endpoint.name ?? r.endpoint.id} · target id ${r.endpoint.id}`
  }
}

function deploymentText(worker: WorkerDiagram['worker']): string {
  const deployment = worker.deployment
  return deployment
    ? `Deployed · ${deployment.id} · ${deployment.createdOn} · ${deployment.versions.map((version) => `${version.id} ${version.percentage}%`).join(', ')} · ${deployment.omittedVersions} active versions omitted from detail collection`
    : 'Deployment unknown'
}

/** A full relationship occurrence, including projector-owned directed endpoints. */
export type DiagramRelationshipRow = Readonly<{
  ref: string
  source: Relationship
  from: string
  to: string
  action: string
  label: string
  section: string
  note: string
  binding: boolean
  bindingName?: string
  qualifierText: string
  group: string
  summary: string
  textLine: string
  versionOwner: 'caller' | 'selected-worker' | 'unspecified' | 'not-supplied'
  fields: ReadonlyArray<{ label: string; value: string }>
}>

/** Node references are local to one projection, never Cloudflare resource identifiers. */
export type DiagramResource = Readonly<{ ref: string; label: string; identity: string }>

/** Ordered groups are layout containers and never semantic endpoints. */
export type DiagramPresentationGroup = Readonly<{
  label: string
  placement: 'above-worker' | 'binding' | 'separate-output'
  rows: ReadonlyArray<DiagramRelationshipRow>
}>

/** Disposable presentation over validated v1 data; the graph remains authoritative. */
export type WorkerDiagramPresentation = Readonly<{
  identity: Pick<WorkerDiagram, 'version' | 'source' | 'requestId' | 'fetchedAt' | 'accountId'>
  worker: WorkerDiagram['worker']
  workerRef: string
  deployment: string
  relationships: ReadonlyArray<DiagramRelationshipRow>
  resources: ReadonlyArray<DiagramResource>
  groups: ReadonlyArray<DiagramPresentationGroup>
  coverage: ReadonlyArray<{
    key: CoverageKey
    label: string
    text: string
    detail: string
    source: WorkerDiagram['coverage'][CoverageKey]
  }>
  counts: { relationships: number; bindings: number }
  reads: WorkerDiagram['reads']
}>

const resourceLabels = {
  d1: 'D1 database',
  kv: 'KV namespace',
  r2: 'R2 bucket',
  durableObject: 'Durable Object',
  workflow: 'Workflow',
  vectorize: 'Vectorize',
  analyticsEngine: 'Analytics Engine',
  hyperdrive: 'Hyperdrive',
  assets: 'Assets',
  ai: 'Workers AI',
  browser: 'Browser',
  email: 'Email Service',
  other: 'Other bindings'
} satisfies Record<
  Extract<Relationship, { kind: 'resourceBinding' }>['endpoint']['resourceType'],
  string
>

function relationshipLayout(edge: Relationship) {
  switch (edge.kind) {
    case 'workersDev':
      return {
        group: 'Domains',
        section: 'workers.dev',
        label: edge.endpoint.hostname,
        action: 'configured endpoint',
        note: edge.enabled ? '' : 'Disabled',
        binding: false
      }
    case 'customDomain':
      return {
        group: 'Domains',
        section: 'Custom domains',
        label: edge.endpoint.hostname,
        action: 'configured endpoint',
        note: edge.enabled ? '' : 'Disabled',
        binding: false
      }
    case 'route':
      return {
        group: 'Domains',
        section: 'Routes',
        label: edge.endpoint.pattern,
        action: 'configured route',
        note: '',
        binding: false
      }
    case 'preview':
      return {
        group: 'Domains',
        section: 'Preview URLs',
        label: edge.endpoint.url,
        action: 'version preview',
        note: edge.enabled,
        binding: false
      }
    case 'schedule':
      return {
        group: 'Triggers',
        section: 'Cron triggers',
        label: edge.endpoint.cron,
        action: 'scheduled trigger',
        note: '',
        binding: false
      }
    case 'serviceBinding':
      return {
        group: edge.direction === 'incoming' ? 'Triggers' : 'Service',
        section: 'Workers',
        label: edge.endpoint.name,
        action: 'service binding',
        note: '',
        binding: edge.direction === 'outgoing'
      }
    case 'queue':
      return {
        group: edge.direction === 'incoming' ? 'Queues' : 'Queue',
        section: '',
        label: edge.endpoint.name ?? edge.endpoint.id,
        action: edge.direction === 'incoming' ? 'queue consumer' : 'queue producer',
        note: '',
        binding: edge.direction === 'outgoing'
      }
    case 'tail':
      return {
        group: edge.direction === 'incoming' ? 'Triggers' : 'Outgoing tails',
        section: edge.direction === 'incoming' ? 'Tails' : '',
        label: edge.endpoint.name,
        action: 'log delivery',
        note: '',
        binding: false
      }
    case 'deadLetter':
      return {
        group: 'Dead-letter queues',
        section: '',
        label: `${edge.source.name ?? edge.source.id} → ${edge.endpoint.name ?? edge.endpoint.id}`,
        action: 'dead letter',
        note: '',
        binding: false
      }
    case 'resourceBinding':
      return {
        group: resourceLabels[edge.endpoint.resourceType],
        section: '',
        label:
          edge.endpoint.resourceType === 'other'
            ? (edge.endpoint.id ?? otherBindingLabel(edge.endpoint.bindingType).label)
            : (edge.endpoint.name ??
              edge.endpoint.className ??
              edge.endpoint.id ??
              `${resourceLabels[edge.endpoint.resourceType]} capability`),
        action: 'resource binding',
        note: '',
        binding: true
      }
  }
}

function relationshipFields(
  edge: Relationship,
  versionOwner: DiagramRelationshipRow['versionOwner']
) {
  const fields: Array<{ label: string; value: string }> = []
  const edgeEntries: Array<[string, unknown]> = Object.entries(edge)
  for (const [key, value] of edgeEntries.sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  )) {
    if (value === undefined) {
      continue
    }
    if (typeof value === 'object' && value !== null) {
      for (const [field, item] of Object.entries(value).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      )) {
        fields.push({ label: `${key}.${field}`, value: String(item) })
      }
    } else {
      // Contract fields are JSON primitives here; JSON.stringify matches String() for numbers, booleans and null.
      fields.push({ label: key, value: typeof value === 'string' ? value : JSON.stringify(value) })
    }
  }
  if ('environment' in edge && edge.environment) {
    fields.push({
      label: edge.kind === 'tail' ? 'Consumer environment' : 'Target environment',
      value: edge.environment
    })
  }
  if ('entrypoint' in edge && edge.entrypoint) {
    fields.push({ label: 'Target entrypoint', value: edge.entrypoint })
  }
  if ('deployedVersion' in edge && edge.deployedVersion) {
    fields.push({
      label: 'Version owner',
      value:
        versionOwner === 'caller'
          ? 'Caller deployed configuration'
          : versionOwner === 'selected-worker'
            ? 'Selected Worker deployed configuration'
            : 'Unspecified by v1; retained without inferred ownership'
    })
  }
  return fields
}

/** Preserve input occurrence order and duplicates; no permutation-invariance promise. */
export function presentWorkerDiagram(graph: WorkerDiagram): WorkerDiagramPresentation {
  const resources: Array<DiagramResource> = []
  const refs = new Map<string, string>()
  const resource = (identity: ReadonlyArray<unknown>, label: string) => {
    const key = JSON.stringify([graph.accountId, ...identity])
    const prior = refs.get(key)
    if (prior) {
      return prior
    }
    const ref = `n${resources.length}`
    refs.set(key, ref)
    resources.push({ ref, identity: key, label })
    return ref
  }
  const workerRef = resource(['worker', graph.worker.name, null, null], graph.worker.name)
  const relationships = graph.relationships.map((edge, index): DiagramRelationshipRow => {
    const ref = `r${String(index + 1).padStart(2, '0')}`
    const layout = relationshipLayout(edge)
    let endpoint: string
    switch (edge.kind) {
      case 'queue':
      case 'deadLetter':
        endpoint = resource(
          ['queue', edge.endpoint.id],
          `Queue ${edge.endpoint.name ?? edge.endpoint.id}`
        )
        break
      case 'serviceBinding':
      case 'tail':
        endpoint = resource(
          [
            'worker',
            edge.endpoint.name,
            ...(edge.direction === 'outgoing'
              ? [edge.environment ?? null, 'entrypoint' in edge ? (edge.entrypoint ?? null) : null]
              : [null, null])
          ],
          edge.endpoint.name
        )
        break
      case 'resourceBinding': {
        const target = edge.endpoint
        endpoint = resource(
          target.id ? ['resource', target.resourceType, target.id] : ['relationship', ref],
          target.resourceType === 'other'
            ? `${otherBindingLabel(target.bindingType).label} ${layout.label}`
            : `${resourceLabels[target.resourceType]} ${layout.label}`
        )
        break
      }
      default:
        endpoint = resource(
          ['configured-input', edge.endpoint],
          `${layout.section} ${layout.label}`
        )
    }
    const incoming =
      !layout.binding &&
      edge.kind !== 'deadLetter' &&
      !(edge.kind === 'tail' && edge.direction === 'outgoing')
    const from =
      edge.kind === 'deadLetter'
        ? resource(['queue', edge.source.id], `Queue ${edge.source.name ?? edge.source.id}`)
        : incoming
          ? endpoint
          : workerRef
    const to = incoming ? workerRef : endpoint
    const versionOwner =
      !('deployedVersion' in edge) || !edge.deployedVersion
        ? 'not-supplied'
        : edge.kind === 'serviceBinding' && edge.direction === 'incoming'
          ? 'caller'
          : edge.kind === 'queue' && edge.direction === 'incoming'
            ? 'unspecified'
            : 'selected-worker'
    const qualifierText = [
      'id' in edge.endpoint && edge.endpoint.id ? `id ${edge.endpoint.id}` : '',
      'environment' in edge && edge.environment ? `target environment ${edge.environment}` : '',
      'entrypoint' in edge && edge.entrypoint ? `target entrypoint ${edge.entrypoint}` : '',
      'deployedVersion' in edge && edge.deployedVersion
        ? `${edge.deployedVersion.percentage}% configured allocation`
        : ''
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      ref,
      source: edge,
      from,
      to,
      ...layout,
      bindingName: 'bindingName' in edge ? edge.bindingName : undefined,
      qualifierText,
      summary: relationshipText(edge),
      textLine: `- ${edge.kind}${'direction' in edge ? ` ${edge.direction}` : ''}: ${relationshipText(edge)}`,
      versionOwner,
      fields: relationshipFields(edge, versionOwner)
    }
  })
  const definitions: Array<{ label: string; placement: DiagramPresentationGroup['placement'] }> = [
    ...['Domains', 'Queues', 'Triggers'].map((label) => ({
      label,
      placement: 'above-worker' as const
    })),
    ...['Service', 'Queue', ...Object.values(resourceLabels)].map((label) => ({
      label,
      placement: 'binding' as const
    })),
    ...['Outgoing tails', 'Dead-letter queues'].map((label) => ({
      label,
      placement: 'separate-output' as const
    }))
  ]
  const groups = definitions.map((group) => ({
    ...group,
    rows: relationships.filter((row) => row.group === group.label)
  }))
  return {
    identity: {
      version: graph.version,
      source: graph.source,
      requestId: graph.requestId,
      fetchedAt: graph.fetchedAt,
      accountId: graph.accountId
    },
    worker: graph.worker,
    workerRef,
    deployment: deploymentText(graph.worker),
    relationships,
    resources,
    groups,
    coverage: Object.keys(coverageLabels)
      .flatMap((key) => (isCoverageKey(key) ? [[key, coverageLabels[key]] as const] : []))
      .map(([key, label]) => ({
        key,
        label,
        source: graph.coverage[key],
        text: coverageText(graph.coverage[key]),
        detail: `${key}=${graph.coverage[key].state}${graph.coverage[key].state === 'partial' ? `(${graph.coverage[key].reasons.join(', ')}${graph.coverage[key].omittedVersions ? `; ${graph.coverage[key].omittedVersions} active versions omitted` : ''})` : ''}: ${coverageText(graph.coverage[key])}`
      })),
    counts: {
      relationships: relationships.length,
      bindings: relationships.filter((row) => row.binding).length
    },
    reads: graph.reads
  }
}

/** The server owns this projection; host adapters consume only the serialized primitives. */
export function workerPresentation(graph: WorkerDiagram): Presentation {
  const data = presentWorkerDiagram(graph)
  return PresentationSchema.parse({
    version: PRESENTATION_VERSION,
    title: `Worker ${data.worker.name}`,
    connectionsLabel: 'Bindings',
    subject: {
      ref: data.workerRef,
      label: data.worker.name,
      fields: (['logs', 'traces'] as const).map((key) => ({
        label: key === 'logs' ? 'Workers Logs' : 'Workers Traces',
        value:
          data.worker[key] === 'enabled'
            ? 'Enabled'
            : data.worker[key] === 'disabled'
              ? 'Disabled'
              : 'Unknown',
        status: data.worker[key] === 'enabled' ? 'success' : 'neutral'
      }))
    },
    groups: data.groups.map((group) => ({
      label: group.label,
      placement:
        group.placement === 'above-worker'
          ? 'before-subject'
          : group.placement === 'binding'
            ? 'connections'
            : 'after-subject',
      rows: group.rows.map(
        ({
          ref,
          from,
          to,
          action,
          label,
          section,
          note,
          bindingName,
          qualifierText,
          summary,
          fields
        }) => ({
          ref,
          from,
          to,
          action,
          label,
          section,
          note,
          bindingName,
          qualifierText,
          summary,
          fields
        })
      )
    })),
    resources: data.resources,
    coverage: data.coverage.map(({ key, label, text, detail, source }) => ({
      key,
      label,
      text,
      detail,
      state: source.state
    })),
    details: [
      { label: 'Deployment', value: data.deployment, display: 'lead' },
      {
        label: 'Configuration',
        display: 'note',
        value:
          'Configuration, not observed traffic, exclusive reachability, or an atomic snapshot. Unknown and partial do not mean none. Expansion makes no additional reads.'
      },
      {
        label: 'Capabilities',
        display: 'note',
        value: `Version previews ${data.worker.previews ?? 'unknown'}. Email input triggers are unsupported. Observability is script-level configuration.`
      },
      {
        label: 'Attribution',
        display: 'note',
        value:
          'Single positive-weight selected deployment version attributes unversioned outgoing bindings through this header only. It does not identify incoming callers or script-level tails.'
      },
      {
        label: 'Collection',
        display: 'summary',
        value: `${data.counts.relationships} configured relationships returned · ${data.reads.attempts} reads · ${data.reads.operations} operations. Coverage reads overlap; do not sum them.`
      },
      ...Object.entries(data.identity).map(([label, value]) => ({
        label,
        value: String(value),
        display: 'metadata'
      }))
    ]
  })
}
