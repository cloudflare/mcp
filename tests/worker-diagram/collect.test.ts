import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closestWorkerNames,
  collectWorkerDiagram,
  DIAGRAM_DEADLINE_MS,
  LOOKUP_TIMEOUT_MS,
  lookupWindow,
  WORKER_NAMES_COMPARED_MAX
} from '../../src/worker-diagram/collect'
import worker from '../../src/index'
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import {
  DENIED_SCOPE_PATTERN,
  DIAGRAM_ERRORS,
  DiagramInputSchema,
  WorkerDiagramSchema,
  diagramErrorKind
} from '../../src/worker-diagram/contract'
import { buildCompactModel } from '../../src/worker-diagram/app/model'
import { ScopeChallenge } from '../../src/scope-challenge'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from '../helpers/cloudflare-api'
import { clearKv } from '../helpers/kv'
import {
  MCP_URL,
  mcpToolCallRequest,
  mcpToolListRequest,
  modernMcpRequest,
  parseMcpResult
} from '../helpers/mcp'
import { connectWithOAuth } from '../helpers/oauth'
import { clearSpec } from '../helpers/spec'
import { setSpecArtifacts } from '../../src/isolate-cache'
import { DERIVED_OAUTH_SCOPES, INTERNAL_OAUTH_SCOPES } from '../../src/auth/derived-oauth-scopes'
import { server } from '../setup/msw'

const ACCOUNT = '00000000000000000000000000000001'
const OTHER = '00000000000000000000000000000002'
const TOKEN = 'acct-token-diagram-collector'
const TARGET = 'synthetic-worker'
const DIRECT_URL = `${MCP_URL}?codemode=false`
const input = { account_id: ACCOUNT, script_name: TARGET }
const root = { bindings: [], tail_consumers: [] }
const VERSION = '20000000-0000-4000-8000-000000000001'
const SECOND_VERSION = '20000000-0000-4000-8000-000000000002'
const DEPLOYMENT = '10000000-0000-4000-8000-000000000001'
const CREATED = '2026-11-10T00:00:00.000Z'
function deployment(versions = [{ version_id: VERSION, percentage: 100 }]) {
  return {
    deployments: [
      { id: DEPLOYMENT, created_on: CREATED, source: 'api', strategy: 'percentage', versions }
    ]
  }
}
const page = { page: 1, total_pages: 1, total_count: 0 }
type ObservedRequest = Pick<Request, 'url' | 'method' | 'redirect' | 'body' | 'headers'>
let requests: ObservedRequest[] = []

function json(result: unknown, info?: unknown) {
  return HttpResponse.json({
    ...cfSuccess(result),
    ...(info !== undefined ? { result_info: info } : {})
  })
}

function syntheticResponse(request: Pick<Request, 'url'>): Response {
  const path = new URL(request.url).pathname
  if (path.endsWith('/settings')) return json(root)
  if (path.endsWith('/deployments'))
    return json(deployment(), { page: 1, per_page: 1, count: 1, total_count: 1, total_pages: 1 })
  if (path.includes('/versions/'))
    return json({ id: VERSION, number: 1, created_on: CREATED, bindings: [], urls: [] })
  if (path.endsWith('/workers/subdomain')) return json({ subdomain: 'synthetic-account' })
  if (path.endsWith('/subdomain')) return json({ enabled: false, previews_enabled: false })
  if (path.endsWith('/schedules')) return json({ schedules: [] })
  if (path === '/client/v4/accounts/' + ACCOUNT) return json({ id: ACCOUNT })
  return json([], page)
}

function configured(result: {
  bindings: unknown[]
  tail_consumers?: unknown[]
  observability?: unknown
}) {
  server.use(
    http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
      json(result)
    ),
    http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/workers/${TARGET}/versions/${VERSION}`, () =>
      json({ id: VERSION, number: 1, created_on: CREATED, bindings: result.bindings, urls: [] })
    )
  )
}

async function call(
  token = TOKEN,
  args: { account_id?: string; script_name: string } = input,
  suffix = '',
  url = DIRECT_URL
) {
  return parseMcpResult(
    await exports.default.fetch(
      new Request(url + suffix, mcpToolCallRequest(token, 'workers_diagram', args))
    )
  )
}

function boundary(signal = new AbortController().signal) {
  return collectWorkerDiagram(input, {
    props: {
      type: 'account_token',
      account: { id: ACCOUNT, name: 'Synthetic' },
      accessToken: TOKEN
    },
    connection: { kind: 'direct' },
    scopeChallenge: new ScopeChallenge(undefined),
    signal
  })
}

/** The Worker's Logs and Traces as the card shows them (model.ts). */
function observed(result: { structuredContent?: unknown }) {
  const { logs, traces } = buildCompactModel(
    WorkerDiagramSchema.parse(result.structuredContent)
  ).observability
  return [logs, traces]
}

beforeEach(async () => {
  requests = []
  // The bundled permissions.json, as production reviews a refused read against it.
  setSpecArtifacts()
  mockIdentityProbe({ accounts: [{ id: ACCOUNT, name: 'Synthetic' }] })
  await exports.default.fetch(new Request(DIRECT_URL, mcpToolListRequest(TOKEN)))
  server.use(
    http.all(`${API_BASE}/*`, ({ request }) => {
      requests.push(request)
      return syntheticResponse(request)
    })
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('Worker diagram collector through the real Worker', () => {
  it('uses only fixed GETs and returns the validated safe contract', async () => {
    configured({
      bindings: [
        {
          type: 'service',
          name: 'SERVICE',
          service: 'synthetic-destination',
          password: 'never-export'
        },
        {
          type: 'hyperdrive',
          name: 'DATABASE',
          id: 'synthetic-config',
          origin: { password: 'never-export' }
        },
        { type: 'd1', name: 'D1', database_id: 'synthetic-d1' },
        { type: 'secret_text', name: 'SECRET_NAME', text: 'never-export' },
        { type: 'plain_text', name: 'TEXT_NAME', text: 'never-export' },
        { type: 'unrecognized', name: 'UNKNOWN_NAME', value: 'never-export' }
      ],
      tail_consumers: [],
      observability: { secret: 'never-export' }
    })
    const result = (await call()).result!
    expect(result.isError).not.toBe(true)
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    expect(diagram.relationships).toEqual(
      expect.arrayContaining([
        {
          kind: 'serviceBinding',
          direction: 'outgoing',
          endpoint: { kind: 'worker', name: 'synthetic-destination' },
          bindingName: 'SERVICE'
        },
        {
          kind: 'resourceBinding',
          endpoint: { kind: 'resource', resourceType: 'hyperdrive', id: 'synthetic-config' },
          bindingName: 'DATABASE'
        },
        {
          kind: 'resourceBinding',
          endpoint: { kind: 'resource', resourceType: 'd1', id: 'synthetic-d1' },
          bindingName: 'D1'
        },
        {
          kind: 'resourceBinding',
          endpoint: { kind: 'resource', resourceType: 'other', bindingType: 'unrecognized' },
          bindingName: 'UNKNOWN_NAME'
        }
      ])
    )
    expect(diagram.coverage.resourceBindings).toEqual({ state: 'complete', reads: 1 })
    expect(diagram.coverage.emailTriggers).toEqual({ state: 'unsupported', reads: 0 })
    expect(diagram.reads).toEqual({ operations: 12 })
    expect(JSON.stringify(result)).not.toMatch(
      /never-export|SECRET_NAME|TEXT_NAME|observability|password/
    )
    expect(requests).toHaveLength(10)
    for (const request of requests) {
      expect(request.method).toBe('GET')
      expect(request.redirect).toBe('manual')
      expect(request.body).toBeNull()
      expect(new URL(request.url).origin).toBe('https://api.cloudflare.com')
      expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    }
    expect(
      requests.find((request) => new URL(request.url).pathname === '/client/v4/zones')?.url
    ).toContain('account.id=' + ACCOUNT)
  })

  it('projects logs, traces and email sending in the App view model', async () => {
    configured({
      bindings: [
        { type: 'send_email', name: 'EMAIL', destination_address: 'private@example.test' }
      ],
      tail_consumers: [],
      observability: {
        logs: { enabled: true },
        traces: { enabled: false },
        private: 'never-export'
      }
    })
    const result = (await call()).result!
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    expect(diagram.worker).toMatchObject({ name: TARGET, logs: 'enabled', traces: 'disabled' })
    expect(diagram.relationships).toContainEqual({
      kind: 'resourceBinding',
      bindingName: 'EMAIL',
      endpoint: { kind: 'resource', resourceType: 'email' }
    })
    expect(
      buildCompactModel(WorkerDiagramSchema.parse(result.structuredContent)).bindings.items.find(
        (item) => item.bindingName === 'EMAIL'
      )
    ).toMatchObject({ typeShort: 'Email', typeLabel: 'Email Service' })
    expect(observed(result)).toEqual(['enabled', 'disabled'])
    expect(diagram.coverage.emailTriggers).toEqual({ state: 'unsupported', reads: 0 })
    expect(JSON.stringify(result)).not.toMatch(/private@example|never-export/)
  })

  it('reads logs and traces from their own flags when the top-level shorthand is off', async () => {
    // What Wrangler writes for `observability: { logs: { enabled: true }, traces: { enabled: true } }`.
    configured({
      bindings: [],
      observability: { enabled: false, logs: { enabled: true }, traces: { enabled: true } }
    })
    const result = (await call()).result!
    expect(WorkerDiagramSchema.parse(result.structuredContent).worker).toMatchObject({
      logs: 'enabled',
      traces: 'enabled'
    })
    expect(observed(result)).toEqual(['enabled', 'enabled'])
  })

  it('names a Worker that is not in the account instead of a generic failure', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
        HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
          status: 404
        })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () =>
        json([{ id: 'unrelated-worker' }])
      )
    )
    const result = (await call()).result!
    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: `No Worker named "${TARGET}" in account ${ACCOUNT}. A binding to it may name a deleted Worker, or one in another account.`
        }
      ]
    })
    expect(result).not.toHaveProperty('structuredContent')
  })

  it('suggests the closest Worker names for one that is not in the account', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
        HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
          status: 404
        })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () =>
        json([{ id: `${TARGET}-v2` }, { id: 'unrelated-worker' }, { id: TARGET.slice(0, -1) }])
      )
    )

    const result = (await call()).result!

    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: `No Worker named "${TARGET}" in account ${ACCOUNT}. Did you mean "${TARGET.slice(0, -1)}" or "${TARGET}-v2"?`
        }
      ]
    })
  })

  it('says the sign-in cannot read a Worker whose settings are refused, not that it is unavailable', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )

    const result = (await call()).result!

    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: DIAGRAM_ERRORS.rootDenied }]
    })
    expect(diagramErrorKind(DIAGRAM_ERRORS.rootDenied)).toBe('refused')
  })

  it('does not invent logs or traces state when settings corrupt it', async () => {
    for (const observability of [{ enabled: 'true' }, 'on']) {
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
          json({ ...root, observability })
        )
      )
      const result = (await call()).result!
      const diagram = WorkerDiagramSchema.parse(result.structuredContent)
      expect(diagram.worker.logs).toBeUndefined()
      expect(diagram.worker.traces).toBeUndefined()
      expect(observed(result)).toEqual(['unknown', 'unknown'])
    }
  })

  it('maps a Worker with no bindings and no observability settings as complete, not limited', async () => {
    // What Cloudflare sends for such a Worker: settings with no `observability` field, and a
    // version with no `bindings` field (the spec marks it optional).
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
        json(root)
      ),
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/workers/${TARGET}/versions/${VERSION}`,
        () => json({ id: VERSION, number: 1, created_on: CREATED, urls: [] })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/queues`, () =>
        json([], { page: 1, per_page: 100, count: 0, total_count: 0, total_pages: 0 })
      ),
      // A direct token's empty zone list proves nothing, so the account has a zone with no routes.
      http.get(`${API_BASE}/zones`, () =>
        json([{ id: 'synthetic-owned-zone', account: { id: ACCOUNT } }], {
          ...page,
          total_count: 1
        })
      ),
      http.get(`${API_BASE}/zones/synthetic-owned-zone/workers/routes`, () => json([]))
    )
    const result = (await call()).result!
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    expect(diagram.worker).toMatchObject({ logs: 'disabled', traces: 'disabled' })
    const limited = Object.entries(diagram.coverage).filter(
      ([, entry]) => entry.state !== 'complete' && entry.state !== 'unsupported'
    )
    expect(limited).toEqual([])
    expect(observed(result)).toEqual(['disabled', 'disabled'])
    expect(buildCompactModel(diagram).coverage.bannerText).toBeNull()
  })

  it('uses paginated Worker references and reads bindings only for referenced service callers', async () => {
    const caller = 'synthetic-caller'
    const tail = 'synthetic-tail-source'
    const pages: string[] = []
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/workers`, ({ request }) => {
        const query = new URL(request.url).searchParams
        pages.push(query.get('page') ?? '')
        expect(query.get('per_page')).toBe('100')
        return query.get('page') === '1'
          ? json(
              [
                {
                  id: 'worker-id',
                  name: TARGET,
                  references: { workers: [{ name: caller }] },
                  tail_consumers: [{ name: 'outgoing-tail' }]
                },
                { id: 'caller-id', name: caller, tail_consumers: [] }
              ],
              { page: 1, count: 2, total_count: 3 }
            )
          : json([{ id: 'tail-id', name: tail, tail_consumers: [{ name: TARGET }] }], {
              page: 2,
              count: 1,
              total_count: 3
            })
      }),
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/workers/${caller}/versions/${VERSION}`,
        () =>
          json({
            id: VERSION,
            number: 1,
            created_on: CREATED,
            urls: [],
            bindings: [
              { type: 'service', name: 'MATCH', service: TARGET },
              { type: 'service', name: 'UNRELATED', service: 'another-worker' }
            ]
          })
      )
    )

    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)

    expect(pages).toEqual(['1', '2'])
    expect(
      diagram.relationships.filter((edge) => 'direction' in edge && edge.direction === 'incoming')
    ).toEqual([
      {
        kind: 'serviceBinding',
        direction: 'incoming',
        endpoint: { kind: 'worker', name: caller },
        bindingName: 'MATCH'
      },
      { kind: 'tail', direction: 'incoming', endpoint: { kind: 'worker', name: tail } }
    ])
    expect(diagram.coverage.incomingServices).toEqual({ state: 'complete', reads: 4 })
    expect(diagram.coverage.incomingTails).toEqual({ state: 'complete', reads: 2 })
    expect(requests.map(({ url }) => new URL(url).pathname)).not.toContain(
      `/client/v4/accounts/${ACCOUNT}/workers/scripts`
    )
    expect(
      requests.map(({ url }) => new URL(url).pathname).filter((path) => path.endsWith('/settings'))
    ).toEqual([`/client/v4/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`])
    expect(requests.some(({ url }) => url.includes(`/workers/scripts/${tail}/`))).toBe(false)
  })

  it('keeps incoming tails complete when a listed caller has no matching deployed binding', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/workers`, () =>
        json(
          [
            {
              name: TARGET,
              references: { workers: [{ name: 'synthetic-caller' }] },
              tail_consumers: []
            },
            { name: 'synthetic-caller', tail_consumers: [] }
          ],
          { page: 1, count: 2, total_count: 2 }
        )
      )
    )

    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)

    expect(diagram.coverage.incomingServices).toEqual({
      state: 'partial',
      reads: 3,
      reasons: ['unprovenEnumeration']
    })
    expect(diagram.coverage.incomingTails).toEqual({ state: 'complete', reads: 1 })
    expect(
      diagram.relationships.filter((edge) => 'direction' in edge && edge.direction === 'incoming')
    ).toEqual([])
  })

  it('falls back to the bounded scan when the Worker list lacks service references', async () => {
    const settingsNames: string[] = []
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/workers`, () =>
        json([{ name: TARGET, tail_consumers: [] }], { page: 1, count: 1, total_count: 1 })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () =>
        json([{ id: TARGET }, { id: 'synthetic-caller' }], { ...page, total_count: 2 })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/:script/settings`, ({ params }) => {
        settingsNames.push(String(params.script))
        return json(
          params.script === TARGET
            ? root
            : {
                bindings: [
                  { type: 'service', name: 'FIRST', service: TARGET, entrypoint: 'Handler' },
                  { type: 'service', name: 'SECOND', service: TARGET },
                  { type: 'service', name: 'OTHER', service: 'not-a-target' }
                ],
                tail_consumers: [{ service: TARGET }]
              }
        )
      }),
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/workers/synthetic-caller/versions/${VERSION}`,
        () =>
          json({
            id: VERSION,
            number: 1,
            created_on: CREATED,
            urls: [],
            bindings: [
              { type: 'service', name: 'FIRST', service: TARGET, entrypoint: 'Handler' },
              { type: 'service', name: 'SECOND', service: TARGET },
              { type: 'service', name: 'OTHER', service: 'not-a-target' }
            ]
          })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/queues`, () =>
        json(
          [
            {
              queue_id: 'synthetic-queue',
              consumers_total_count: 1,
              consumers: [
                { type: 'worker', script_name: TARGET, settings: { password: 'never-export' } }
              ]
            }
          ],
          { ...page, total_count: 1 }
        )
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/domains`, () =>
        json([{ service: TARGET, hostname: 'synthetic.example', enabled: false }], {
          ...page,
          total_count: 1
        })
      )
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.relationships).toEqual(
      expect.arrayContaining([
        {
          kind: 'serviceBinding',
          direction: 'incoming',
          endpoint: { kind: 'worker', name: 'synthetic-caller' },
          bindingName: 'FIRST',
          entrypoint: 'Handler'
        },
        {
          kind: 'serviceBinding',
          direction: 'incoming',
          endpoint: { kind: 'worker', name: 'synthetic-caller' },
          bindingName: 'SECOND'
        },
        {
          kind: 'tail',
          direction: 'incoming',
          endpoint: { kind: 'worker', name: 'synthetic-caller' }
        },
        {
          kind: 'queue',
          direction: 'incoming',
          endpoint: { kind: 'queue', id: 'synthetic-queue' }
        },
        {
          kind: 'customDomain',
          endpoint: { kind: 'customDomain', hostname: 'synthetic.example' },
          enabled: false
        }
      ])
    )
    expect(diagram.relationships).toHaveLength(6)
    expect(settingsNames).toEqual([TARGET, 'synthetic-caller'])
    expect(diagram.coverage.incomingServices).toEqual({ state: 'complete', reads: 5 })
    expect(JSON.stringify(diagram)).not.toMatch(/never-export|not-a-target/)
  })

  it('projects namespace-only Durable Objects and isolates invalid items from later services and tails', async () => {
    configured({
      bindings: [
        { type: 'durable_object_namespace', name: 'STATE', namespace_id: 'namespace-only' },
        {
          type: 'durable_object_namespace',
          name: 'FIRST',
          namespace_id: 'namespace-first',
          class_name: 'SameClass'
        },
        {
          type: 'durable_object_namespace',
          name: 'SECOND',
          namespace_id: 'namespace-second',
          class_name: 'SameClass'
        },
        { type: 'durable_object_namespace', name: 'LOCAL' },
        { type: 'durable_object_namespace', name: 'INVALID', namespace_id: 123 },
        { type: 'service', name: 'BROKEN' },
        null,
        { type: 'service', name: 'API', service: 'synthetic-destination' }
      ],
      tail_consumers: [{ service: 123 }, { service: 'synthetic-tail' }]
    })
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.relationships).toEqual(
      expect.arrayContaining([
        {
          kind: 'resourceBinding',
          bindingName: 'STATE',
          endpoint: { kind: 'resource', resourceType: 'durableObject', id: 'namespace-only' }
        },
        {
          kind: 'resourceBinding',
          bindingName: 'FIRST',
          endpoint: {
            kind: 'resource',
            resourceType: 'durableObject',
            id: 'namespace-first',
            className: 'SameClass'
          }
        },
        {
          kind: 'resourceBinding',
          bindingName: 'SECOND',
          endpoint: {
            kind: 'resource',
            resourceType: 'durableObject',
            id: 'namespace-second',
            className: 'SameClass'
          }
        },
        {
          kind: 'resourceBinding',
          bindingName: 'LOCAL',
          endpoint: { kind: 'resource', resourceType: 'durableObject' }
        },
        {
          kind: 'serviceBinding',
          direction: 'outgoing',
          bindingName: 'API',
          endpoint: { kind: 'worker', name: 'synthetic-destination' }
        },
        {
          kind: 'tail',
          direction: 'outgoing',
          endpoint: { kind: 'worker', name: 'synthetic-tail' }
        }
      ])
    )
    expect(diagram.coverage.resourceBindings).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['readFailure']
    })
    expect(diagram.coverage.deployedBindings).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['readFailure']
    })
    expect(JSON.stringify(diagram)).not.toMatch(/INVALID|BROKEN/)
  })

  it('does not mark outgoing service coverage complete after a malformed service binding', async () => {
    configured({
      bindings: [
        { type: 'service', name: 'BROKEN' },
        { type: 'service', name: 'API', service: 'synthetic-destination' }
      ],
      tail_consumers: []
    })
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.coverage.deployedBindings).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['readFailure']
    })
    expect(diagram.relationships.filter((edge) => edge.kind === 'serviceBinding')).toEqual([
      {
        kind: 'serviceBinding',
        direction: 'outgoing',
        bindingName: 'API',
        endpoint: { kind: 'worker', name: 'synthetic-destination' }
      }
    ])
  })

  it('uses one actual queue identity for producers and consumers', async () => {
    configured({
      bindings: [{ type: 'queue', name: 'JOBS', queue_name: 'jobs' }],
      tail_consumers: []
    })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/queues`, () =>
        json(
          [
            {
              queue_id: 'queue-123',
              queue_name: 'jobs',
              consumers_total_count: 1,
              consumers: [{ type: 'worker', script_name: TARGET }]
            }
          ],
          { ...page, total_count: 1 }
        )
      )
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.relationships.filter((edge) => edge.kind === 'queue')).toEqual([
      {
        kind: 'queue',
        direction: 'incoming',
        endpoint: { kind: 'queue', id: 'queue-123', name: 'jobs' }
      },
      {
        kind: 'queue',
        direction: 'outgoing',
        bindingName: 'JOBS',
        endpoint: { kind: 'queue', id: 'queue-123', name: 'jobs' }
      }
    ])
    expect(diagram.coverage.queues).toEqual({ state: 'complete', reads: 1 })
  })

  it.each(['missing', 'ambiguous', 'denied'])(
    'does not invent queue IDs when producer identity is %s',
    async (kind) => {
      configured({
        bindings: [{ type: 'queue', name: 'JOBS', queue_name: 'jobs' }],
        tail_consumers: []
      })
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/queues`, () =>
          kind === 'denied'
            ? new HttpResponse('private-denial', { status: 403 })
            : json(
                kind === 'missing'
                  ? []
                  : [
                      {
                        queue_id: 'queue-first',
                        queue_name: 'jobs',
                        consumers_total_count: 0,
                        consumers: []
                      },
                      {
                        queue_id: 'queue-second',
                        queue_name: 'jobs',
                        consumers_total_count: 0,
                        consumers: []
                      }
                    ],
                { ...page, total_count: kind === 'missing' ? 0 : 2 }
              )
        )
      )
      const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
      expect(diagram.relationships.filter((edge) => edge.kind === 'queue')).toEqual([])
      expect(diagram.coverage.queues).toMatchObject({
        state: 'partial',
        reasons: [kind === 'denied' ? 'readFailure' : 'unprovenEnumeration']
      })
      expect(JSON.stringify(diagram)).not.toContain('private-denial')
    }
  )

  it.each(['..', '.'])(
    'never lets script selection %s escape the fixed settings path',
    async (script_name) => {
      const result = (await call(TOKEN, { ...input, script_name })).result!
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
      expect(requests).toEqual([])
    }
  )

  it('counts a read retried after a short 429 once: reads, not requests', async () => {
    // sandmich's review: reads.attempts claimed to count requests but counted reads, so it is gone.
    const baseline = WorkerDiagramSchema.parse((await call()).result!.structuredContent)
    let subdomains = 0
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/subdomain`, () =>
        ++subdomains === 1
          ? new HttpResponse('rate limited', { status: 429, headers: { 'retry-after': '0' } })
          : json({ subdomain: 'synthetic-account' })
      )
    )
    const retried = WorkerDiagramSchema.parse((await call()).result!.structuredContent)
    expect(subdomains).toBe(2)
    expect(retried.reads).toEqual(baseline.reads)
  })

  it.each([DIRECT_URL, MCP_URL])('rejects an account mismatch before reads at %s', async (url) => {
    expect((await call(TOKEN, { ...input, account_id: OTHER }, '', url)).result).toMatchObject({
      isError: true
    })
    expect(requests).toEqual([])
  })

  it.each([403, 404, 429, 500])(
    'requires a readable root and does not retry HTTP %i when Cloudflare asks for a long wait',
    async (status) => {
      let roots = 0
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () => {
          roots++
          // A wait longer than a retry holds for, so the one answer is the last.
          return HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), {
            status,
            headers: status === 429 ? { 'retry-after': '30' } : {}
          })
        })
      )
      const result = (await call()).result!
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('secret-error-body')
      expect(roots).toBe(1)
      if (status === 429) {
        // The run ends and says how long Cloudflare asks to wait.
        expect(JSON.stringify(result)).toContain('asks to wait 30 seconds')
      }
      // A missing Worker reads the account's Worker names once, to suggest the closest.
      expect(
        requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)
      ).toEqual(status === 404 ? [`GET /client/v4/accounts/${ACCOUNT}/workers/scripts`] : [])
    }
  )

  it.each(
    (
      [
        ['empty', ''],
        ['HTML with blank lines', '<html>\n\n<p>secret-tail-1</p>\n\n<p>secret-tail-2</p></html>']
      ] as const
    ).flatMap(([kind, body]) => [[429, kind, body] as const, [403, kind, body] as const])
  )(
    "keeps the explanation and leaves out a root HTTP %i's %s body",
    async (status, _kind, body) => {
      // sandmich's review: splitting the joined text dropped the hint for an empty body and kept
      // an HTML body's later paragraphs.
      const token =
        status === 403
          ? await connectWithOAuth(['user:read', 'account:read', 'zone.read'], {
              id: ACCOUNT,
              name: 'Synthetic'
            })
          : TOKEN
      server.use(
        http.get(
          `${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`,
          () =>
            new HttpResponse(body, {
              status,
              headers: {
                'content-type': 'text/html',
                ...(status === 429 ? { 'retry-after': '30' } : {})
              }
            })
        )
      )
      const result = (await call(token, input, '&scopeChallenge=tool')).result!
      const [content] = result.content ?? []
      const message = content?.type === 'text' ? content.text : ''
      expect(result.isError).toBe(true)
      expect(message).toMatch(/^Cloudflare API error: GET \S+ returned HTTP \d+\./)
      expect(message).toContain(status === 429 ? 'asks to wait 30 seconds' : 'workers-scripts.read')
      expect(message).not.toMatch(/secret-tail|<html>|<p>/)
      if (status === 403) {
        expect(result._meta?.['mcp/www_authenticate']).toEqual([
          expect.stringContaining('insufficient_scope')
        ])
      }
    }
  )

  it.each([DIRECT_URL, MCP_URL])(
    'rejects mismatched user account proof before settings at %s',
    async (url) => {
      const token = await connectWithOAuth(
        ['user:read', 'account:read', 'workers-scripts.read', 'zone.read'],
        {
          id: ACCOUNT,
          name: 'Synthetic'
        }
      )
      server.use(http.get(`${API_BASE}/accounts/${ACCOUNT}`, () => json({ id: OTHER })))
      const result = (await call(token, input, '', url)).result!
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
      expect(requests).toEqual([])
    }
  )

  it('keeps direct-token optional denials as coverage without exposing the response', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/domains`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), { status: 403 })
      )
    )
    const result = (await call()).result!
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    expect(diagram.coverage.customDomains).toEqual({ state: 'denied', reads: 1 })
    expect(diagram.coverage.incomingServices.state).toBe('complete')
    expect(JSON.stringify(result)).not.toContain('secret-error-body')
  })

  it.each([DIRECT_URL, MCP_URL])(
    'names the scope an OAuth connection lacks for a refused optional read at %s',
    async (url) => {
      const token = await connectWithOAuth(
        ['user:read', 'account:read', 'workers-scripts.read', 'zone.read'],
        { id: ACCOUNT, name: 'Synthetic' }
      )
      configured({ bindings: [{ type: 'd1', name: 'DB', database_id: 'synthetic-d1' }] })
      const refused = () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), {
          status: 403
        })
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/d1/database`, refused),
        // Custom domains accept workers-scripts.read, which the connection holds: a role refusal.
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/domains`, refused)
      )
      const result = (await call(token, input, '', url)).result!
      const diagram = WorkerDiagramSchema.parse(result.structuredContent)
      // Sam's review: a refused category says what to grant, since only root reads step up.
      expect(diagram.coverage.d1Names).toEqual({ state: 'denied', reads: 1, scope: 'd1.read' })
      expect(diagram.coverage.customDomains).toEqual({ state: 'denied', reads: 1 })
      expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('secret-error-body')
    }
  )

  it.each([401, 403])(
    'keeps a bounded non-JSON direct-token HTTP %i denial safe',
    async (status) => {
      server.use(
        http.get(
          `${API_BASE}/accounts/${ACCOUNT}/workers/domains`,
          () =>
            new HttpResponse('private-denial', {
              status,
              headers: { 'content-type': 'text/plain' }
            })
        )
      )
      const result = (await call()).result!
      const diagram = WorkerDiagramSchema.parse(result.structuredContent)
      expect(diagram.coverage.customDomains).toEqual({ state: 'denied', reads: 1 })
      expect(JSON.stringify(result)).not.toContain('private-denial')
      expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
    }
  )

  it('rejects a malformed successful optional response without inventing a challenge', async () => {
    server.use(
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/domains`,
        () =>
          new HttpResponse('private-malformed-success', {
            headers: { 'content-type': 'application/json' }
          })
      )
    )
    const result = (await call()).result!
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    expect(diagram.coverage.customDomains).toEqual({ state: 'failed', reads: 1 })
    expect(diagram.coverage.incomingServices.state).toBe('complete')
    expect(JSON.stringify(result)).not.toContain('private-malformed-success')
    expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
  })

  it.each(
    (
      [
        ['http', 'json', 403],
        ['tool', 'json', 403],
        ['http', 'plain', 403],
        ['tool', 'plain', 403],
        ['http', 'plain', 401],
        ['tool', 'plain', 401],
        ['http', 'overflow', 403],
        ['tool', 'overflow', 403],
        ['http', 'declared-overflow', 403],
        ['tool', 'declared-overflow', 403]
      ] as const
    ).flatMap(([delivery, bodyKind, status]) =>
      [DIRECT_URL, MCP_URL].map((url) => [delivery, bodyKind, status, url] as const)
    )
  )(
    'keeps the map when a late secondary read is refused (%s %s HTTP %i) at %s',
    async (delivery, bodyKind, status, url) => {
      const token = await connectWithOAuth(
        ['user:read', 'account:read', 'workers-scripts.read', 'zone.read'],
        {
          id: ACCOUNT,
          name: 'Synthetic'
        }
      )
      server.use(
        http.get(`${API_BASE}/zones`, () =>
          json([{ id: 'synthetic-owned-zone', account: { id: ACCOUNT } }], {
            ...page,
            total_count: 1
          })
        ),
        http.get(`${API_BASE}/zones/synthetic-owned-zone/workers/routes`, () => {
          if (bodyKind === 'json')
            return HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), {
              status
            })
          if (bodyKind === 'overflow')
            return new HttpResponse(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('secret-error-body'))
                  controller.enqueue(new Uint8Array(1_048_576).fill(65))
                  controller.close()
                }
              }),
              { status, headers: { 'content-type': 'text/plain' } }
            )
          return new HttpResponse('secret-error-body', {
            status,
            headers: {
              'content-type': 'text/plain',
              ...(bodyKind === 'declared-overflow' ? { 'content-length': '1048577' } : {})
            }
          })
        })
      )
      const response = await exports.default.fetch(
        new Request(
          url + `${url.includes('?') ? '&' : '?'}scopeChallenge=${delivery}`,
          mcpToolCallRequest(token, 'workers_diagram', input)
        )
      )
      // Only a root read steps up (sandmich's review): a refused route list is the routes
      // category's denial, and the rest of the map still reaches the client.
      expect(response.status).toBe(200)
      expect(response.headers.get('WWW-Authenticate')).toBeNull()
      const result = (await parseMcpResult(response)).result!
      expect(result._meta?.['mcp/www_authenticate']).toBeUndefined()
      const diagram = WorkerDiagramSchema.parse(result.structuredContent)
      // The zone list was read, so a refused zone leaves routes partial, not denied.
      expect(diagram.coverage.routes).toEqual({
        state: 'partial',
        reads: 2,
        reasons: ['readFailure']
      })
      expect(diagram.coverage.workerSettings.state).toBe('complete')
      expect(JSON.stringify(result)).not.toContain('secret-error-body')
    }
  )

  it.each(
    (['http', 'tool'] as const).flatMap((delivery) =>
      [DIRECT_URL, MCP_URL].map((url) => [delivery, url] as const)
    )
  )(
    'steps up when the root settings read is refused for a scope (%s) at %s',
    async (delivery, url) => {
      const token = await connectWithOAuth(['user:read', 'account:read'], {
        id: ACCOUNT,
        name: 'Synthetic'
      })
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}`, () => json({ id: ACCOUNT })),
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
          HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), {
            status: 403
          })
        )
      )
      const response = await exports.default.fetch(
        new Request(
          url + `${url.includes('?') ? '&' : '?'}scopeChallenge=${delivery}`,
          mcpToolCallRequest(token, 'workers_diagram', input)
        )
      )
      if (delivery === 'http') {
        expect(response.status).toBe(403)
        expect(response.headers.get('WWW-Authenticate')).toContain('insufficient_scope')
        expect(await response.text()).not.toContain('secret-error-body')
      } else {
        const result = (await parseMcpResult(response)).result!
        expect(result.isError).toBe(true)
        expect(result._meta?.['mcp/www_authenticate']).toEqual([
          expect.stringContaining('insufficient_scope')
        ])
        expect(result.structuredContent).toBeUndefined()
        expect(JSON.stringify(result)).not.toContain('secret-error-body')
      }
    }
  )

  it('never follows a redirect or forwards credentials to its target', async () => {
    server.use(
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`,
        () =>
          new HttpResponse(null, {
            status: 302,
            headers: { location: 'https://example.com/secret' }
          })
      )
    )
    expect((await call()).result).toMatchObject({ isError: true })
    expect(requests).toEqual([])
  })

  it('keeps an owned route-zone denial unknown while retaining readable zones and bindings', async () => {
    configured({
      bindings: [{ type: 'service', name: 'API', service: 'backend' }],
      tail_consumers: []
    })
    const routeReads: string[] = []
    server.use(
      http.get(`${API_BASE}/zones`, () =>
        json(
          [
            { id: 'zone-denied', account: { id: ACCOUNT } },
            { id: 'zone-readable', account: { id: ACCOUNT } }
          ],
          { ...page, total_count: 2 }
        )
      ),
      http.get(`${API_BASE}/zones/:zone/workers/routes`, ({ params }) => {
        routeReads.push(String(params.zone))
        return params.zone === 'zone-denied'
          ? new HttpResponse('private-route-denial', { status: 403 })
          : json([{ id: 'route-readable', pattern: 'readable.example.test/*', script: TARGET }], {
              ...page,
              total_count: 1
            })
      })
    )
    const result = (await call()).result!
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    // Zone routes are read in parallel, so only the set of zones read is fixed.
    expect([...routeReads].sort()).toEqual(['zone-denied', 'zone-readable'])
    expect(diagram.relationships.filter((edge) => edge.kind === 'route')).toEqual([
      {
        kind: 'route',
        endpoint: { kind: 'route', pattern: 'readable.example.test/*', zoneId: 'zone-readable' }
      }
    ])
    expect(diagram.relationships).toContainEqual({
      kind: 'serviceBinding',
      direction: 'outgoing',
      bindingName: 'API',
      endpoint: { kind: 'worker', name: 'backend' }
    })
    expect(diagram.coverage.routes).toEqual({
      state: 'partial',
      reads: 3,
      reasons: ['readFailure']
    })
    expect(JSON.stringify(result)).not.toContain('private-route-denial')
  })

  it('reports a second page of Workers as incomplete without inventing reverse relationships', async () => {
    const pages: string[] = []
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, ({ request }) => {
        pages.push(new URL(request.url).searchParams.get('page') ?? 'default')
        return json([{ id: TARGET }], { page: 1, total_pages: 2, total_count: 2 })
      })
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(pages).toEqual(['default'])
    expect(diagram.worker.name).toBe('synthetic-worker')
    expect(diagram.coverage.incomingServices).toEqual({
      state: 'partial',
      reads: 2,
      reasons: ['unsupportedPagination', 'unprovenEnumeration']
    })
    expect(diagram.coverage.incomingTails).toEqual({
      state: 'partial',
      reads: 2,
      reasons: ['unsupportedPagination', 'unprovenEnumeration']
    })
    expect(
      diagram.relationships.filter((edge) => 'direction' in edge && edge.direction === 'incoming')
    ).toEqual([])
  })

  it('does not infer pagination completion or zone ownership', async () => {
    server.use(
      http.get(`${API_BASE}/zones`, () =>
        json([
          { id: 'synthetic-no-owner' },
          { id: 'synthetic-wrong-owner', account: { id: OTHER } }
        ])
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () => json([])),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/queues`, () =>
        json([{ queue_id: 'synthetic-queue' }])
      )
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    for (const key of ['routes', 'incomingServices', 'incomingTails', 'queues'] as const)
      expect(diagram.coverage[key]).toMatchObject({
        state: 'partial',
        reasons: ['unprovenEnumeration']
      })
    expect(requests.some((request) => request.url.includes('/workers/routes'))).toBe(false)
  })

  it.each(
    ['legacy', 'modern'].flatMap((era) => [DIRECT_URL, MCP_URL].map((url) => [era, url] as const))
  )(
    'stops collection when the %s HTTP Worker handler request is cancelled at %s',
    async (era, url) => {
      const controller = new AbortController()
      let interruptedReads = 0
      let upstreamAborted = false
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/subdomain`, ({ request }) => {
          interruptedReads++
          request.signal.addEventListener(
            'abort',
            () => {
              upstreamAborted = true
            },
            { once: true }
          )
          controller.abort()
          return json({ subdomain: 'synthetic-account' })
        })
      )
      const original =
        era === 'legacy'
          ? new Request(url, mcpToolCallRequest(TOKEN, 'workers_diagram', input))
          : modernMcpRequest(
              TOKEN,
              'tools/call',
              { name: 'workers_diagram', arguments: input },
              { url }
            )
      const ctx = createExecutionContext()
      // Exported Worker RPC fetch does not preserve this caller-owned Request signal.
      const response = await worker.fetch!(
        new Request(original, { signal: controller.signal }),
        env,
        ctx
      )
      await waitOnExecutionContext(ctx)
      if (era === 'modern') {
        expect(response.status).toBe(499)
        expect(await response.text()).toBe('')
      } else {
        const result = await parseMcpResult(response)
        expect(result.result?.structuredContent).toBeUndefined()
        expect(result.result).toMatchObject({
          isError: true,
          content: [{ type: 'text', text: 'Worker diagram collection cancelled.' }]
        })
      }
      expect(controller.signal.aborted).toBe(true)
      expect(interruptedReads).toBe(1)
      expect(upstreamAborted).toBe(true)
      expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
        `/client/v4/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`,
        `/client/v4/accounts/${ACCOUNT}/workers/scripts/${TARGET}/deployments`,
        `/client/v4/accounts/${ACCOUNT}/workers/workers/${TARGET}/versions/${VERSION}`
      ])
    }
  )

  it.each(['declared-size', 'invalid-json'])(
    'rejects %s before any later collection reads',
    async (kind) => {
      server.use(
        http.get(
          `${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`,
          () =>
            new HttpResponse('invalid-json', {
              headers: {
                'content-type': 'application/json',
                ...(kind === 'declared-size' ? { 'content-length': '1048577' } : {})
              }
            })
        )
      )
      const result = (await call()).result!
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('invalid-json')
      expect(requests).toEqual([])
    }
  )

  it('rejects oversized streamed bodies even without Content-Length', async () => {
    server.use(
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`,
        () =>
          new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"result":"'))
                controller.enqueue(new Uint8Array(1_048_576).fill(65))
                controller.close()
              }
            }),
            { headers: { 'Content-Type': 'application/json' } }
          )
      )
    )
    const result = (await call()).result!
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toBeUndefined()
    expect(requests).toEqual([])
  })

  it('bounds reverse deployed scans by the shared attempt budget before the 32-Worker cap', async () => {
    const names: string[] = []
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () =>
        json(
          Array.from({ length: 40 }, (_, index) => ({ id: `synthetic-caller-${index}` })),
          { ...page, total_count: 40 }
        )
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/:script/settings`, ({ params }) => {
        names.push(String(params.script))
        return json(root)
      })
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(names).toHaveLength(14)
    expect(names.filter((name) => name === TARGET)).toHaveLength(1)
    expect(diagram.reads).toEqual({ operations: 48 })
    expect(diagram.coverage.incomingServices).toMatchObject({
      state: 'partial',
      reasons: ['budget']
    })
  })

  it('reads routes for at most ten owned zones', async () => {
    server.use(
      http.get(`${API_BASE}/zones`, () =>
        json(
          Array.from({ length: 11 }, (_, index) => ({
            id: `synthetic-zone-${index}`,
            account: { id: ACCOUNT }
          })),
          { ...page, total_count: 11 }
        )
      )
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(requests.filter((request) => request.url.includes('/workers/routes'))).toHaveLength(10)
    expect(diagram.coverage.routes).toMatchObject({ state: 'partial', reasons: ['rowLimit'] })
  })

  it('reads at most five zone pages and reports pageLimit', async () => {
    server.use(
      http.get(`${API_BASE}/zones`, ({ request }) => {
        const number = Number(new URL(request.url).searchParams.get('page'))
        requests.push(request)
        return json([{ id: `synthetic-zone-${number}`, account: { id: ACCOUNT } }], {
          page: number,
          total_pages: 6,
          total_count: 6
        })
      })
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(
      requests.filter((request) => new URL(request.url).pathname === '/client/v4/zones')
    ).toHaveLength(5)
    expect(diagram.coverage.routes).toMatchObject({ state: 'partial', reasons: ['pageLimit'] })
  })

  it('calls a direct token’s empty zone list unproven, since Cloudflare filters it silently', async () => {
    server.use(http.get(`${API_BASE}/zones`, () => json([], { ...page, total_count: 0 })))
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.coverage.routes).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['unprovenEnumeration']
    })
  })

  it('rejects contradictory zone pagination rather than claiming complete routes', async () => {
    server.use(http.get(`${API_BASE}/zones`, () => json([], { ...page, page: 2 })))
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.coverage.routes).toEqual({ state: 'failed', reads: 1 })
    expect(requests.some((request) => request.url.includes('/workers/routes'))).toBe(false)
  })

  it('bounds total fetch attempts and reverse settings while retaining honest coverage', async () => {
    let settings = 0
    const allRequests: string[] = []
    server.use(
      http.all(`${API_BASE}/*`, ({ request }) => {
        allRequests.push(request.url)
        const url = new URL(request.url)
        if (url.pathname.endsWith('/settings')) settings++
        if (url.pathname === `/client/v4/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`)
          return json({ bindings: [], tail_consumers: [{ service: 'audit' }] })
        if (url.pathname.includes('/versions/'))
          return json({
            id: VERSION,
            number: 1,
            created_on: CREATED,
            bindings: [{ type: 'service', name: 'API', service: 'backend' }],
            urls: []
          })
        if (url.pathname === '/client/v4/zones') {
          const number = Number(url.searchParams.get('page'))
          return json(
            [1, 2].map((index) => ({
              id: `synthetic-zone-${number}-${index}`,
              account: { id: ACCOUNT }
            })),
            { page: number, total_pages: 5, total_count: 10 }
          )
        }
        if (url.pathname.endsWith('/workers/scripts'))
          return json(
            Array.from({ length: 40 }, (_, index) => ({
              id: `synthetic-caller-${String(index).padStart(2, '0')}`
            })),
            { ...page, total_count: 40 }
          )
        return syntheticResponse(request)
      })
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.reads).toEqual({ operations: 48 })
    expect(diagram.worker.name).toBe('synthetic-worker')
    expect(diagram.relationships).toContainEqual({
      kind: 'tail',
      direction: 'outgoing',
      endpoint: { kind: 'worker', name: 'audit' }
    })
    expect(diagram.relationships).toContainEqual({
      kind: 'serviceBinding',
      direction: 'outgoing',
      bindingName: 'API',
      endpoint: { kind: 'worker', name: 'backend' }
    })
    expect(allRequests).toHaveLength(48)
    expect(settings).toBeLessThanOrEqual(33)
    expect(diagram.coverage.incomingServices).toMatchObject({
      state: 'partial',
      reasons: ['budget']
    })
  })

  it('never emits more than 200 relationships or starts later reads after the edge cap', async () => {
    let versions = 0
    server.use(
      http.get(
        `${API_BASE}/accounts/${ACCOUNT}/workers/workers/${TARGET}/versions/${VERSION}`,
        () => {
          versions++
          return json({
            id: VERSION,
            created_on: CREATED,
            number: 1,
            urls: [],
            bindings: Array.from({ length: 201 }, (_, index) => ({
              type: 'service',
              name: `SERVICE_${index}`,
              service: `synthetic-${index}`
            }))
          })
        }
      )
    )
    const diagram = WorkerDiagramSchema.parse((await call()).result?.structuredContent)
    expect(diagram.relationships).toHaveLength(200)
    expect(diagram.coverage.resourceBindings).toMatchObject({
      state: 'partial',
      reasons: ['budget']
    })
    expect(versions).toBe(1)
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      `/client/v4/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`,
      `/client/v4/accounts/${ACCOUNT}/workers/scripts/${TARGET}/deployments`
    ])
  })
})

describe('diagram read boundary with the real Forge planner', () => {
  it('honors client cancellation before planning and makes no requests', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await boundary(controller.signal)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toBeUndefined()
    expect(requests).toEqual([])
  })

  it('returns cancellation, not a partial graph, when cancelled after the root', async () => {
    const controller = new AbortController()
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () => {
        controller.abort()
        return json(root)
      })
    )
    const result = await boundary(controller.signal)
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Worker diagram collection cancelled.' }]
    })
    expect(result.structuredContent).toBeUndefined()
    expect(requests).toEqual([])
  })

  it('returns explicit partial coverage when the deadline follows a valid root', async () => {
    const now = Date.now()
    let clock = now
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/subdomain`, () => {
        clock = now + 45_001
        return json({ subdomain: 'synthetic-account' })
      })
    )
    const result = await boundary()
    const diagram = WorkerDiagramSchema.parse(result.structuredContent)
    expect(diagram.coverage.workersDev).toEqual({
      state: 'partial',
      reads: 1,
      reasons: ['deadline']
    })
    expect(diagram.coverage.customDomains).toEqual({
      state: 'notAttempted',
      reads: 0,
      reason: 'deadline'
    })
    expect(diagram.reads).toEqual({ operations: 4 })
    expect(requests).toHaveLength(3)
  })

  it('stops before the next fetch after the 45-second deadline', async () => {
    const now = Date.now()
    let clock = now
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () => {
        clock = now + 45_001
        return json(root)
      })
    )
    const result = await boundary()
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toBeUndefined()
    expect(requests).toEqual([])
  })
})

describe('a Worker name found in none of the sign-in’s accounts', () => {
  it('suggests the closest names across those accounts', async () => {
    const second = '00000000000000000000000000000002'
    server.use(
      http.get(`${API_BASE}/accounts/:account/workers/scripts/:name/settings`, () =>
        HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
          status: 404
        })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () =>
        json([{ id: 'companion-poke-demo' }])
      ),
      http.get(`${API_BASE}/accounts/${second}/workers/scripts`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )

    const result = await collectWorkerDiagram(
      { script_name: 'companoin-poke-demo' },
      {
        props: {
          type: 'user_token',
          accessToken: TOKEN,
          user: { id: 'synthetic-user', email: 'synthetic@example.com' },
          accounts: [
            { id: ACCOUNT, name: 'One' },
            { id: second, name: 'Two' }
          ]
        },
        connection: { kind: 'direct' },
        scopeChallenge: new ScopeChallenge(undefined),
        signal: new AbortController().signal
      }
    )

    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'No Worker with that name was found in the 2 accounts this sign-in can read. Did you mean "companion-poke-demo"? Otherwise check the Worker name. If the Worker is in another account, this sign-in needs access to that account.'
        }
      ]
    })
  })
})

describe('the scope a denied category names', () => {
  // sandmich's review: a scope the contract can't carry is dropped by missingScope, so it costs
  // a hint, not the diagram. Every scope that can be named today fits.
  it('fits every OAuth scope the catalog has', () => {
    const scopes = [...Object.keys(DERIVED_OAUTH_SCOPES), ...Object.keys(INTERNAL_OAUTH_SCOPES)]
    expect(scopes.length).toBeGreaterThan(100)
    expect(scopes.filter((scope) => !DENIED_SCOPE_PATTERN.test(scope))).toEqual([])
    expect(DENIED_SCOPE_PATTERN.test('Not A Scope')).toBe(false)
  })
})

describe('one deadline for the whole call', () => {
  // Sam's review: the account lookup ran before the 45 s collection deadline started, so a
  // slow call could reach ~55 s, close to the TS SDK's 60 s timeout.
  it('gives a lookup its own cap, cut to what is left of the call', () => {
    const start = 1_000_000
    const deadlineAt = start + DIAGRAM_DEADLINE_MS
    expect(lookupWindow(deadlineAt, start)).toBe(LOOKUP_TIMEOUT_MS)
    expect(lookupWindow(deadlineAt, deadlineAt - 3_000)).toBe(3_000)
    expect(lookupWindow(deadlineAt, deadlineAt + 1)).toBe(0)
  })
})

describe('the Worker names suggested for a misspelt one', () => {
  it('finds a near spelling, a swapped pair and another case, and nothing far away', () => {
    const names = [
      'monetization-gateway-demo-api',
      'companion-poke-demo',
      'companion-poke',
      'storefront',
      'monetization-gateway-demo-api'
    ]

    expect(closestWorkerNames('monetisation-gateway-demo-api', names)).toEqual([
      'monetization-gateway-demo-api'
    ])
    expect(closestWorkerNames('companoin-poke-demo', names)).toEqual(['companion-poke-demo'])
    expect(closestWorkerNames('Storefront', names)).toEqual(['storefront'])
    expect(closestWorkerNames('checkout', names)).toEqual([])
  })

  it('compares only names close in length, and nothing for a name no Worker can have', () => {
    const near = 'a'.repeat(60)
    const names = [
      ...Array.from({ length: WORKER_NAMES_COMPARED_MAX - 2 }, (_, i) => `w${i}`),
      `${near}b`,
      'b'.repeat(63)
    ]
    expect(closestWorkerNames(near, names)).toEqual([`${near}b`])
    expect(closestWorkerNames('a'.repeat(64), ['a'.repeat(63)])).toEqual([])
  })

  it('never computes the distance to a name whose length is further off than the limit', () => {
    // sandmich's review: the matrix costs length², so a name that can't be close is skipped.
    const asked: Array<string> = []
    const counting = (a: string, b: string) => {
      asked.push(b)
      return a === b ? 0 : 99
    }
    // 'checkout' (8): the limit is 2 edits, so only names of 6 to 10 characters are compared.
    closestWorkerNames('checkout', ['chekout', 'checkouts', 'ch', 'checkout-api-gateway'], counting)
    expect(asked).toEqual(['chekout', 'checkouts'])
  })

  it('compares at most 10,000 names for the whole call, however many accounts they came from', () => {
    // sandmich's review: the cap was per account, and up to 30 accounts are read.
    const near = 'a'.repeat(60)
    const filler = Array.from({ length: WORKER_NAMES_COMPARED_MAX }, (_, i) => `w${i}`)
    expect(closestWorkerNames(near, [...filler.slice(1), `${near}b`])).toEqual([`${near}b`])
    expect(closestWorkerNames(near, [...filler, `${near}b`])).toEqual([])
  })
})

describe('finding the account that has the Worker, with account_id left out', () => {
  const USER = { id: 'synthetic-user', email: 'synthetic@example.com' }
  const find = (
    accounts: Array<{ id: string; name: string }>,
    {
      accountCount,
      connection = { kind: 'direct' } as const,
      scopeChallenge = new ScopeChallenge(undefined)
    }: {
      accountCount?: number
      connection?: Parameters<typeof collectWorkerDiagram>[1]['connection']
      scopeChallenge?: ScopeChallenge
    } = {}
  ) =>
    collectWorkerDiagram(
      { script_name: TARGET },
      {
        props: { type: 'user_token', accessToken: TOKEN, user: USER, accounts, accountCount },
        connection,
        scopeChallenge,
        signal: new AbortController().signal
      }
    )
  const text = (result: { content?: Array<{ type: string; text?: string }> }) =>
    result.content?.[0]?.text

  it('says a sign-in that reads no account has none, not that it reads too many', async () => {
    expect(text(await find([]))).toBe(DIAGRAM_ERRORS.noAccounts)
    expect(text(await find([], { accountCount: 250 }))).toBe(DIAGRAM_ERRORS.tooManyAccounts)
  })

  it.each(
    (['http', 'tool'] as const).flatMap((delivery) =>
      [DIRECT_URL, MCP_URL].map((url) => [delivery, url] as const)
    )
  )(
    'steps up a Minimal connection, not "not found", when the probe is refused (%s) at %s',
    async (delivery, url) => {
      const token = await connectWithOAuth(['user:read', 'account:read'], {
        id: ACCOUNT,
        name: 'Synthetic'
      })
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
          HttpResponse.json(cfError([{ code: 10000, message: 'secret-error-body' }]), {
            status: 403
          })
        )
      )
      const response = await exports.default.fetch(
        new Request(
          url + `${url.includes('?') ? '&' : '?'}scopeChallenge=${delivery}`,
          mcpToolCallRequest(token, 'workers_diagram', { script_name: TARGET })
        )
      )
      // sandmich's review: the http delivery (Claude) gets the spec's 403, not a tool error.
      if (delivery === 'http') {
        expect(response.status).toBe(403)
        expect(response.headers.get('WWW-Authenticate')).toMatch(
          /insufficient_scope.*scope="[^"]*workers-scripts\.read/
        )
        expect(await response.text()).not.toMatch(/No Worker with that name|secret-error-body/)
        return
      }
      const result = (await parseMcpResult(response)).result!
      expect(result.isError).toBe(true)
      expect(result._meta?.['mcp/www_authenticate']).toEqual([
        expect.stringContaining('insufficient_scope')
      ])
      expect(JSON.stringify(result)).not.toMatch(/No Worker with that name|secret-error-body/)
    }
  )

  it('suggests nothing from an account listing more than 10,000 Workers', async () => {
    // sandmich's review: one account's list is capped (ScriptNames), so no list can grow the work.
    const near = `${TARGET}x`
    let listed: Array<{ id: string }> = []
    server.use(
      http.get(`${API_BASE}/accounts/:account/workers/scripts/:name/settings`, () =>
        HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
          status: 404
        })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts`, () => json(listed))
    )
    const filler = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `w${i}` }))

    // The near name first, so the call-wide cap on compared names can't be what hides it.
    listed = [{ id: near }, ...filler(9_999)]
    const atCap = text(await find([{ id: ACCOUNT, name: 'One' }]))
    listed = [{ id: near }, ...filler(10_000)]
    const overCap = text(await find([{ id: ACCOUNT, name: 'One' }]))

    expect(atCap).toContain(near)
    expect(overCap).toContain('No Worker with that name')
    expect(overCap).not.toContain(near)
  })

  it('says how long to wait, not "not found", when the probe is rate limited', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/:account/workers/scripts/:name/settings`, () =>
        HttpResponse.json(cfError([{ code: 971, message: 'secret-error-body' }]), {
          status: 429,
          headers: { 'retry-after': '30' }
        })
      )
    )
    const result = await find([{ id: ACCOUNT, name: 'One' }])
    expect(text(result)).toContain('asks to wait 30 seconds')
    expect(JSON.stringify(result)).not.toMatch(/No Worker with that name|secret-error-body/)
  })

  it.each([500, 0])(
    'says the Worker could not be read, not that it is missing, when a probe fails (%i)',
    async (status) => {
      const second = '00000000000000000000000000000002'
      server.use(
        http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/:name/settings`, () =>
          HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
            status: 404
          })
        ),
        http.get(`${API_BASE}/accounts/${second}/workers/scripts/:name/settings`, () =>
          status ? HttpResponse.json(cfError([]), { status }) : HttpResponse.error()
        )
      )
      const result = await find([
        { id: ACCOUNT, name: 'One' },
        { id: second, name: 'Two' }
      ])
      expect(text(result)).toBe(DIAGRAM_ERRORS.rootFailed)
    }
  )

  it('says a direct token was refused, not that the Worker is missing', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/:account/workers/scripts/:name/settings`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    expect(text(await find([{ id: ACCOUNT, name: 'One' }]))).toBe(DIAGRAM_ERRORS.rootDenied)
  })

  it('names one account in the singular when the Worker is in neither', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/:account/workers/scripts/:name/settings`, () =>
        HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
          status: 404
        })
      ),
      http.get(`${API_BASE}/accounts/:account/workers/scripts`, () => json([]))
    )

    expect(text(await find([{ id: ACCOUNT, name: 'One' }]))).toBe(
      'No Worker with that name was found in the account this sign-in can read. Check the Worker name. If the Worker is in another account, this sign-in needs access to that account.'
    )
  })

  // Feedback f7a914cb, reproduced live: a Worker made with POST /workers/workers and never given
  // code is in the list, get and search, but its script settings answer 404 code 10222.
  it('finds a Worker with no versions and says it has nothing to map, not that it is missing', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT}/workers/scripts/${TARGET}/settings`, () =>
        HttpResponse.json(
          cfError([
            {
              code: 10222,
              message:
                'This Worker has no versions, which means this Worker has no content or versioned settings.'
            }
          ]),
          { status: 404 }
        )
      ),
      http.get(`${API_BASE}/accounts/${OTHER}/workers/scripts/${TARGET}/settings`, () =>
        HttpResponse.json(cfError([{ code: 10007, message: 'This Worker does not exist' }]), {
          status: 404
        })
      ),
      http.get(`${API_BASE}/accounts/${ACCOUNT}`, () => json({ id: ACCOUNT }))
    )

    const result = await find([
      { id: ACCOUNT, name: 'One' },
      { id: OTHER, name: 'Two' }
    ])

    expect(text(result)).toBe(DIAGRAM_ERRORS.noVersions(TARGET, ACCOUNT))
    expect(diagramErrorKind(text(result)!)).toBe('noVersions')
  })
})

describe('an account_id the sign-in is not connected to', () => {
  // Feedback 05555438: Cloudflare refuses an account outside the grant with 403, which read as a
  // missing Workers Scripts Read permission.
  const named = (accounts: Array<{ id: string; name: string }>) =>
    collectWorkerDiagram(
      { account_id: OTHER, script_name: TARGET },
      {
        props: {
          type: 'user_token',
          accessToken: TOKEN,
          user: { id: 'synthetic-user', email: 'synthetic@example.com' },
          accounts
        },
        connection: { kind: 'direct' },
        scopeChallenge: new ScopeChallenge(undefined),
        signal: new AbortController().signal
      }
    )
  const text = (result: { content?: Array<{ type: string; text?: string }> }) =>
    result.content?.[0]?.text
  const refused = () =>
    HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), { status: 403 })

  it('says the account is not connected when Cloudflare refuses it', async () => {
    server.use(http.get(`${API_BASE}/accounts/${OTHER}`, refused))

    const result = await named([{ id: ACCOUNT, name: 'One' }])

    expect(text(result)).toBe(DIAGRAM_ERRORS.accountNotConnected(OTHER))
    expect(diagramErrorKind(text(result)!)).toBe('needsAccount')
  })

  it('still names the missing permission for an account the sign-in has', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${OTHER}`, () => json({ id: OTHER })),
      http.get(`${API_BASE}/accounts/${OTHER}/workers/scripts/${TARGET}/settings`, refused)
    )

    const result = await named([{ id: OTHER, name: 'Two' }])

    expect(text(result)).toBe(DIAGRAM_ERRORS.rootDenied)
  })

  it('names the missing permission when the account is answered but the settings are refused', async () => {
    // Cloudflare proved the account is readable (a membership newer than the stored list).
    server.use(
      http.get(`${API_BASE}/accounts/${OTHER}`, () => json({ id: OTHER })),
      http.get(`${API_BASE}/accounts/${OTHER}/workers/scripts/${TARGET}/settings`, refused)
    )

    const result = await named([{ id: ACCOUNT, name: 'One' }])

    expect(text(result)).toBe(DIAGRAM_ERRORS.rootDenied)
  })

  it('trusts Cloudflare, not the stored list, when the account is answered', async () => {
    // The list is the one stored at sign-in; a membership added since is still mapped.
    server.use(http.get(`${API_BASE}/accounts/${OTHER}`, () => json({ id: OTHER })))

    const result = await named([{ id: ACCOUNT, name: 'One' }])

    expect(result.isError).toBeFalsy()
  })
})

describe('the Worker name the tool takes', () => {
  it.each(['.', '..'])('refuses %s, which a path would normalize away', (name) => {
    expect(DiagramInputSchema.safeParse({ script_name: name }).success).toBe(false)
  })

  it.each(['my.worker..v2', '...', '.x', '..x', 'a'])('takes %s', (name) => {
    expect(DiagramInputSchema.safeParse({ script_name: name }).success).toBe(true)
  })
})
