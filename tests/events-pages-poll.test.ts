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

const accountId = 'a'.repeat(32)
const token = 'cfat_events-pages-test-token'
const name = 'cloudflare.pages.deployment'
const issueName = 'cloudflare.workers.issue_created'
const webhookName = 'cloudflare.alert.workers_observability_real_time_issue'
const PROJECT = 'blog'
const T0 = Date.parse('2026-12-01T00:00:00.000Z')

interface Stored {
  id: string
  environment: 'production' | 'preview'
  created_on: string
  is_skipped: boolean
  latest_stage: { name: string; status: string; started_on: string | null; ended_on: string | null }
}
interface PollResult {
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
interface Options {
  environment?: 'production' | 'preview'
  stage?: string
  status?: string
  ended?: number | null
  skipped?: boolean
}
type Args = { project_name?: string; environment?: string; event?: string }

/** Listed by `created_on`, newest first. Ties keep this order, as the API has no second key. */
let rows: Array<Stored> = []
let reads: Array<URL> = []
let refusal = 200

const uuid = (n: number) => `12345678-1234-4234-8234-${String(n).padStart(12, '0')}`
const iso = (time: number) => new Date(time).toISOString()
const RUNNING = { status: 'active', stage: 'build' }

/** A deployment created `created` ms after T0, finished (deploy succeeded) unless told otherwise. */
function row(n: number, created: number, options: Options = {}): Stored {
  const { stage = 'deploy', status = 'success', skipped = false } = options
  const running = status === 'idle' || status === 'active'
  const ended = options.ended === undefined ? (running ? null : created + 100) : options.ended
  return {
    id: uuid(n),
    environment: options.environment ?? 'production',
    // Cloudflare sends microseconds, which the poll reads as milliseconds.
    created_on: `${iso(T0 + created).slice(0, -1)}123Z`,
    is_skipped: skipped,
    latest_stage: {
      name: stage,
      status,
      started_on: iso(T0 + created),
      ended_on: ended === null ? null : iso(T0 + ended)
    }
  }
}

function listed(environment: string | null) {
  return rows
    .filter((item) => environment === null || item.environment === environment)
    .sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))
}

function moveClockTo(time: number) {
  vi.spyOn(Date, 'now').mockReturnValue(T0 + time)
}

async function rpc<T = PollResult>(
  method: string,
  params: Record<string, unknown>,
  bearer = token
): Promise<RpcResponse<T>> {
  const response = await exports.default.fetch(modernMcpRequest(bearer, method, params))
  return (await response.json()) as RpcResponse<T>
}

async function poll(args: Args = {}, params: Record<string, unknown> = {}) {
  const response = await rpc('events/poll', {
    name,
    arguments: { account_id: accountId, project_name: PROJECT, ...args },
    ...params
  })
  expect(response.error).toBeUndefined()
  return response.result!
}

/** Bootstrap `time` ms after T0 and return the cursor. */
async function bootstrap(time = 0, args: Args = {}) {
  moveClockTo(time)
  return (await poll(args, { cursor: null })).cursor
}

const summary = (result: PollResult) =>
  result.events.map((event) => `${event.data.event}:${Number(String(event.data.id).slice(-12))}`)

/** Poll until `hasMore` is false, collecting every event. */
async function drain(cursor: string, args: Args = {}, params: Record<string, unknown> = {}) {
  const events: Array<string> = []
  let truncated = false
  for (let round = 0; round < 50; round++) {
    const result = await poll(args, { cursor, ...params })
    events.push(...summary(result))
    truncated ||= result.truncated
    cursor = result.cursor
    if (!result.hasMore) return { events, truncated, cursor }
  }
  throw new Error('hasMore never ended')
}

beforeEach(() => {
  isolate.resetAll()
  setSpecArtifacts()
  rows = []
  reads = []
  refusal = 200
  mockIdentityProbe({ accounts: [{ id: accountId, name: 'Events test' }] })
  server.use(
    http.get(
      `${API_BASE}/accounts/${accountId}/pages/projects/:project/deployments`,
      ({ request }) => {
        const url = new URL(request.url)
        reads.push(url)
        if (refusal !== 200) {
          return HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
            status: refusal
          })
        }
        const page = Number(url.searchParams.get('page'))
        const perPage = Number(url.searchParams.get('per_page'))
        const all = listed(url.searchParams.get('env'))
        return HttpResponse.json({
          ...cfSuccess(all.slice((page - 1) * perPage, page * perPage)),
          result_info: { page, per_page: perPage, total_count: all.length }
        })
      }
    ),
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

describe('events/poll for cloudflare.pages.deployment', () => {
  it('bootstraps with one read, returns no history and sees a later finish of an older deployment', async () => {
    rows = [
      row(1, -5000),
      row(2, -4000, RUNNING),
      row(3, -3000, { status: 'failure', stage: 'build' })
    ]
    moveClockTo(0)
    const first = await poll({}, { cursor: null, maxAgeMs: 1000 })
    expect(first).toMatchObject({
      events: [],
      truncated: false,
      hasMore: false,
      nextPollMs: 60_000
    })
    expect(reads.map((url) => url.search)).toEqual(['?page=1&per_page=25'])

    moveClockTo(1000)
    expect((await poll({}, { cursor: first.cursor })).events).toEqual([])

    rows[1] = row(2, -4000, { ended: 500 })
    moveClockTo(2000)
    const finished = await poll({}, { cursor: first.cursor })
    expect(finished.events).toEqual([
      {
        eventId: `${accountId}:${PROJECT}:${uuid(2)}:succeeded`,
        name,
        timestamp: iso(T0 + 500),
        data: { id: uuid(2), project_name: PROJECT, environment: 'production', event: 'succeeded' }
      }
    ])
    expect((await poll({}, { cursor: finished.cursor })).events).toEqual([])
  })

  it('sends env only when asked, and reads one page when starts are all that is wanted', async () => {
    await bootstrap(0, { environment: 'preview', event: 'started' })
    expect(reads.map((url) => url.search)).toEqual(['?env=preview&page=1&per_page=25'])
  })

  it('reports starts, failures and successes, and not a stage that merely succeeded', async () => {
    const cursor = await bootstrap()
    rows = [
      row(1, 100, { status: 'idle', stage: 'queued' }),
      row(2, 200, { stage: 'build', status: 'success' }),
      row(3, 300, { stage: 'build', status: 'failure', ended: 350 }),
      row(4, 400),
      row(5, 500, { status: 'canceled', stage: 'build' }),
      row(6, 600, { skipped: true, status: 'idle' }),
      row(7, 700, { stage: 'deploy', status: 'skipped' })
    ]
    moveClockTo(5000)
    const result = await poll({}, { cursor })
    expect(summary(result)).toEqual([
      'started:1',
      'started:2',
      'started:3',
      'failed:3',
      'started:4',
      'succeeded:4',
      'started:5'
    ])
    expect(result).toMatchObject({ truncated: false, hasMore: false })
    for (const event of result.events) {
      expect(Object.keys(event.data).sort()).toEqual(['environment', 'event', 'id', 'project_name'])
    }
    // 1 and 2 are still running: their finish comes later, once. A cancelled one is not watched.
    rows[0] = row(1, 100, { status: 'failure', stage: 'clone_repo', ended: 900 })
    rows[1] = row(2, 200, { ended: 1000 })
    rows[4] = row(5, 500, { status: 'canceled', stage: 'build', ended: 1100 })
    moveClockTo(6000)
    const finished = await poll({}, { cursor: result.cursor })
    expect(summary(finished)).toEqual(['failed:1', 'succeeded:2'])
    expect((await poll({}, { cursor: finished.cursor })).events).toEqual([])
  })

  it('filters by event and environment while still watching what it needs', async () => {
    const cursor = await bootstrap(0, { event: 'succeeded' })
    rows = [
      row(1, 100, { ...RUNNING, environment: 'preview' }),
      row(2, 200, { status: 'failure', stage: 'build' }),
      row(3, 300, RUNNING)
    ]
    moveClockTo(5000)
    const first = await poll({ event: 'succeeded' }, { cursor })
    expect(first).toMatchObject({ events: [], hasMore: false })
    rows[0] = row(1, 100, { environment: 'preview' })
    rows[2] = row(3, 300)
    moveClockTo(6000)
    const second = await poll({ event: 'succeeded' }, { cursor: first.cursor })
    expect(summary(second)).toEqual(['succeeded:1', 'succeeded:3'])

    const preview = await bootstrap(7000, { environment: 'preview' })
    reads = []
    moveClockTo(8000)
    await poll({ environment: 'preview' }, { cursor: preview })
    expect(reads[0].searchParams.get('env')).toBe('preview')
  })

  it('orders a poll chronologically, even when an older build finished later', async () => {
    const cursor = await bootstrap()
    rows = [row(2, 170, { ended: 300 }), row(1, 120, { ended: 320 })]
    moveClockTo(5000)
    const result = await poll({}, { cursor })
    expect(result.events.map((event) => Date.parse(event.timestamp) - T0)).toEqual([
      120, 170, 300, 320
    ])
  })

  it('reads a stage end without a zone as UTC', async () => {
    const cursor = await bootstrap(0, { event: 'succeeded' })
    rows = [row(1, 100)]
    rows[0].latest_stage.ended_on = iso(T0 + 400).slice(0, -1)
    moveClockTo(5000)
    const result = await poll({ event: 'succeeded' }, { cursor })
    expect(result.events.map((event) => event.timestamp)).toEqual([iso(T0 + 400)])
  })

  it('does not replay a deployment visible at bootstrap in the same millisecond', async () => {
    rows = [row(1, 120, RUNNING)]
    const cursor = await bootstrap(120)
    rows = [row(1, 120, { ended: 300 })]
    moveClockTo(5000)
    expect(summary(await poll({}, { cursor }))).toEqual(['succeeded:1'])
  })

  it('waits for a millisecond to close, so a deployment landing in it later is not lost', async () => {
    const cursor = await bootstrap()
    rows = [row(2, 100, RUNNING)]
    moveClockTo(100)
    const during = await poll({}, { cursor })
    expect(during).toMatchObject({ events: [], hasMore: false, truncated: false })
    rows.push(row(1, 100, RUNNING))
    moveClockTo(120)
    expect(summary(await poll({}, { cursor: during.cursor }))).toEqual(['started:1', 'started:2'])
  })

  it.each([
    ['ascending', 1],
    ['descending', -1]
  ])(
    'drains deployments tied in one millisecond across pages, ids %s',
    async (_label, direction) => {
      const cursor = await bootstrap(0, { event: 'started' })
      const ids = Array.from({ length: 35 }, (_, index) => (direction === 1 ? index : 34 - index))
      rows = ids.map((n) => row(n, 100, RUNNING))
      moveClockTo(5000)
      const { events, truncated } = await drain(cursor, { event: 'started' }, { maxEvents: 7 })
      expect([...events].sort()).toEqual(
        Array.from({ length: 35 }, (_, n) => `started:${n}`).sort()
      )
      expect(truncated).toBe(false)
    }
  )

  it('orders tied starts and finishes by deployment ID across batches', async () => {
    rows = [row(3, -10, RUNNING)]
    const cursor = await bootstrap()
    rows = [row(3, -10, { ended: 10 }), row(2, 10, RUNNING), row(1, 10, { ended: 10 })]
    moveClockTo(50)
    const { events } = await drain(cursor, {}, { maxEvents: 1 })
    expect(events).toEqual(['started:1', 'succeeded:1', 'started:2', 'succeeded:3'])
  })

  it('cuts a batch without sending an event twice or losing a finish', async () => {
    const cursor = await bootstrap()
    rows = [1, 2, 3].map((n) => row(n, n * 10, RUNNING))
    moveClockTo(1000)
    const first = await poll({}, { cursor, maxEvents: 2 })
    expect(summary(first)).toEqual(['started:1', 'started:2'])
    expect(first.hasMore).toBe(true)
    rows = [1, 2, 3].map((n) => row(n, n * 10, { ended: 500 + n }))
    moveClockTo(2000)
    const { events } = await drain(first.cursor, {}, { maxEvents: 2 })
    expect([...events].sort()).toEqual(
      ['started:3', 'succeeded:1', 'succeeded:2', 'succeeded:3'].sort()
    )
  })

  it('skips events older than maxAgeMs, says truncated once and keeps watching', async () => {
    rows = [row(1, -100, RUNNING)]
    const cursor = await bootstrap()
    rows = [row(1, -100, { ended: 100_000 }), row(2, 1000, RUNNING), row(3, 590_000, RUNNING)]
    moveClockTo(600_000)
    const result = await poll({}, { cursor, maxAgeMs: 30_000 })
    expect(summary(result)).toEqual(['started:3'])
    expect(result.truncated).toBe(true)
    rows[2] = row(3, 590_000, { ended: 610_000 })
    moveClockTo(660_000)
    const next = await poll({}, { cursor: result.cursor, maxAgeMs: 120_000 })
    expect(summary(next)).toEqual(['succeeded:3'])
    expect(next.truncated).toBe(false)
  })

  it('reads one page for a quiet project and never says truncated to it', async () => {
    rows = Array.from({ length: 40 }, (_, n) => row(n, -10_000 - n))
    let cursor = await bootstrap()
    for (let minute = 1; minute <= 3; minute++) {
      reads = []
      moveClockTo(minute * 60_000)
      const result = await poll({}, { cursor })
      expect(result).toMatchObject({ events: [], truncated: false, hasMore: false })
      expect(reads).toHaveLength(1)
      cursor = result.cursor
    }
  })

  it('reads the 50 newest at most and says truncated once past them', async () => {
    const cursor = await bootstrap(0, { event: 'started' })
    rows = Array.from({ length: 60 }, (_, n) => row(n, 100 + n))
    moveClockTo(5000)
    reads = []
    const first = await poll({ event: 'started' }, { cursor })
    expect(reads).toHaveLength(2)
    expect(first.truncated).toBe(true)
    expect(first.events).toHaveLength(50)
    expect(first.events[0].data.id).toBe(uuid(10))
    moveClockTo(6000)
    const next = await poll({ event: 'started' }, { cursor: first.cursor })
    expect(next).toMatchObject({ events: [], truncated: false })
  })

  it('does not flag skipped deployments beyond the window forever', async () => {
    const cursor = await bootstrap()
    rows = Array.from({ length: 51 }, (_, n) => row(n, 120, { skipped: true }))
    moveClockTo(5000)
    const first = await poll({}, { cursor })
    expect(first).toMatchObject({ events: [], truncated: true })
    moveClockTo(6000)
    expect(await poll({}, { cursor: first.cursor })).toMatchObject({ events: [], truncated: false })
  })

  it('drops a watched deployment that is no longer listed, with truncated, once', async () => {
    rows = [row(1, -100, RUNNING)]
    const cursor = await bootstrap()
    rows = []
    moveClockTo(1000)
    const first = await poll({}, { cursor })
    expect(first).toMatchObject({ events: [], truncated: true })
    rows = [row(1, -100)]
    moveClockTo(2000)
    expect(await poll({}, { cursor: first.cursor })).toMatchObject({ events: [], truncated: false })
  })

  it('keeps a cursor of 50 watched deployments, a 58-character project and 36-character IDs resumable', async () => {
    const project = `a${'b'.repeat(57)}`
    rows = Array.from({ length: 50 }, (_, n) => row(n, -1000 - n, RUNNING))
    const args = { project_name: project, environment: 'production', event: 'succeeded' }
    moveClockTo(0)
    const { cursor } = await poll(args, { cursor: null })
    expect(cursor.length).toBeLessThanOrEqual(4096)
    moveClockTo(1000)
    expect(await poll(args, { cursor })).toMatchObject({ events: [], truncated: false })
    expect(reads.map((url) => url.pathname)).toEqual(
      expect.arrayContaining([expect.stringContaining(`/projects/${project}/`)])
    )
  })
})

describe('events/poll of Pages: errors and arguments', () => {
  const rejects = async (args: Record<string, unknown>) => {
    const response = await rpc('events/poll', { name, arguments: args, cursor: null })
    expect(response.error?.code).toBe(-32602)
    expect(reads).toEqual([])
  }

  it.each([
    ['no project', { account_id: accountId }],
    ['an upper-case project', { account_id: accountId, project_name: 'Blog' }],
    ['a project that starts with a hyphen', { account_id: accountId, project_name: '-blog' }],
    ['a project that ends with a hyphen', { account_id: accountId, project_name: 'blog-' }],
    ['a path in the project', { account_id: accountId, project_name: 'a/../b' }],
    ['a project of 59 characters', { account_id: accountId, project_name: 'a'.repeat(59) }],
    ['an unknown environment', { account_id: accountId, project_name: PROJECT, environment: 'x' }],
    ['an unknown event', { account_id: accountId, project_name: PROJECT, event: 'queued' }],
    ['a webhook option', { account_id: accountId, project_name: PROJECT, afterOccurrences: 1 }]
  ])('rejects %s as InvalidParams before sending anything', async (_label, args) => {
    await rejects(args)
  })

  it('rejects a cursor it did not mint, or minted for other arguments or another event', async () => {
    const cursor = await bootstrap(0, { environment: 'production', event: 'failed' })
    const issues = await rpc('events/poll', {
      name: issueName,
      arguments: { account_id: accountId },
      cursor: null
    }).catch(() => undefined)
    reads = []
    const bad: Array<[string | undefined, Args]> = [
      ['not-a-cursor', {}],
      [btoa(JSON.stringify({ v: 2 })), {}],
      ['x'.repeat(5000), {}],
      [cursor, { environment: 'production', event: 'failed', project_name: 'other' }],
      [cursor, { environment: 'preview', event: 'failed' }],
      [cursor, { environment: 'production' }],
      [cursor, { environment: 'production', event: 'succeeded' }],
      [(issues?.result as PollResult | undefined)?.cursor ?? 'issues-cursor', {}]
    ]
    for (const [value, args] of bad) {
      const { error } = await rpc('events/poll', {
        name,
        arguments: { account_id: accountId, project_name: PROJECT, ...args },
        cursor: value
      })
      expect(error?.code).toBe(-32602)
    }
    expect(reads).toEqual([])
  })

  it('refuses another account for an account token without sending anything', async () => {
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: 'b'.repeat(32), project_name: PROJECT },
      cursor: null
    })
    expect(error?.code).toBe(-32024)
    expect(reads).toEqual([])
  })

  it.each([
    [400, -32603, 'list Pages deployments'],
    [403, -32024, 'Pages Metadata Read'],
    [404, -32603, 'Pages project'],
    [500, -32603, 'list Pages deployments']
  ])('answers Cloudflare %i with %i naming what to do', async (code, rpcCode, words) => {
    refusal = code
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: accountId, project_name: PROJECT },
      cursor: null
    })
    expect(error?.code).toBe(rpcCode)
    expect(JSON.stringify(error)).toContain(words)
    expect(JSON.stringify(error)).not.toContain('Workers')
    expect(JSON.stringify(error)).not.toContain('Authentication error')
  })

  it('rejects an oversized page instead of minting an unusable cursor', async () => {
    const oversized = Array.from({ length: 51 }, (_, n) => row(n, -1, RUNNING))
    server.use(
      http.get(`${API_BASE}/accounts/${accountId}/pages/projects/${PROJECT}/deployments`, () =>
        HttpResponse.json(cfSuccess(oversized))
      )
    )
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: accountId, project_name: PROJECT }
    })
    expect(error).toMatchObject({ code: -32603, data: { status: 502 } })
  })

  it('answers a deployment the list schema does not allow with a Cloudflare failure, not events', async () => {
    rows = [{ ...row(1, -1), id: 'not-a-uuid' }]
    const { error } = await rpc('events/poll', {
      name,
      arguments: { account_id: accountId, project_name: PROJECT },
      cursor: null
    })
    expect(error).toMatchObject({ code: -32603, data: { status: 502 } })
  })

  it('records the event name only for names this server defines', async () => {
    const write = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    await bootstrap()
    await rpc('events/poll', { name: 'secret.customer.name', arguments: {} })
    await rpc('events/poll', { name: 'constructor', arguments: {} })
    await rpc('events/poll', { name: webhookName, arguments: {} })
    const calls = write.mock.calls
      .map(([point]) => point)
      .filter((point) => point?.indexes?.[0] === 'mcp_events_call')
      .map((point) => [point?.blobs?.[3], point?.blobs?.[10], point?.blobs?.[12]])
    expect(calls).toEqual([
      ['events/poll', null, name],
      ['events/poll', 'not_found', null],
      ['events/poll', 'not_found', null],
      ['events/poll', 'unsupported', null]
    ])
  })
})

describe('subscribing to the Pages poll event', () => {
  const delivery = {
    mode: 'webhook',
    url: 'https://receiver.example.com/events',
    secret: `whsec_${btoa('a'.repeat(32))}`
  }
  const args = {
    account_id: accountId,
    project_name: PROJECT,
    environment: 'production',
    event: 'failed'
  }

  it('answers Unsupported to a subscribe and an unsubscribe with its real arguments', async () => {
    const subscribe = await rpc('events/subscribe', { name, arguments: args, delivery })
    expect(subscribe.error).toMatchObject({
      code: -32026,
      data: { feature: 'deliveryMode', value: 'webhook' }
    })
    const unsubscribe = await rpc('events/unsubscribe', {
      name,
      arguments: args,
      delivery: { url: delivery.url }
    })
    expect(unsubscribe.error).toMatchObject({
      code: -32026,
      data: { feature: 'deliveryMode', value: 'webhook' }
    })
    expect(reads).toEqual([])
  })

  it('still validates a webhook event strictly', async () => {
    for (const method of ['events/subscribe', 'events/unsubscribe']) {
      const { error } = await rpc(method, {
        name: webhookName,
        arguments: args,
        delivery: method === 'events/subscribe' ? delivery : { url: delivery.url }
      })
      expect(error?.code).toBe(-32602)
    }
  })
})

describe('events/poll of Pages: step-up', () => {
  const BASELINE = ['user:read', 'account:read']
  const request = (bearer: string, eventName: string, args: Record<string, unknown>) =>
    exports.default.fetch(
      modernMcpRequest(bearer, 'events/poll', { name: eventName, arguments: args, cursor: null })
    )

  it('knows the one request a Pages poll sends', async () => {
    await bootstrap()
    const sent = reads.map(
      (url) =>
        findOperation(getPermissionPaths(), 'GET', url.pathname.slice('/client/v4'.length))
          ?.template
    )
    expect([...new Set(sent)].map((template) => `GET ${template}`)).toEqual(
      EVENTS_METHOD_NEEDS['events/poll'].requests
        .map((entry) => entry.join(' '))
        .filter((entry) => entry.includes('/pages/'))
    )
  })

  it('asks a Minimal connection for Pages Metadata Read only', async () => {
    const oauth = await connectWithOAuth(BASELINE, { id: accountId, name: 'Events test' })
    refusal = 403
    const response = await request(oauth, name, { account_id: accountId, project_name: PROJECT })
    expect(response.status).toBe(403)
    const challenge = response.headers.get('WWW-Authenticate') ?? ''
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain(`scope="${[...BASELINE, 'pages.metadata_read'].join(' ')}"`)
  })

  it('does not challenge a connection that already holds the scope', async () => {
    const oauth = await connectWithOAuth([...BASELINE, 'pages.metadata_read'], {
      id: accountId,
      name: 'Events test'
    })
    refusal = 403
    const response = await request(oauth, name, { account_id: accountId, project_name: PROJECT })
    expect(response.status).toBe(200)
    const { error } = (await response.json()) as RpcResponse<unknown>
    expect(error?.code).toBe(-32024)
    expect(error?.data).not.toHaveProperty('mcp/www_authenticate')
  })

  it('still asks the issues poll for Workers Observability Read alone', async () => {
    const oauth = await connectWithOAuth(BASELINE, { id: accountId, name: 'Events test' })
    server.use(
      http.get(`${API_BASE}/accounts/${accountId}/workers/observability/issues`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const response = await request(oauth, issueName, { account_id: accountId })
    expect(response.headers.get('WWW-Authenticate')).toContain(
      `scope="${[...BASELINE, 'workers-observability.read'].join(' ')}"`
    )
  })
})
