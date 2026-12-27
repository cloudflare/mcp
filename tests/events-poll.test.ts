import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findOperation } from '../src/api-permissions'
import { getPermissionPaths, setSpecArtifacts } from '../src/isolate-cache'
import { isolate } from '../src/lib/isolate'
import { EVENTS_METHOD_NEEDS } from '../src/events/step-up'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { modernMcpRequest } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec } from './helpers/spec'
import { server } from './setup/msw'
import genericCatalog from './fixtures/available-alerts-generic.json'

const accountId = 'a'.repeat(32)
const otherAccountId = 'b'.repeat(32)
const token = 'cfat_events-poll-test-token'
const oauthUpstreamToken = 'upstream-access-token'
const name = 'cloudflare.workers.issue_created'
const pagesName = 'cloudflare.pages.deployment'
const webhookName = 'cloudflare.alert.workers_observability_real_time_issue'
const ISSUES_PATH = `/client/v4/accounts/${accountId}/workers/observability/issues`
const T0 = Date.parse('2026-12-01T00:00:00.000Z')

interface StoredIssue {
  id: string
  service: string
  title: string
  created: number
  type?: string
  members?: Array<unknown>
}
interface PollResult {
  resultType?: string
  events: Array<{
    eventId: string
    name: string
    timestamp: string
    data: Record<string, unknown>
  }>
  cursor: string
  truncated: boolean
  hasMore: boolean
  nextPollMs: number
}
interface RpcResponse<T> {
  result?: T
  error?: { code: number; message: string; data?: Record<string, unknown> }
}

let issues: Array<StoredIssue> = []
let reads: Array<URL> = []
let afterRead: ((page: number) => void) | undefined
let issuesStatus = 200

function issue(id: string, created: number, extra: Partial<StoredIssue> = {}): StoredIssue {
  return {
    id,
    service: 'checkout',
    title: `Issue ${id}`,
    created,
    status: 'active',
    count: 3,
    firstObserved: created,
    lastObserved: created,
    statusUpdated: created,
    updated: created,
    activity: [],
    fingerprint: `fp-${id}`,
    ...extra
  } as StoredIssue
}

/** The API's order: created descending, then id descending. */
function listed() {
  return [...issues].sort((a, b) =>
    a.created === b.created ? (a.id < b.id ? 1 : -1) : b.created - a.created
  )
}

function moveClockTo(time: number) {
  vi.spyOn(Date, 'now').mockReturnValue(time)
}

async function rpc<T = PollResult>(
  method: string,
  params: Record<string, unknown>,
  bearer = token
): Promise<RpcResponse<T>> {
  const response = await exports.default.fetch(modernMcpRequest(bearer, method, params))
  return (await response.json()) as RpcResponse<T>
}

async function poll(params: Record<string, unknown> = {}, service: string | null = 'checkout') {
  const args = service === null ? { account_id: accountId } : { account_id: accountId, service }
  const response = await rpc('events/poll', { name, arguments: args, ...params })
  expect(response.error).toBeUndefined()
  return response.result!
}

/** Bootstrap at `time` and return the cursor. */
async function bootstrap(time = T0, service: string | null = 'checkout') {
  moveClockTo(time)
  return (await poll({ cursor: null }, service)).cursor
}

/** Poll until `hasMore` is false, collecting every event's issue id. */
async function drain(cursor: string, params: Record<string, unknown> = {}) {
  const ids: Array<string> = []
  let truncated = false
  for (let round = 0; round < 50; round++) {
    const result = await poll({ cursor, ...params })
    ids.push(...result.events.map((event) => String(event.data.id)))
    truncated ||= result.truncated
    cursor = result.cursor
    if (!result.hasMore) return { ids, truncated, cursor }
  }
  throw new Error('hasMore never ended')
}

beforeEach(() => {
  isolate.resetAll()
  setSpecArtifacts()
  issues = []
  reads = []
  afterRead = undefined
  issuesStatus = 200
  mockIdentityProbe({ accounts: [{ id: accountId, name: 'Events test' }] })
  server.use(
    http.get(`${API_BASE}/accounts/${accountId}/workers/observability/issues`, ({ request }) => {
      expect([`Bearer ${token}`, `Bearer ${oauthUpstreamToken}`]).toContain(
        request.headers.get('Authorization')
      )
      const url = new URL(request.url)
      reads.push(url)
      if (issuesStatus !== 200) {
        return HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: issuesStatus
        })
      }
      const page = Number(url.searchParams.get('page'))
      const perPage = Number(url.searchParams.get('perPage'))
      const service = url.searchParams.get('service')
      const rows = listed().filter((row) => service === null || row.service === service)
      const result = rows.slice((page - 1) * perPage, page * perPage)
      afterRead?.(page)
      return HttpResponse.json({
        ...cfSuccess(result),
        result_info: {
          page,
          per_page: perPage,
          count: result.length,
          total_count: rows.length,
          total_pages: Math.ceil(rows.length / perPage)
        }
      })
    }),
    http.all(`${API_BASE}/accounts/${accountId}/*`, ({ request }) => {
      throw new Error(`Unexpected ${request.method} ${new URL(request.url).pathname}`)
    })
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

describe('events/poll for cloudflare.workers.issue_created', () => {
  it('bootstraps with one read of the issues list and returns no history', async () => {
    issues = [issue('old', T0 - 1000), issue('same-ms', T0)]
    moveClockTo(T0)
    const result = await poll({ cursor: null, maxAgeMs: 86_400_000 })
    expect(result).toMatchObject({
      resultType: 'complete',
      events: [],
      truncated: false,
      hasMore: false,
      nextPollMs: 60_000
    })
    expect(result.cursor).toEqual(expect.any(String))
    expect(reads.map((url) => `${url.pathname}${url.search}`)).toEqual([
      `${ISSUES_PATH}?order=desc&orderBy=created&perPage=100&page=1&service=checkout`
    ])

    moveClockTo(T0 + 60_000)
    expect((await poll({ cursor: result.cursor })).events).toEqual([])
  })

  it('omits service from the query when polling the whole account', async () => {
    await bootstrap(T0, null)
    expect(reads.map((url) => url.search)).toEqual([
      '?order=desc&orderBy=created&perPage=100&page=1'
    ])
  })

  it('returns issues created since the cursor, oldest first, with minimal data', async () => {
    const cursor = await bootstrap()
    issues = [
      issue('b-issue', T0 + 2000),
      issue('a-issue', T0 + 1000),
      issue('group-1', T0 + 1500, {
        type: 'group',
        members: [{ issueId: 'a-issue', fingerprint: 'fp', title: 't' }]
      }),
      issue('older', T0 - 5)
    ]
    moveClockTo(T0 + 60_000)
    const result = await poll({ cursor })
    expect(result.events).toEqual([
      {
        eventId: `${accountId}:a-issue`,
        name,
        timestamp: new Date(T0 + 1000).toISOString(),
        data: {
          id: 'a-issue',
          service: 'checkout',
          title: 'Issue a-issue',
          created: new Date(T0 + 1000).toISOString()
        }
      },
      {
        eventId: `${accountId}:b-issue`,
        name,
        timestamp: new Date(T0 + 2000).toISOString(),
        data: {
          id: 'b-issue',
          service: 'checkout',
          title: 'Issue b-issue',
          created: new Date(T0 + 2000).toISOString()
        }
      }
    ])
    expect(result).toMatchObject({ truncated: false, hasMore: false, nextPollMs: 60_000 })
    expect((await poll({ cursor: result.cursor })).events).toEqual([])
  })

  it('cuts a batch inside one millisecond and resumes after the last issue it returned', async () => {
    const cursor = await bootstrap()
    issues = ['c', 'a', 'b', 'd'].map((id) => issue(id, T0 + 10))
    moveClockTo(T0 + 60_000)
    const first = await poll({ cursor, maxEvents: 3 })
    expect(first.events.map((event) => event.data.id)).toEqual(['a', 'b', 'c'])
    expect(first.hasMore).toBe(true)
    const second = await poll({ cursor: first.cursor, maxEvents: 3 })
    expect(second.events.map((event) => event.data.id)).toEqual(['d'])
    expect(second.hasMore).toBe(false)
  })

  it('waits for a millisecond to close, so an issue landing in it later is not lost', async () => {
    const cursor = await bootstrap()
    const t = T0 + 100
    issues = [issue('bbb', t)]
    moveClockTo(t)
    const during = await poll({ cursor })
    expect(during).toMatchObject({ events: [], hasMore: false, truncated: false })

    issues.push(issue('aaa', t))
    moveClockTo(t + 20)
    const after = await poll({ cursor: during.cursor })
    expect(after.events.map((event) => event.data.id)).toEqual(['aaa', 'bbb'])
    expect(after.hasMore).toBe(false)
  })

  it('pages through the list and drains it with hasMore', async () => {
    const cursor = await bootstrap()
    issues = Array.from({ length: 250 }, (_, index) => issue(`i${index}`, T0 + 1 + index))
    moveClockTo(T0 + 60_000)
    reads = []
    const first = await poll({ cursor })
    expect(first.events).toHaveLength(100)
    expect(first.hasMore).toBe(true)
    expect(reads.map((url) => url.searchParams.get('page'))).toEqual(['1', '2', '3'])
    const rest = await drain(first.cursor)
    const ids = [...first.events.map((event) => event.data.id), ...rest.ids]
    expect(ids).toEqual(issues.map((row) => row.id))
    expect(rest.truncated).toBe(false)
  })

  it('skips the overlap when new issues push older ones onto the next page', async () => {
    const cursor = await bootstrap()
    issues = Array.from({ length: 150 }, (_, index) => issue(`i${index}`, T0 + 1 + index))
    moveClockTo(T0 + 60_000)
    afterRead = (page) => {
      if (page === 1) issues.push(issue('late', T0 + 500), issue('late2', T0 + 501))
    }
    const first = await poll({ cursor, maxEvents: 100 })
    afterRead = undefined
    const rest = await drain(first.cursor)
    const ids = [...first.events.map((event) => event.data.id), ...rest.ids]
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.slice(0, 150)).toEqual(issues.slice(0, 150).map((row) => row.id))
    expect(ids.slice(150)).toEqual(['late', 'late2'])
  })

  it('reads at most five pages and says truncated past them', async () => {
    const cursor = await bootstrap()
    issues = Array.from({ length: 501 }, (_, index) =>
      issue(`i${String(index).padStart(3, '0')}`, T0 + 1 + index)
    )
    moveClockTo(T0 + 60_000)
    reads = []
    const first = await poll({ cursor })
    expect(reads).toHaveLength(5)
    expect(first.truncated).toBe(true)
    expect(first.events[0].data.id).toBe('i001')
    const rest = await drain(first.cursor)
    expect(rest.ids.at(-1)).toBe('i500')
    expect(rest.truncated).toBe(false)
  })

  it('does not say truncated for exactly five full pages', async () => {
    const cursor = await bootstrap()
    issues = Array.from({ length: 500 }, (_, index) => issue(`i${index}`, T0 + 1 + index))
    moveClockTo(T0 + 60_000)
    const { ids, truncated } = await drain(cursor)
    expect(ids).toHaveLength(500)
    expect(truncated).toBe(false)
  })

  it('honours maxAgeMs: moves the cursor to the floor, and says truncated only when it skipped an issue', async () => {
    const cursor = await bootstrap()
    moveClockTo(T0 + 3_600_000)
    const empty = await poll({ cursor, maxAgeMs: 60_000 })
    expect(empty).toMatchObject({ events: [], truncated: false, hasMore: false })
    expect(empty.cursor).not.toBe(cursor)

    issues = [issue('stale', T0 + 1000)]
    const next = await poll({ cursor: empty.cursor })
    expect(next).toMatchObject({ events: [], truncated: false })

    issues.push(issue('fresh', T0 + 3_590_000))
    const withAge = await poll({ cursor, maxAgeMs: 60_000 })
    expect(withAge.events.map((event) => event.data.id)).toEqual(['fresh'])
    expect(withAge.truncated).toBe(true)
  })

  it('never says truncated to a quiet client polling with maxAgeMs', async () => {
    issues = [issue('before', T0 - 1000)]
    let cursor = await bootstrap()
    for (let minute = 1; minute <= 5; minute++) {
      moveClockTo(T0 + minute * 60_000)
      const result = await poll({ cursor, maxAgeMs: 30_000 })
      expect(result).toMatchObject({ events: [], truncated: false, hasMore: false })
      cursor = result.cursor
    }
  })

  it('does not say truncated when maxAgeMs reaches back past the cursor', async () => {
    const cursor = await bootstrap()
    issues = [issue('new', T0 + 10)]
    moveClockTo(T0 + 1000)
    const result = await poll({ cursor, maxAgeMs: 60_000 })
    expect(result).toMatchObject({ truncated: false })
    expect(result.events.map((event) => event.data.id)).toEqual(['new'])
  })

  it('round-trips a cursor for the longest service name', async () => {
    const service = '\u0001'.repeat(128)
    const cursor = await bootstrap(T0, service)
    issues = [issue('x', T0 + 1, { service })]
    moveClockTo(T0 + 1000)
    expect((await poll({ cursor }, service)).events).toHaveLength(1)
  })
})

describe('events/poll errors', () => {
  it('answers an unknown event with NotFound and sends nothing', async () => {
    const { error } = await rpc('events/poll', {
      name: 'cloudflare.workers.nope',
      arguments: { account_id: accountId }
    })
    expect(error).toMatchObject({ code: -32023, data: { kind: 'event' } })
    expect(reads).toEqual([])
  })

  it('answers an unknown alert event with NotFound, not Unsupported', async () => {
    const { error } = await rpc('events/poll', {
      name: 'cloudflare.alert.foo',
      arguments: { account_id: accountId }
    })
    expect(error).toMatchObject({ code: -32023, data: { kind: 'event' } })
  })

  it('answers a webhook-only event with Unsupported', async () => {
    const { error } = await rpc('events/poll', {
      name: webhookName,
      arguments: { account_id: accountId }
    })
    expect(error).toMatchObject({
      code: -32026,
      data: { feature: 'deliveryMode', value: 'poll' }
    })
  })

  it('answers a webhook subscribe or unsubscribe of the poll event with Unsupported', async () => {
    const delivery = {
      mode: 'webhook',
      url: 'https://receiver.example.com/events',
      secret: `whsec_${btoa('a'.repeat(32))}`
    }
    const subscribe = await rpc('events/subscribe', {
      name,
      arguments: { account_id: accountId },
      delivery
    })
    expect(subscribe.error).toMatchObject({
      code: -32026,
      data: { feature: 'deliveryMode', value: 'webhook' }
    })
    const unsubscribe = await rpc('events/unsubscribe', {
      name,
      arguments: { account_id: accountId },
      delivery: { url: delivery.url }
    })
    expect(unsubscribe.error?.code).toBe(-32026)
  })

  it.each([
    ['a threshold option', { account_id: accountId, afterOccurrences: 1 }],
    ['a bad account', { account_id: 'nope' }],
    ['no account', {}]
  ])('rejects %s as InvalidParams before sending anything', async (_label, args) => {
    const { error } = await rpc('events/poll', { name, arguments: args })
    expect(error?.code).toBe(-32602)
    expect(reads).toEqual([])
  })

  it('rejects a cursor it did not mint, or minted for another Worker', async () => {
    const cursor = await bootstrap()
    reads = []
    for (const [bad, service] of [
      ['not-a-cursor', 'checkout'],
      [btoa(JSON.stringify({ v: 2 })), 'checkout'],
      ['x'.repeat(5000), 'checkout'],
      [cursor, 'billing']
    ] as const) {
      const { error } = await rpc('events/poll', {
        name,
        arguments: { account_id: accountId, service },
        cursor: bad
      })
      expect(error?.code).toBe(-32602)
    }
    expect(reads).toEqual([])
  })

  it('refuses another account for an account token without sending anything', async () => {
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: otherAccountId },
      cursor: null
    })
    expect(error?.code).toBe(-32024)
    expect(reads).toEqual([])
  })

  it('passes on a Cloudflare refusal as Forbidden naming Workers Observability Read', async () => {
    issuesStatus = 403
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: accountId },
      cursor: null
    })
    expect(error?.code).toBe(-32024)
    expect(String(error?.data?.reason)).toContain('Workers Observability Read')
  })

  it('answers a Cloudflare failure with -32603', async () => {
    issuesStatus = 500
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: accountId },
      cursor: null
    })
    expect(error).toMatchObject({ code: -32603, data: { status: 500 } })
  })

  it('records poll calls with only names this server defines', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await bootstrap()
    await rpc('events/poll', { name: 'secret.customer.name', arguments: {} })
    await rpc('events/poll', { name: webhookName, arguments: {} })
    await rpc('events/poll', { name: 'cloudflare.alert.customer_text', arguments: {} })
    const calls = write.mock.calls
      .map(([point]) => point)
      .filter((point) => point?.indexes?.[0] === 'mcp_events_call')
      .map((point) => ({
        method: point?.blobs?.[3],
        kind: point?.blobs?.[10],
        eventName: point?.blobs?.[12],
        code: point?.doubles?.[0]
      }))
    expect(calls).toEqual([
      { method: 'events/poll', kind: null, eventName: name, code: 0 },
      { method: 'events/poll', kind: 'not_found', eventName: null, code: -32023 },
      { method: 'events/poll', kind: 'unsupported', eventName: null, code: -32026 },
      { method: 'events/poll', kind: 'not_found', eventName: null, code: -32023 }
    ])
  })
})

describe('events/poll step-up', () => {
  const BASELINE = ['user:read', 'account:read']

  it('knows the one request a poll of issues sends', async () => {
    await bootstrap()
    const sent = reads.map(
      (url) =>
        findOperation(getPermissionPaths(), 'GET', url.pathname.slice('/client/v4'.length))
          ?.template
    )
    expect([...new Set(sent)].map((template) => `GET ${template}`)).toEqual(
      EVENTS_METHOD_NEEDS['events/poll'].requests
        .map((request) => request.join(' '))
        .filter((request) => request.includes('/workers/'))
    )
  })

  it('asks a Minimal connection for Workers Observability Read only', async () => {
    const oauth = await connectWithOAuth(BASELINE, { id: accountId, name: 'Events test' })
    issuesStatus = 403
    const response = await exports.default.fetch(
      modernMcpRequest(oauth, 'events/poll', {
        name,
        arguments: { account_id: accountId },
        cursor: null
      })
    )
    expect(response.status).toBe(403)
    const challenge = response.headers.get('WWW-Authenticate') ?? ''
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain(`scope="${[...BASELINE, 'workers-observability.read'].join(' ')}"`)
  })

  it('does not challenge a connection that already holds the scope', async () => {
    const oauth = await connectWithOAuth([...BASELINE, 'workers-observability.read'], {
      id: accountId,
      name: 'Events test'
    })
    issuesStatus = 403
    const response = await exports.default.fetch(
      modernMcpRequest(oauth, 'events/poll', {
        name,
        arguments: { account_id: accountId },
        cursor: null
      })
    )
    expect(response.status).toBe(200)
    const { error } = (await response.json()) as RpcResponse<unknown>
    expect(error?.code).toBe(-32024)
    expect(error?.data).not.toHaveProperty('mcp/www_authenticate')
  })
})

describe('events/list with the poll event', () => {
  it('lists the poll event after the webhook events', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${accountId}/alerting/v3/available_alerts`, () =>
        HttpResponse.json(genericCatalog)
      ),
      http.get(`${API_BASE}/accounts/${accountId}/workers/observability/issues/automations`, () =>
        HttpResponse.json(cfSuccess({ automations: [] }))
      )
    )
    const { result } = await rpc<{ events: Array<{ name: string; delivery: Array<string> }> }>(
      'events/list',
      {}
    )
    expect(result?.events.map((event) => [event.name, event.delivery])).toEqual([
      [webhookName, ['webhook']],
      [name, ['poll']],
      [pagesName, ['poll']]
    ])
  })

  it('lists the poll event without ANS or automation access', async () => {
    server.use(
      http.get(`${API_BASE}/accounts/${accountId}/alerting/v3/available_alerts`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const { result } = await rpc<{ events: Array<Record<string, unknown>> }>('events/list', {})
    expect(result?.events.map((event) => event.name)).toEqual([name, pagesName])
    expect(result?.events).toEqual([
      expect.objectContaining({
        name,
        delivery: ['poll'],
        inputSchema: expect.objectContaining({
          required: ['account_id'],
          additionalProperties: false
        }),
        payloadSchema: expect.objectContaining({
          required: ['id', 'service', 'title', 'created']
        })
      }),
      expect.objectContaining({
        name: pagesName,
        delivery: ['poll'],
        inputSchema: expect.objectContaining({
          required: ['account_id', 'project_name'],
          additionalProperties: false
        }),
        payloadSchema: expect.objectContaining({
          required: ['id', 'project_name', 'environment', 'event'],
          additionalProperties: false
        })
      })
    ])
  })
})
