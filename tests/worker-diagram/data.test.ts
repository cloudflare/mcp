import { env } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { collectWorkerDiagram } from '../../src/worker-diagram/collect'
import { WorkerDiagramSchema } from '../../src/worker-diagram/contract'
import { buildCompactModel } from '../../src/worker-diagram/app/model'
import { ScopeChallenge } from '../../src/scope-challenge'
import { server } from '../setup/msw'
import { API_BASE, cfSuccess } from '../helpers/cloudflare-api'

const ACCOUNT = '00000000000000000000000000000001'
const WORKER = 'arbitrary-selected-worker'
const DEPLOYMENT = '10000000-0000-4000-8000-000000000001'
const FIRST = '20000000-0000-4000-8000-000000000001'
const SECOND = '20000000-0000-4000-8000-000000000002'
const THIRD = '20000000-0000-4000-8000-000000000003'
const DATE = '2026-11-10T00:00:00.000Z'
const account = `/accounts/${ACCOUNT}`
const script = `${account}/workers/scripts/${WORKER}`
const versionPath = (id: string, name = WORKER) =>
  `${account}/workers/workers/${name}/versions/${id}`
const info = (count: number) => ({ page: 1, total_pages: 1, total_count: count })
const envelope = (result: unknown) => ({
  ...cfSuccess(result),
  result_info: info(Array.isArray(result) ? result.length : 1)
})
const deployment = (versions = [{ version_id: FIRST, percentage: 100 }]) => ({
  deployments: [
    { id: DEPLOYMENT, created_on: DATE, source: 'api', strategy: 'percentage', versions }
  ]
})
const version = (id: string, bindings: unknown[] = [], urls: string[] = []) => ({
  id,
  created_on: DATE,
  number: 1,
  bindings,
  urls
})
let reads: string[]
let deploymentRequests: string[]
let fixtures: Map<string, unknown>

/** The view model the App renders from this result, as searchable text. */
/** The model the card renders from this result (model.ts). */
function modelOf(result: { structuredContent?: unknown }) {
  return buildCompactModel(WorkerDiagramSchema.parse(result.structuredContent))
}

/** The model the card renders from this result, as searchable text. */
function presented(result: { structuredContent?: unknown }): string {
  return JSON.stringify(modelOf(result))
}

beforeEach(() => {
  reads = []
  deploymentRequests = []
  fixtures = new Map<string, unknown>([
    [
      `${script}/settings`,
      {
        bindings: [{ type: 'service', name: 'LATEST_UPLOAD_ONLY', service: 'not-deployed' }],
        tail_consumers: [],
        observability: {
          enabled: true,
          logs: { enabled: true, invocation_logs: true },
          traces: { enabled: false }
        }
      }
    ],
    [`${script}/deployments`, deployment()],
    [versionPath(FIRST), version(FIRST)],
    [`${account}/workers/subdomain`, { subdomain: 'example' }],
    [`${script}/subdomain`, { enabled: false, previews_enabled: true }],
    [`${script}/schedules`, { schedules: [] }]
  ])
  server.use(
    http.get(`${API_BASE}/*`, ({ request }) => {
      const path = new URL(request.url).pathname.replace('/client/v4', '')
      reads.push(path)
      if (path.endsWith('/deployments')) deploymentRequests.push(request.url)
      const value = fixtures.get(path)
      if (value instanceof Response) return value
      return HttpResponse.json(envelope(value ?? []))
    })
  )
})
afterEach(() => server.resetHandlers())

async function collect() {
  const result = await collectWorkerDiagram(
    { account_id: ACCOUNT, script_name: WORKER },
    {
      props: {
        type: 'account_token',
        account: { id: ACCOUNT, name: 'Synthetic' },
        accessToken: 'synthetic-data-token'
      },
      connection: { kind: 'direct' },
      scopeChallenge: new ScopeChallenge(undefined),
      signal: new AbortController().signal
    }
  )
  return { result, diagram: WorkerDiagramSchema.parse(result.structuredContent) }
}

describe('deployed Worker diagram data through the real Forge planner', () => {
  it('reads weighted deployed IDs and keeps differing bindings instead of the latest uploaded settings', async () => {
    fixtures.set(
      `${script}/deployments`,
      deployment([
        { version_id: FIRST, percentage: 75 },
        { version_id: SECOND, percentage: 25 }
      ])
    )
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [
        {
          type: 'service',
          name: 'API',
          service: 'stable',
          environment: 'production',
          entrypoint: 'Handler'
        }
      ])
    )
    fixtures.set(
      versionPath(SECOND),
      version(SECOND, [
        {
          type: 'service',
          name: 'API',
          service: 'canary',
          environment: 'staging',
          entrypoint: 'NextHandler'
        }
      ])
    )
    const { result, diagram } = await collect()
    expect(diagram.worker.deployment).toEqual({
      id: DEPLOYMENT,
      createdOn: DATE,
      versions: [
        { id: FIRST, percentage: 75 },
        { id: SECOND, percentage: 25 }
      ],
      omittedVersions: 0
    })
    expect(diagram.relationships.filter((edge) => edge.kind === 'serviceBinding')).toEqual([
      {
        kind: 'serviceBinding',
        direction: 'outgoing',
        endpoint: { kind: 'worker', name: 'canary' },
        bindingName: 'API',
        environment: 'staging',
        entrypoint: 'NextHandler',
        deployedVersion: { id: SECOND, percentage: 25 }
      },
      {
        kind: 'serviceBinding',
        direction: 'outgoing',
        endpoint: { kind: 'worker', name: 'stable' },
        bindingName: 'API',
        environment: 'production',
        entrypoint: 'Handler',
        deployedVersion: { id: FIRST, percentage: 75 }
      }
    ])
    expect(diagram.coverage.deployedBindings).toEqual({ state: 'complete', reads: 2 })
    expect(reads.filter((path) => path.includes('/versions/'))).toEqual([
      versionPath(FIRST),
      versionPath(SECOND)
    ])
    expect(JSON.stringify(result)).not.toMatch(/latest|LATEST_UPLOAD_ONLY|not-deployed/)
    expect(presented(result)).toContain('"label":"Version","value":"20000000 · 25%"')
  })

  describe.each(['root', 'reverse'] as const)('%s deployment page provenance', (scope) => {
    const name = scope === 'root' ? WORKER : 'caller'
    const path = `${account}/workers/scripts/${name}/deployments`
    const activeBinding = {
      type: 'service',
      name: 'ACTIVE',
      service: scope === 'root' ? 'active-target' : WORKER
    }
    beforeEach(() => {
      if (scope === 'reverse') {
        fixtures.set(`${account}/workers/scripts`, [{ id: WORKER }, { id: name }])
        fixtures.set(`${account}/workers/scripts/${name}/settings`, {
          bindings: [{ type: 'service', name: 'UPLOAD_ONLY', service: WORKER }],
          tail_consumers: []
        })
      }
      fixtures.set(versionPath(FIRST, name), version(FIRST, [activeBinding]))
    })

    it.each([
      { page: 1 },
      { page: 1, per_page: 1.5, count: 1.5, total_count: 25.5, total_pages: 17 },
      { page: 1, per_page: 1, count: 1, total_count: 25, total_pages: 25 },
      { page: 1, per_page: 10, count: 2, total_count: 25, total_pages: 3 }
    ])('selects only the first deployment on proven page 1 with metadata %j', async (metadata) => {
      const body = {
        ...deployment(),
        deployments: [
          ...deployment().deployments,
          ...(metadata.per_page === 10
            ? [
                {
                  ...deployment([{ version_id: SECOND, percentage: 100 }]).deployments[0],
                  id: '10000000-0000-4000-8000-000000000002',
                  created_on: '2026-11-09T00:00:00.000Z'
                }
              ]
            : [])
        ]
      }
      const response = { ...cfSuccess(body), result_info: metadata }
      expect(
        await env.FORGE_TOOLS.checkResponse({
          method: 'GET',
          pathTemplate: '/accounts/{account_id}/workers/scripts/{script_name}/deployments',
          status: 200,
          body: response,
          trimmed: [],
          values: 100
        })
      ).toBeNull()
      fixtures.set(path, HttpResponse.json(response))
      const { result, diagram } = await collect()
      expect(diagram.relationships.filter((edge) => edge.kind === 'serviceBinding')).toEqual([
        {
          kind: 'serviceBinding',
          direction: scope === 'root' ? 'outgoing' : 'incoming',
          endpoint: { kind: 'worker', name: scope === 'root' ? 'active-target' : 'caller' },
          bindingName: 'ACTIVE'
        }
      ])
      expect(diagram.coverage[scope === 'root' ? 'deployment' : 'incomingServices']).toEqual({
        state: 'complete',
        reads: scope === 'root' ? 1 : 5
      })
      expect(reads.filter((read) => read.includes(`/workers/${name}/versions/`))).toEqual([
        versionPath(FIRST, name)
      ])
      expect(
        deploymentRequests
          .filter((url) => new URL(url).pathname.endsWith(`/${name}/deployments`))
          .map((url) => [...new URL(url).searchParams])
      ).toEqual([
        [
          ['page', '1'],
          ['per_page', '1']
        ]
      ])
      expect(JSON.stringify(result)).not.toMatch(/UPLOAD_ONLY|LATEST_UPLOAD_ONLY|not-deployed/)
      if (scope === 'root')
        expect(diagram.worker.deployment).toEqual({
          id: DEPLOYMENT,
          createdOn: DATE,
          versions: [{ id: FIRST, percentage: 100 }],
          omittedVersions: 0
        })
    })

    it.each([
      undefined,
      null,
      {},
      { page: '1' },
      { page: 2, per_page: 1, count: 1, total_count: 25, total_pages: 25 },
      { page: 1, per_page: '1' },
      { page: 1, total_pages: 'unknown' },
      { page: 1, total_count: null },
      { page: 1, count: '1' }
    ])('does not read version details without valid page 1 provenance %j', async (metadata) => {
      const response = {
        ...cfSuccess(deployment([{ version_id: SECOND, percentage: 100 }])),
        ...(metadata === undefined ? {} : { result_info: metadata })
      }
      const schemaCheck = await env.FORGE_TOOLS.checkResponse({
        method: 'GET',
        pathTemplate: '/accounts/{account_id}/workers/scripts/{script_name}/deployments',
        status: 200,
        body: response,
        trimmed: [],
        values: 100
      })
      if (
        metadata === undefined ||
        (metadata !== null && (!('page' in metadata) || metadata.page === 2))
      )
        expect(schemaCheck).toBeNull()
      else
        expect(schemaCheck).toMatchObject({
          forgeTool: 'workers_deployments_list',
          responseKey: '200'
        })
      fixtures.set(path, HttpResponse.json(response))
      const { result, diagram } = await collect()
      expect(diagram.coverage[scope === 'root' ? 'deployment' : 'incomingServices']).toEqual(
        scope === 'root'
          ? { state: 'failed', reads: 1 }
          : { state: 'partial', reads: 4, reasons: ['readFailure'] }
      )
      expect(diagram.relationships.filter((edge) => edge.kind === 'serviceBinding')).toEqual([])
      expect(reads.filter((read) => read.includes(`/workers/${name}/versions/`))).toEqual([])
      expect(
        deploymentRequests
          .filter((url) => new URL(url).pathname.endsWith(`/${name}/deployments`))
          .map((url) => [...new URL(url).searchParams])
      ).toEqual([
        [
          ['page', '1'],
          ['per_page', '1']
        ]
      ])
      expect(JSON.stringify(result)).not.toMatch(/UPLOAD_ONLY|LATEST_UPLOAD_ONLY|not-deployed/)
      if (scope === 'root') {
        expect(diagram.worker.deployment).toBeUndefined()
        expect(diagram.coverage.deployedBindings).toEqual({
          state: 'notAttempted',
          reads: 0,
          reason: 'dependency'
        })
        expect(modelOf(result).deployment).toBeNull()
      }
    })
  })

  it('retains all allocation metadata but caps detail reads at two and names omitted versions in coverage', async () => {
    fixtures.set(
      `${script}/deployments`,
      deployment([
        { version_id: FIRST, percentage: 50 },
        { version_id: SECOND, percentage: 30 },
        { version_id: THIRD, percentage: 20 }
      ])
    )
    fixtures.set(versionPath(SECOND), version(SECOND, [{ type: 'ai', name: 'AI' }]))
    const { result, diagram } = await collect()
    expect(diagram.worker.deployment).toEqual({
      id: DEPLOYMENT,
      createdOn: DATE,
      versions: [
        { id: FIRST, percentage: 50 },
        { id: SECOND, percentage: 30 },
        { id: THIRD, percentage: 20 }
      ],
      omittedVersions: 1
    })
    expect(diagram.relationships).toContainEqual({
      kind: 'resourceBinding',
      endpoint: { kind: 'resource', resourceType: 'ai' },
      bindingName: 'AI',
      deployedVersion: { id: SECOND, percentage: 30 }
    })
    expect(diagram.coverage.deployedBindings).toEqual({
      state: 'partial',
      reads: 2,
      reasons: ['versionLimit'],
      omittedVersions: 1
    })
    expect(diagram.coverage.previews).toEqual({
      state: 'partial',
      reads: 0,
      reasons: ['unprovenEnumeration', 'versionLimit'],
      omittedVersions: 1
    })
    expect(diagram.coverage.queues).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['unprovenEnumeration', 'versionLimit'],
      omittedVersions: 1
    })
    expect(diagram.coverage.incomingServices).toEqual({
      state: 'partial',
      reads: 2,
      reasons: ['readFailure', 'versionLimit'],
      omittedVersions: 1
    })
    expect(reads.filter((path) => path.includes('/versions/'))).toEqual([
      versionPath(FIRST),
      versionPath(SECOND)
    ])
    expect(modelOf(result).deployment?.omittedVersions).toBe(1)
  })

  it('retains two D1 targets with the same binding name across a split deployment', async () => {
    fixtures.set(
      `${script}/deployments`,
      deployment([
        { version_id: FIRST, percentage: 80 },
        { version_id: SECOND, percentage: 20 }
      ])
    )
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [{ type: 'd1', name: 'DB', database_id: 'stable-db' }])
    )
    fixtures.set(
      versionPath(SECOND),
      version(SECOND, [{ type: 'd1', name: 'DB', database_id: 'canary-db' }])
    )
    fixtures.set(`${account}/d1/database`, [
      { uuid: 'stable-db', name: 'Stable database' },
      { uuid: 'canary-db', name: 'Canary database' }
    ])
    const { diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'resourceBinding')).toEqual([
      {
        kind: 'resourceBinding',
        endpoint: {
          kind: 'resource',
          resourceType: 'd1',
          id: 'canary-db',
          name: 'Canary database'
        },
        bindingName: 'DB',
        deployedVersion: { id: SECOND, percentage: 20 }
      },
      {
        kind: 'resourceBinding',
        endpoint: {
          kind: 'resource',
          resourceType: 'd1',
          id: 'stable-db',
          name: 'Stable database'
        },
        bindingName: 'DB',
        deployedVersion: { id: FIRST, percentage: 80 }
      }
    ])
    expect(diagram.coverage.deployedBindings).toEqual({ state: 'complete', reads: 2 })
    expect(diagram.coverage.d1Names).toEqual({ state: 'complete', reads: 1 })
  })

  it('keeps a successful split version when another version is denied, without falling back to upload settings', async () => {
    fixtures.set(
      `${script}/deployments`,
      deployment([
        { version_id: FIRST, percentage: 60 },
        { version_id: SECOND, percentage: 40 }
      ])
    )
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [
        { type: 'send_email', name: 'EMAIL', destination_address: 'private@example.test' }
      ])
    )
    fixtures.set(versionPath(SECOND), new HttpResponse('private-denial', { status: 403 }))
    const { result, diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'resourceBinding')).toEqual([
      {
        kind: 'resourceBinding',
        endpoint: { kind: 'resource', resourceType: 'email' },
        bindingName: 'EMAIL',
        deployedVersion: { id: FIRST, percentage: 60 }
      }
    ])
    expect(diagram.coverage.deployedBindings).toEqual({
      state: 'partial',
      reads: 2,
      reasons: ['readFailure']
    })
    expect(diagram.coverage.emailTriggers).toEqual({ state: 'unsupported', reads: 0 })
    expect(JSON.stringify(result)).not.toMatch(/private@example|private-denial|LATEST_UPLOAD_ONLY/)
  })

  it.each([
    { deployments: [] },
    deployment([
      { version_id: FIRST, percentage: 70 },
      { version_id: SECOND, percentage: 20 }
    ]),
    deployment([
      { version_id: FIRST, percentage: 50 },
      { version_id: FIRST, percentage: 50 }
    ])
  ])('does not invent an active deployment from invalid allocation %j', async (body) => {
    fixtures.set(`${script}/deployments`, body)
    const { result, diagram } = await collect()
    expect(diagram.coverage.deployment).toEqual({ state: 'failed', reads: 1 })
    expect(diagram.coverage.deployedBindings).toEqual({
      state: 'notAttempted',
      reads: 0,
      reason: 'dependency'
    })
    expect(diagram.relationships).toEqual([
      {
        kind: 'workersDev',
        endpoint: { kind: 'workersDev', hostname: 'arbitrary-selected-worker.example.workers.dev' },
        enabled: false
      }
    ])
    expect(modelOf(result).deployment).toBeNull()
    expect(reads.filter((path) => path.includes('/versions/'))).toEqual([])
  })

  it('joins D1 KV and Durable Object names by ID while preserving class script environment and namespace qualifiers', async () => {
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [
        { type: 'd1', name: 'DB', database_id: 'database-id' },
        { type: 'kv_namespace', name: 'CACHE', namespace_id: 'kv-id' },
        {
          type: 'durable_object_namespace',
          name: 'STATE',
          namespace_id: 'namespace-id',
          class_name: 'SameClass',
          script_name: 'state-worker',
          environment: 'staging'
        }
      ])
    )
    fixtures.set(`${account}/d1/database`, [{ uuid: 'database-id', name: 'Campaign database' }])
    fixtures.set(`${account}/storage/kv/namespaces`, [{ id: 'kv-id', title: 'Campaign cache' }])
    fixtures.set(`${account}/workers/durable_objects/namespaces`, [
      { id: 'namespace-id', name: 'Campaign state', class: 'SameClass', script: 'state-worker' }
    ])
    const { result, diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'resourceBinding')).toEqual([
      {
        kind: 'resourceBinding',
        endpoint: {
          kind: 'resource',
          resourceType: 'd1',
          id: 'database-id',
          name: 'Campaign database'
        },
        bindingName: 'DB'
      },
      {
        kind: 'resourceBinding',
        endpoint: {
          kind: 'resource',
          resourceType: 'durableObject',
          id: 'namespace-id',
          name: 'Campaign state',
          className: 'SameClass',
          scriptName: 'state-worker',
          environment: 'staging'
        },
        bindingName: 'STATE'
      },
      {
        kind: 'resourceBinding',
        endpoint: { kind: 'resource', resourceType: 'kv', id: 'kv-id', name: 'Campaign cache' },
        bindingName: 'CACHE'
      }
    ])
    for (const key of ['d1Names', 'kvNames', 'durableObjectNames'] as const)
      expect(diagram.coverage[key]).toEqual({ state: 'complete', reads: 1 })
    expect(
      modelOf(result).bindings.items.find((item) => item.primaryText === 'Campaign state')
        ?.qualifiers
    ).toEqual([
      { label: 'Script', value: 'state-worker' },
      { label: 'Environment', value: 'staging' },
      { label: 'Class', value: 'SameClass' },
      { label: 'ID', value: 'namespace-id' }
    ])
  })

  it.each(['denied', 'missing', 'paginated', 'ambiguous'])(
    'keeps identity and unknown name coverage when a friendly-name list is %s',
    async (state) => {
      fixtures.set(
        versionPath(FIRST),
        version(FIRST, [{ type: 'd1', name: 'DB', database_id: 'database-id' }])
      )
      fixtures.set(
        `${account}/d1/database`,
        state === 'denied'
          ? new HttpResponse('private-denial', { status: 403 })
          : state === 'missing'
            ? []
            : [
                { uuid: 'database-id', name: 'first' },
                ...(state === 'ambiguous' ? [{ uuid: 'database-id', name: 'second' }] : [])
              ]
      )
      if (state === 'paginated')
        server.use(
          http.get(`${API_BASE}${account}/d1/database`, () =>
            HttpResponse.json({
              ...envelope([{ uuid: 'database-id', name: 'first' }]),
              result_info: { page: 1, total_pages: 2, total_count: 2 }
            })
          )
        )
      const { diagram } = await collect()
      expect(diagram.relationships).toContainEqual({
        kind: 'resourceBinding',
        endpoint: {
          kind: 'resource',
          resourceType: 'd1',
          id: 'database-id',
          ...(state === 'paginated' ? { name: 'first' } : {})
        },
        bindingName: 'DB'
      })
      // A paginated list that still names every bound ID is complete: the names are all it's for.
      // A whole list without the bound ID is complete too: that database isn't in the account.
      expect(diagram.coverage.d1Names).toEqual(
        state === 'denied'
          ? { state: 'denied', reads: 1 }
          : state === 'paginated' || state === 'missing'
            ? { state: 'complete', reads: 1 }
            : { state: 'partial', reads: 1, reasons: ['unprovenEnumeration'] }
      )
    }
  )

  it('represents producers consumers dead letters and explicit preview URLs without equating previews to production', async () => {
    fixtures.set(
      versionPath(FIRST),
      version(
        FIRST,
        [{ type: 'queue', name: 'JOBS', queue_name: 'jobs' }],
        ['https://20000000-arbitrary-selected-worker.example.workers.dev']
      )
    )
    fixtures.set(`${account}/queues`, [
      {
        queue_id: 'queue-source',
        queue_name: 'jobs',
        consumers_total_count: 1,
        consumers: [{ type: 'worker', script_name: WORKER, dead_letter_queue: 'failed-jobs' }]
      },
      {
        queue_id: 'queue-target',
        queue_name: 'failed-jobs',
        consumers_total_count: 0,
        consumers: []
      }
    ])
    const { result, diagram } = await collect()
    expect(
      diagram.relationships.filter((edge) => ['queue', 'deadLetter', 'preview'].includes(edge.kind))
    ).toEqual([
      {
        kind: 'deadLetter',
        source: { id: 'queue-source', name: 'jobs' },
        endpoint: { kind: 'queue', id: 'queue-target', name: 'failed-jobs' }
      },
      {
        kind: 'preview',
        endpoint: {
          kind: 'preview',
          url: 'https://20000000-arbitrary-selected-worker.example.workers.dev'
        },
        enabled: 'enabled',
        deployedVersion: { id: FIRST, percentage: 100 }
      },
      {
        kind: 'queue',
        direction: 'incoming',
        endpoint: { kind: 'queue', id: 'queue-source', name: 'jobs' }
      },
      {
        kind: 'queue',
        direction: 'outgoing',
        endpoint: { kind: 'queue', id: 'queue-source', name: 'jobs' },
        bindingName: 'JOBS'
      }
    ])
    expect(diagram.coverage.deadLetters).toEqual({ state: 'complete', reads: 1 })
    expect(diagram.coverage.previews).toEqual({ state: 'complete', reads: 0 })
    expect(
      modelOf(result).outputs.items.find((item) => item.primaryText === 'jobs → failed-jobs')
        ?.qualifiers
    ).toEqual([
      { label: 'Source ID', value: 'queue-source' },
      { label: 'Target ID', value: 'queue-target' }
    ])
  })

  it('marks missing dead-letter identity and missing preview state unknown rather than none', async () => {
    fixtures.set(`${account}/queues`, [
      {
        queue_id: 'queue-source',
        queue_name: 'jobs',
        consumers_total_count: 1,
        consumers: [{ type: 'worker', script_name: WORKER, dead_letter_queue: 'missing' }]
      }
    ])
    fixtures.set(`${script}/subdomain`, { enabled: true })
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [], ['https://20000000-arbitrary-selected-worker.example.workers.dev'])
    )
    const { diagram } = await collect()
    expect(diagram.coverage.deadLetters).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['unprovenEnumeration']
    })
    expect(diagram.coverage.previews).toEqual({
      state: 'partial',
      reads: 0,
      reasons: ['unprovenEnumeration']
    })
    expect(diagram.relationships.filter((edge) => edge.kind === 'preview')).toEqual([
      {
        kind: 'preview',
        endpoint: {
          kind: 'preview',
          url: 'https://20000000-arbitrary-selected-worker.example.workers.dev'
        },
        enabled: 'unknown',
        deployedVersion: { id: FIRST, percentage: 100 }
      }
    ])
  })

  it('uses deployed allocations in reverse service scans and reports omitted reverse versions', async () => {
    fixtures.set(`${account}/workers/scripts`, [{ id: WORKER }, { id: 'caller' }])
    fixtures.set(`${account}/workers/scripts/caller/settings`, {
      bindings: [{ type: 'service', name: 'UPLOAD_ONLY', service: WORKER }],
      tail_consumers: []
    })
    fixtures.set(
      `${account}/workers/scripts/caller/deployments`,
      deployment([
        { version_id: FIRST, percentage: 50 },
        { version_id: SECOND, percentage: 30 },
        { version_id: THIRD, percentage: 20 }
      ])
    )
    fixtures.set(
      versionPath(FIRST, 'caller'),
      version(FIRST, [
        {
          type: 'service',
          name: 'DEPLOYED',
          service: WORKER,
          environment: 'staging',
          entrypoint: 'Handler'
        }
      ])
    )
    fixtures.set(versionPath(SECOND, 'caller'), version(SECOND))
    const { result, diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'serviceBinding')).toEqual([
      {
        kind: 'serviceBinding',
        direction: 'incoming',
        endpoint: { kind: 'worker', name: 'caller' },
        bindingName: 'DEPLOYED',
        environment: 'staging',
        entrypoint: 'Handler',
        deployedVersion: { id: FIRST, percentage: 50 }
      }
    ])
    expect(diagram.coverage.incomingServices).toEqual({
      state: 'partial',
      reads: 6,
      reasons: ['versionLimit'],
      omittedVersions: 1
    })
    expect(reads.filter((path) => path.includes('/caller/versions/'))).toEqual([
      versionPath(FIRST, 'caller'),
      versionPath(SECOND, 'caller')
    ])
    expect(JSON.stringify(result)).not.toContain('UPLOAD_ONLY')
  })

  it('keeps distinct split producer bindings and ignores a zero-weight version without claiming it is active', async () => {
    fixtures.set(
      `${script}/deployments`,
      deployment([
        { version_id: FIRST, percentage: 75 },
        { version_id: SECOND, percentage: 25 },
        { version_id: THIRD, percentage: 0 }
      ])
    )
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [{ type: 'queue', name: 'JOBS', queue_name: 'stable-jobs' }])
    )
    fixtures.set(
      versionPath(SECOND),
      version(SECOND, [{ type: 'queue', name: 'JOBS', queue_name: 'canary-jobs' }])
    )
    fixtures.set(`${account}/queues`, [
      { queue_id: 'stable-id', queue_name: 'stable-jobs', consumers_total_count: 0, consumers: [] },
      { queue_id: 'canary-id', queue_name: 'canary-jobs', consumers_total_count: 0, consumers: [] }
    ])
    const { diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'queue')).toEqual([
      {
        kind: 'queue',
        direction: 'outgoing',
        endpoint: { kind: 'queue', id: 'canary-id', name: 'canary-jobs' },
        bindingName: 'JOBS',
        deployedVersion: { id: SECOND, percentage: 25 }
      },
      {
        kind: 'queue',
        direction: 'outgoing',
        endpoint: { kind: 'queue', id: 'stable-id', name: 'stable-jobs' },
        bindingName: 'JOBS',
        deployedVersion: { id: FIRST, percentage: 75 }
      }
    ])
    expect(diagram.coverage.deployedBindings).toEqual({ state: 'complete', reads: 2 })
    expect(diagram.worker.deployment?.versions).toEqual([
      { id: FIRST, percentage: 75 },
      { id: SECOND, percentage: 25 },
      { id: THIRD, percentage: 0 }
    ])
    expect(reads.filter((path) => path.includes('/versions/'))).toEqual([
      versionPath(FIRST),
      versionPath(SECOND)
    ])
  })

  it.each([undefined, ''])(
    'distinguishes omitted dead-letter configuration from an explicit empty configuration %j',
    async (deadLetter) => {
      fixtures.set(`${account}/queues`, [
        {
          queue_id: 'jobs-id',
          queue_name: 'jobs',
          consumers_total_count: 1,
          consumers: [
            {
              type: 'worker',
              script_name: WORKER,
              ...(deadLetter === undefined ? {} : { dead_letter_queue: deadLetter })
            }
          ]
        }
      ])
      const { diagram } = await collect()
      expect(diagram.relationships.filter((edge) => edge.kind === 'queue')).toEqual([
        {
          kind: 'queue',
          direction: 'incoming',
          endpoint: { kind: 'queue', id: 'jobs-id', name: 'jobs' }
        }
      ])
      expect(diagram.coverage.deadLetters).toEqual(
        deadLetter === undefined
          ? { state: 'partial', reads: 1, reasons: ['unprovenEnumeration'] }
          : { state: 'complete', reads: 1 }
      )
    }
  )

  it('rejects ambiguous dead-letter destinations without inventing queue identity', async () => {
    fixtures.set(`${account}/queues`, [
      {
        queue_id: 'jobs-id',
        queue_name: 'jobs',
        consumers_total_count: 1,
        consumers: [{ type: 'worker', script_name: WORKER, dead_letter_queue: 'failed' }]
      },
      { queue_id: 'first-failed', queue_name: 'failed', consumers_total_count: 0, consumers: [] },
      { queue_id: 'second-failed', queue_name: 'failed', consumers_total_count: 0, consumers: [] }
    ])
    const { diagram } = await collect()
    expect(
      diagram.relationships.filter((edge) => edge.kind === 'queue' || edge.kind === 'deadLetter')
    ).toEqual([
      {
        kind: 'queue',
        direction: 'incoming',
        endpoint: { kind: 'queue', id: 'jobs-id', name: 'jobs' }
      }
    ])
    expect(diagram.coverage.deadLetters).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['unprovenEnumeration']
    })
  })

  it('reports disabled previews independently and rejects unsafe preview URL fields', async () => {
    fixtures.set(`${script}/subdomain`, { enabled: true, previews_enabled: false })
    fixtures.set(
      versionPath(FIRST),
      version(
        FIRST,
        [],
        [
          'https://20000000-arbitrary-selected-worker.example.workers.dev',
          'https://private-user:private-password@worker.example.workers.dev',
          'https://worker.example.workers.dev/?private-query',
          'https://external.example.test'
        ]
      )
    )
    const { result, diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'preview')).toEqual([
      {
        kind: 'preview',
        endpoint: {
          kind: 'preview',
          url: 'https://20000000-arbitrary-selected-worker.example.workers.dev'
        },
        enabled: 'disabled',
        deployedVersion: { id: FIRST, percentage: 100 }
      }
    ])
    expect(diagram.coverage.workersDev).toEqual({ state: 'complete', reads: 2 })
    expect(diagram.coverage.previews).toEqual({
      state: 'partial',
      reads: 0,
      reasons: ['readFailure']
    })
    expect(JSON.stringify(result)).not.toMatch(
      /private-user|private-password|private-query|external.example.test/
    )
  })

  it.each([
    [
      { enabled: true, logs: { enabled: true }, traces: { enabled: 'invalid' } },
      'enabled',
      undefined
    ],
    [{ enabled: false, logs: { enabled: true }, traces: { enabled: true } }, 'enabled', 'enabled'],
    [{ enabled: false, logs: { enabled: false } }, 'disabled', 'disabled'],
    // The top-level flag is shorthand for logs.enabled only. Traces are opt-in: with no traces
    // object they are off, as the dashboard reads them.
    [{ enabled: true }, 'enabled', 'disabled'],
    [{ enabled: false }, 'disabled', 'disabled'],
    [{ enabled: true, traces: null }, 'enabled', 'disabled'],
    // A traces object that doesn't say whether traces are on stays unknown.
    [{ enabled: true, traces: {} }, 'enabled', undefined],
    // Settings leave observability out for a Worker that never configured it.
    [undefined, 'disabled', 'disabled'],
    [null, 'disabled', 'disabled']
  ] as const)(
    'keeps script-level logs and traces coverage independent for %j',
    async (observability, logs, traces) => {
      fixtures.set(`${script}/settings`, { bindings: [], tail_consumers: [], observability })
      const { diagram } = await collect()
      expect({ logs: diagram.worker.logs, traces: diagram.worker.traces }).toEqual({ logs, traces })
      for (const field of ['logs', 'traces'] as const)
        expect(diagram.coverage[field]).toEqual(
          diagram.worker[field] === undefined
            ? { state: 'partial', reads: 1, reasons: ['unprovenEnumeration'] }
            : { state: 'complete', reads: 1 }
        )
    }
  )

  it('accepts actual D1 and KV count-based pagination without a total_pages field', async () => {
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [
        { type: 'd1', name: 'DB', database_id: 'db-id' },
        { type: 'kv_namespace', name: 'CACHE', namespace_id: 'kv-id' }
      ])
    )
    server.use(
      http.get(`${API_BASE}${account}/d1/database`, () =>
        HttpResponse.json({
          ...cfSuccess([{ uuid: 'db-id', name: 'Database' }]),
          result_info: { page: 1, count: 1, per_page: 1000, total_count: 1 }
        })
      ),
      http.get(`${API_BASE}${account}/storage/kv/namespaces`, () =>
        HttpResponse.json({
          ...cfSuccess([{ id: 'kv-id', title: 'Cache' }]),
          result_info: { page: 1, count: 1, per_page: 20, total_count: 1 }
        })
      )
    )
    const { diagram } = await collect()
    expect(diagram.relationships.filter((edge) => edge.kind === 'resourceBinding')).toEqual([
      {
        kind: 'resourceBinding',
        bindingName: 'DB',
        endpoint: { kind: 'resource', resourceType: 'd1', id: 'db-id', name: 'Database' }
      },
      {
        kind: 'resourceBinding',
        bindingName: 'CACHE',
        endpoint: { kind: 'resource', resourceType: 'kv', id: 'kv-id', name: 'Cache' }
      }
    ])
    expect(diagram.coverage.d1Names).toEqual({ state: 'complete', reads: 1 })
    expect(diagram.coverage.kvNames).toEqual({ state: 'complete', reads: 1 })
  })

  it('shows binding types without a category as other resources and keeps the list complete', async () => {
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [
        { type: 'worker_loader', name: 'LOADER' },
        { type: 'ratelimit', name: 'LIMITER', namespace_id: '1001', simple: { limit: 10 } },
        { type: 'artifacts', name: 'ARTIFACTS', token: 'never-export' }
      ])
    )
    const { result, diagram } = await collect()
    const bindings = diagram.relationships.filter((edge) => edge.kind === 'resourceBinding')
    expect(bindings).toHaveLength(3)
    expect(bindings).toEqual(
      expect.arrayContaining([
        {
          kind: 'resourceBinding',
          bindingName: 'LOADER',
          endpoint: { kind: 'resource', resourceType: 'other', bindingType: 'worker_loader' }
        },
        {
          kind: 'resourceBinding',
          bindingName: 'LIMITER',
          endpoint: {
            kind: 'resource',
            resourceType: 'other',
            bindingType: 'ratelimit',
            id: '1001'
          }
        },
        {
          kind: 'resourceBinding',
          bindingName: 'ARTIFACTS',
          endpoint: { kind: 'resource', resourceType: 'other', bindingType: 'artifacts' }
        }
      ])
    )
    for (const key of [
      'deployedBindings',
      'resourceBindings',
      'd1Names',
      'kvNames',
      'durableObjectNames'
    ] as const) {
      expect(diagram.coverage[key].state).toBe('complete')
    }
    expect(JSON.stringify(result)).not.toContain('never-export')
    const view = presented(result)
    expect(view).toContain('Worker Loader')
    expect(view).toContain('Rate limiting')
    expect(view).toContain('artifacts')
  })

  it('marks the bindings partial only for a binding it cannot parse', async () => {
    fixtures.set(versionPath(FIRST), version(FIRST, [{ type: 'worker_loader' }]))
    const { diagram } = await collect()
    expect(diagram.coverage.resourceBindings).toMatchObject({
      state: 'partial',
      reasons: ['readFailure']
    })
  })

  it('asks for 1,000 KV namespaces per page so one page names them', async () => {
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [{ type: 'kv_namespace', name: 'CACHE', namespace_id: 'kv-38' }])
    )
    const namespaces = Array.from({ length: 38 }, (_, i) => ({
      id: `kv-${i + 1}`,
      title: `ns ${i + 1}`
    }))
    let query = ''
    server.use(
      http.get(`${API_BASE}${account}/storage/kv/namespaces`, ({ request }) => {
        query = new URL(request.url).search
        return HttpResponse.json({
          ...cfSuccess(namespaces),
          result_info: { page: 1, count: 38, per_page: 1000, total_count: 38 }
        })
      })
    )
    const { diagram } = await collect()
    expect(query).toBe('?per_page=1000')
    expect(diagram.coverage.kvNames).toEqual({ state: 'complete', reads: 1 })
    expect(
      diagram.relationships.find((edge) => edge.kind === 'resourceBinding')?.endpoint
    ).toMatchObject({ id: 'kv-38', name: 'ns 38' })
  })

  it('keeps a paginated name list complete when every bound ID is named', async () => {
    fixtures.set(
      versionPath(FIRST),
      version(FIRST, [
        { type: 'durable_object_namespace', name: 'AGENT', namespace_id: 'do-7', class_name: 'A' }
      ])
    )
    server.use(
      http.get(`${API_BASE}${account}/workers/durable_objects/namespaces`, () =>
        HttpResponse.json({
          ...cfSuccess([{ id: 'do-7', name: 'agent_A' }]),
          result_info: { page: 1, per_page: 1, count: 1, total_count: 154 }
        })
      )
    )
    const { diagram } = await collect()
    expect(diagram.coverage.durableObjectNames).toEqual({ state: 'complete', reads: 1 })
  })

  it('reads a queue consumer named by `script`, as the queues list sends it', async () => {
    fixtures.set(`${account}/queues`, [
      {
        queue_id: 'q-1',
        queue_name: 'jobs',
        consumers_total_count: 1,
        consumers: [{ type: 'worker', script: WORKER, dead_letter_queue: 'jobs-dlq' }]
      },
      { queue_id: 'q-2', queue_name: 'jobs-dlq', consumers_total_count: 0, consumers: [] }
    ])
    const { diagram } = await collect()
    expect(diagram.coverage.queues).toEqual({ state: 'complete', reads: 1 })
    expect(diagram.coverage.deadLetters).toEqual({ state: 'complete', reads: 1 })
    expect(diagram.relationships).toEqual(
      expect.arrayContaining([
        {
          kind: 'queue',
          direction: 'incoming',
          endpoint: { kind: 'queue', id: 'q-1', name: 'jobs' }
        },
        {
          kind: 'deadLetter',
          source: { id: 'q-1', name: 'jobs' },
          endpoint: { kind: 'queue', id: 'q-2', name: 'jobs-dlq' }
        }
      ])
    )
  })

  it('accepts custom domains whose result_info has counts but no total_pages', async () => {
    server.use(
      http.get(`${API_BASE}${account}/workers/domains`, () =>
        HttpResponse.json({
          ...cfSuccess([{ service: WORKER, hostname: 'app.example', enabled: true }]),
          result_info: { page: 1, per_page: 1, count: 1, total_count: 1 }
        })
      )
    )
    const { diagram } = await collect()
    expect(diagram.coverage.customDomains).toEqual({ state: 'complete', reads: 1 })
  })

  it('keeps custom domains partial when the counts without total_pages miss rows', async () => {
    server.use(
      http.get(`${API_BASE}${account}/workers/domains`, () =>
        HttpResponse.json({
          ...cfSuccess([{ service: WORKER, hostname: 'app.example', enabled: true }]),
          result_info: { page: 1, per_page: 1, count: 1, total_count: 2 }
        })
      )
    )
    const { diagram } = await collect()
    expect(diagram.coverage.customDomains).toMatchObject({
      state: 'partial',
      reasons: ['unprovenEnumeration']
    })
  })

  it('takes a zone route list without result_info as the whole list', async () => {
    fixtures.set('/zones', [{ id: 'zone-1', account: { id: ACCOUNT } }])
    server.use(
      http.get(`${API_BASE}/zones/zone-1/workers/routes`, () =>
        HttpResponse.json(cfSuccess([{ id: 'r1', pattern: 'app.example/*', script: WORKER }]))
      )
    )
    const { diagram } = await collect()
    expect(diagram.coverage.routes).toEqual({ state: 'complete', reads: 2 })
    expect(diagram.relationships).toContainEqual({
      kind: 'route',
      endpoint: { kind: 'route', zoneId: 'zone-1', pattern: 'app.example/*' }
    })
  })

  it('keeps deployment denial distinct from no deployment and never reads an uploaded-version fallback', async () => {
    fixtures.set(`${script}/deployments`, new HttpResponse('private-denial', { status: 403 }))
    const { result, diagram } = await collect()
    expect(diagram.coverage.deployment).toEqual({ state: 'denied', reads: 1 })
    expect(diagram.coverage.deployedBindings).toEqual({
      state: 'notAttempted',
      reads: 0,
      reason: 'dependency'
    })
    expect(diagram.relationships).toEqual([
      {
        kind: 'workersDev',
        endpoint: { kind: 'workersDev', hostname: 'arbitrary-selected-worker.example.workers.dev' },
        enabled: false
      }
    ])
    expect(JSON.stringify(result)).not.toMatch(/private-denial|LATEST_UPLOAD_ONLY|not-deployed/)
    expect(reads.filter((path) => path.includes('/versions/'))).toEqual([])
  })

  it('validates the deployment and modern version fixtures against the existing generated response schemas', async () => {
    for (const [pathTemplate, body] of [
      ['/accounts/{account_id}/workers/scripts/{script_name}/deployments', envelope(deployment())],
      [
        '/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}',
        envelope(
          version(
            FIRST,
            [
              { type: 'd1', name: 'DB', database_id: 'db-id' },
              { type: 'kv_namespace', name: 'CACHE', namespace_id: 'kv-id' },
              {
                type: 'durable_object_namespace',
                name: 'STATE',
                namespace_id: 'namespace-id',
                class_name: 'SameClass',
                script_name: 'state-worker',
                environment: 'staging'
              },
              { type: 'send_email', name: 'EMAIL' },
              { type: 'queue', name: 'JOBS', queue_name: 'jobs' }
            ],
            ['https://20000000-arbitrary-selected-worker.example.workers.dev']
          )
        )
      ],
      [
        '/accounts/{account_id}/d1/database',
        {
          ...cfSuccess([{ uuid: 'db-id', name: 'Database' }]),
          result_info: { page: 1, per_page: 1000, count: 1, total_count: 1 }
        }
      ],
      [
        '/accounts/{account_id}/storage/kv/namespaces',
        {
          ...cfSuccess([{ id: 'kv-id', title: 'Cache' }]),
          result_info: { page: 1, per_page: 20, count: 1, total_count: 1 }
        }
      ],
      [
        '/accounts/{account_id}/workers/durable_objects/namespaces',
        envelope([
          { id: 'namespace-id', name: 'State', class: 'SameClass', script: 'state-worker' }
        ])
      ],
      [
        '/accounts/{account_id}/queues',
        envelope([
          {
            queue_id: 'jobs-id',
            queue_name: 'jobs',
            consumers_total_count: 1,
            consumers: [{ type: 'worker', script_name: WORKER, dead_letter_queue: '' }]
          }
        ])
      ]
    ] as const) {
      expect(
        await env.FORGE_TOOLS.checkResponse({
          method: 'GET',
          pathTemplate,
          status: 200,
          body,
          trimmed: [],
          values: 100
        })
      ).toBeNull()
    }
    const { diagram } = await collect()
    expect(diagram.worker.deployment?.versions).toEqual([{ id: FIRST, percentage: 100 }])
  })
})
