import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { API_BASE, cfError, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'
import {
  TRACE_DASHBOARD_META,
  traceDashboardUrl,
  WORKERS_TRACE_DESCRIPTION_WITHOUT_VIEW
} from '../src/workers-trace/contract'

const TOKEN = 'acct-token-trace'
const ACCOUNT_ID = '00000000000000000000000000000001'
const TRACE_ID = '0123456789abcdef0123456789abcdef'
const RESOURCE_URI = 'ui://cloudflare/workers-trace.html'
const QUERY_PATH = `${API_BASE}/accounts/:account/workers/observability/telemetry/query`
const DAY_MS = 86_400_000
const T0 = 1_780_000_000_000

/** The documented output, strictly: an extra key (a raw attribute, a log line) fails the parse. */
const TraceResultSchema = z
  .object({
    kind: z.literal('workers_trace'),
    traceId: z.string(),
    spans: z.array(
      z
        .object({
          id: z.string(),
          parentId: z.string().optional(),
          name: z.string(),
          service: z.string().optional(),
          startMs: z.number(),
          durationMs: z.number(),
          status: z.enum(['ok', 'error', 'unknown']),
          depth: z.number().int().min(0)
        })
        .strict()
    ),
    limitations: z.array(z.string())
  })
  .strict()

/** One `otel` event as the telemetry query API returns it. */
function otelEvent(
  spanId: string,
  startMs: number,
  durationMs: number,
  meta: Record<string, unknown> = {},
  source: Record<string, unknown> = {}
) {
  return {
    dataset: 'otel',
    timestamp: startMs,
    links: [],
    source: {
      startTime: startMs,
      endTime: startMs + durationMs,
      durationMS: durationMs,
      ...source
    },
    $metadata: {
      id: `event-${spanId}`,
      now: startMs,
      type: 'span',
      traceId: TRACE_ID,
      spanId,
      startTime: startMs,
      endTime: startMs + durationMs,
      service: 'shop-api',
      ...meta
    }
  }
}

/** Answers the trace query with `events` and records each request body. */
function serveEvents(events: unknown[], bodies: unknown[] = [], accounts: string[] = []) {
  server.use(
    http.post(QUERY_PATH, async ({ request, params }) => {
      accounts.push(String(params.account))
      bodies.push(await request.json())
      return HttpResponse.json({
        success: true,
        errors: [],
        messages: [],
        result: { events: { events, count: events.length } }
      })
    })
  )
  return bodies
}

beforeEach(async () => {
  await seedSpec({
    '/accounts/{account_id}/workers/observability/telemetry/query': {
      post: { 'x-api-token-group': ['Observability Write', 'Workers Observability Write'] }
    }
  })
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Trace tests' }] })
})

afterEach(async () => {
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('traceDashboardUrl', () => {
  it.each([
    [{ accountId: 'nope', from: T0, to: T0 + 1 }],
    [{ accountId: ACCOUNT_ID, from: T0, to: T0 }],
    [{ accountId: ACCOUNT_ID, from: T0, to: T0 + 7 * DAY_MS + 1 }],
    [{ accountId: ACCOUNT_ID, from: 'x', to: T0 }],
    [undefined]
  ])('rejects the dashboard target %j', (target) => {
    expect(traceDashboardUrl(TRACE_ID, target)).toBeUndefined()
  })

  it('rejects a trace ID that is not 32 hex characters for the dashboard link', () => {
    expect(
      traceDashboardUrl('../x', { accountId: ACCOUNT_ID, from: T0, to: T0 + 1 })
    ).toBeUndefined()
  })
})

describe.each([`${MCP_URL}?codemode=false`, MCP_URL])('workers_trace at %s', (url) => {
  async function call(args: Record<string, unknown>, mcpApps = false) {
    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          TOKEN,
          'tools/call',
          { name: 'workers_trace', arguments: args },
          { url, mcpApps }
        )
      )
    )
    return body.result!
  }
  const trace = (result: { structuredContent?: unknown }) =>
    TraceResultSchema.parse(result.structuredContent)

  it('links the view at ui://cloudflare/workers-trace.html for an MCP Apps client', async () => {
    const listed = await parseMcpResult(
      await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps: true }))
    )
    expect(listed.result?.tools?.find((tool) => tool.name === 'workers_trace')).toMatchObject({
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: RESOURCE_URI } }
    })
    const read = (await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(TOKEN, 'resources/read', { uri: RESOURCE_URI }, { url })
      )
    )) as { result?: { contents?: Array<{ uri: string; mimeType: string }> } }
    expect(read.result?.contents?.[0]).toMatchObject({
      uri: RESOURCE_URI,
      mimeType: 'text/html;profile=mcp-app'
    })
  })

  it('queries the otel dataset for the trace over the last 7 days by default', async () => {
    const bodies: unknown[] = []
    const accounts: string[] = []
    serveEvents([otelEvent('root', T0, 10)], bodies, accounts)
    const before = Date.now()
    const result = await call({ trace_id: TRACE_ID })
    const after = Date.now()

    expect(result.isError).not.toBe(true)
    expect(accounts).toEqual([ACCOUNT_ID])
    const [body] = bodies as Array<{
      parameters: { datasets: string[]; filters: unknown[] }
      view: string
      timeframe: { from: number; to: number }
    }>
    expect(body.parameters.datasets).toEqual(['otel'])
    expect(body.parameters.filters).toContainEqual(
      expect.objectContaining({ key: '$metadata.traceId', operation: 'eq', value: TRACE_ID })
    )
    // Logs and span events share the trace ID: only spans fill the one page.
    expect(body.parameters.filters).toContainEqual(
      expect.objectContaining({ key: '$metadata.type', operation: 'eq', value: 'span' })
    )
    expect(body).toMatchObject({ view: 'events', dry: true, ignoreSeries: true })
    expect(body.timeframe.to).toBeGreaterThanOrEqual(before)
    expect(body.timeframe.to).toBeLessThanOrEqual(after)
    expect(body.timeframe.to - body.timeframe.from).toBe(7 * DAY_MS)
  })

  it('passes an explicit account and from/to through, and to the view in _meta', async () => {
    const other = 'abcdefabcdefabcdefabcdefabcdef12'
    const bodies: unknown[] = []
    const accounts: string[] = []
    serveEvents([otelEvent('root', T0, 10)], bodies, accounts)
    const result = await call(
      { trace_id: TRACE_ID, account_id: other, from: T0 - 1000, to: T0 + 1000 },
      true
    )
    expect(accounts).toEqual([other])
    expect((bodies[0] as { timeframe: unknown }).timeframe).toEqual({
      from: T0 - 1000,
      to: T0 + 1000
    })
    expect(result._meta?.[TRACE_DASHBOARD_META]).toEqual({
      accountId: other,
      from: T0 - 1000,
      to: T0 + 1000
    })
  })

  it('sends the dashboard target in _meta to a view only, for an automatic account', async () => {
    serveEvents([otelEvent('root', T0, 10)])
    const withView = await call({ trace_id: TRACE_ID }, true)
    const meta = withView._meta?.[TRACE_DASHBOARD_META] as {
      accountId: string
      from: number
      to: number
    }
    expect(meta.accountId).toBe(ACCOUNT_ID)
    expect(meta.to - meta.from).toBe(7 * DAY_MS)
    const url = traceDashboardUrl(TRACE_ID, meta)
    expect(url).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/observability/traces/${TRACE_ID}?traceFrom=${meta.from}&traceTo=${meta.to}`
    )
    expect(JSON.stringify(withView.structuredContent)).not.toContain('dash.cloudflare.com')
    expect(JSON.stringify(withView.content)).not.toContain('dash.cloudflare.com')

    serveEvents([otelEvent('root', T0, 10)])
    const withoutView = await call({ trace_id: TRACE_ID })
    expect(withoutView._meta?.[TRACE_DASHBOARD_META]).toBeUndefined()
  })

  it('groups executions in tree order without sending script names or entrypoints', async () => {
    const worker = { script_name: 'private-script', entrypoint: 'private-handler' }
    serveEvents([
      otelEvent(
        'nested',
        T0 + 2,
        1,
        { parentSpanId: 'fetch' },
        {
          'cloudflare.script_name': 'private-script',
          'cloudflare.entrypoint': 'private-inventory'
        }
      ),
      otelEvent('root', T0, 10, {}, { cloudflare: worker }),
      otelEvent('fetch', T0 + 1, 4, { parentSpanId: 'root' }, { cloudflare: worker }),
      otelEvent(
        'duplicate',
        T0 + 6,
        1,
        { parentSpanId: 'root', spanStatus: 'error' },
        { cloudflare: { ...worker, script_name: 'private-second' } }
      ),
      otelEvent('duplicate', T0 + 6, 1, {}, { cloudflare: worker }),
      otelEvent('last', T0 + 7, 1, { parentSpanId: 'root' }, { cloudflare: worker })
    ])
    const result = await call({ trace_id: TRACE_ID }, true)
    expect(trace(result).spans.map((span) => span.id)).toEqual([
      'root',
      'fetch',
      'nested',
      'duplicate',
      'last'
    ])
    expect(result._meta?.['cloudflare.com/traceExecutions']).toEqual([0, 0, 1, 2, 0])
    expect(JSON.stringify(result)).not.toContain('private-')
    const text = await call({ trace_id: TRACE_ID })
    expect(text._meta?.['cloudflare.com/traceExecutions']).toBeUndefined()
    expect(JSON.stringify(text)).not.toContain('private-')
  })

  it('uses the service for missing script names and leaves unknown executions ungrouped', async () => {
    serveEvents([
      otelEvent('a', T0, 10, { service: undefined }),
      otelEvent('b', T0 + 1, 1, {}, { cloudflare: { entrypoint: 'handler' } }),
      otelEvent(
        'c',
        T0 + 2,
        1,
        {},
        { 'cloudflare.script_name': 'shop-api', 'cloudflare.entrypoint': 'handler' }
      ),
      otelEvent('d', T0 + 3, 1, {}, { cloudflare: { entrypoint: 9 } }),
      otelEvent('e', T0 + 4, 1, { service: undefined }, { 'cloudflare.entrypoint': 'handler' })
    ])
    const result = await call({ trace_id: TRACE_ID }, true)
    expect(result._meta?.['cloudflare.com/traceExecutions']).toEqual([null, 0, 0, 1, 2])
  })

  it.each([
    {},
    { trace_id: 'abc' },
    { trace_id: `${TRACE_ID}0` },
    { trace_id: 'g'.repeat(32) },
    { trace_id: TRACE_ID, from: T0 },
    { trace_id: TRACE_ID, to: T0 },
    { trace_id: TRACE_ID, account_id: 'not-an-account' }
  ])('refuses %j before sending anything', async (args) => {
    const bodies = serveEvents([])
    const result = await call(args)
    expect(result.isError).toBe(true)
    expect(result).not.toHaveProperty('structuredContent')
    expect(bodies).toEqual([])
  })

  it('returns spans in preorder with absolute times, keeping a child that outlives the root', async () => {
    serveEvents([
      otelEvent('b', T0 + 50, 20, { parentSpanId: 'root', spanName: 'kv.get', service: 'kv' }),
      otelEvent('root', T0, 100, { spanName: 'fetch' }),
      otelEvent('a1', T0 + 15, 400, { parentSpanId: 'a', spanName: 'waitUntil' }),
      otelEvent('a', T0 + 10, 30, {
        parentSpanId: 'root',
        spanName: 'd1.query',
        error: 'D1_ERROR: no such table'
      })
    ])
    const result = await call({ trace_id: TRACE_ID })
    const out = trace(result)

    expect(out.kind).toBe('workers_trace')
    expect(out.traceId).toBe(TRACE_ID)
    expect(
      out.spans.map(({ id, parentId, depth, startMs, durationMs }) => ({
        id,
        parentId,
        depth,
        startMs,
        durationMs
      }))
    ).toEqual([
      { id: 'root', parentId: undefined, depth: 0, startMs: T0, durationMs: 100 },
      { id: 'a', parentId: 'root', depth: 1, startMs: T0 + 10, durationMs: 30 },
      { id: 'a1', parentId: 'a', depth: 2, startMs: T0 + 15, durationMs: 400 },
      { id: 'b', parentId: 'root', depth: 1, startMs: T0 + 50, durationMs: 20 }
    ])
    expect(out.spans.find((span) => span.id === 'a')).toMatchObject({
      name: 'd1.query',
      status: 'error'
    })
    expect(out.spans.find((span) => span.id === 'b')).toMatchObject({
      name: 'kv.get',
      service: 'kv'
    })
    expect(
      out.spans.filter((span) => span.id !== 'a').every((span) => span.status !== 'error')
    ).toBe(true)
  })

  it('keeps invocation details in view metadata, matched by span ID after sorting and deduplication', async () => {
    const invocation = 'a'.repeat(32)
    const ray = 'b'.repeat(16)
    const bodies = serveEvents([
      otelEvent(
        'child',
        T0 + 1,
        2,
        { parentSpanId: 'root', spanStatus: 'error' },
        {
          'cloudflare.handler_type': 'fetch',
          'cloudflare.outcome': 'ok',
          'http.response.status_code': 503,
          cpu_time_ms: 0,
          'http.request.header.authorization': 'SECRET_HEADER'
        }
      ),
      otelEvent(
        'root',
        T0,
        1130,
        { spanStatus: 'unset' },
        {
          cloudflare: {
            handler_type: 'scheduled',
            outcome: 'ok',
            colo: 'LHR',
            ray_id: ray,
            script_name: 'scheduled-app',
            entrypoint: 'default',
            email: { from: 'SECRET_EMAIL' }
          },
          faas: { invocation_id: invocation, cron: '17 21 15 12 *' },
          cpu_time_ms: 1,
          wall_time_ms: 1111,
          url: { path: 'SECRET_PATH' }
        }
      ),
      otelEvent('root', T0, 1, {}, { cpu_time_ms: 999 })
    ])
    const result = await call({ trace_id: TRACE_ID }, true)
    expect(bodies).toHaveLength(1)
    expect(result._meta?.['cloudflare.com/traceDetails']).toEqual([
      {
        id: 'root',
        fields: {
          'cloudflare.handler_type': 'scheduled',
          'cloudflare.outcome': 'ok',
          'cloudflare.colo': 'LHR',
          'cloudflare.ray_id': ray,
          'cloudflare.script_name': 'scheduled-app',
          'cloudflare.entrypoint': 'default',
          'faas.invocation_id': invocation,
          'faas.cron': '17 21 15 12 *',
          cpu_time_ms: 1,
          wall_time_ms: 1111
        }
      },
      {
        id: 'child',
        fields: {
          'cloudflare.handler_type': 'fetch',
          'cloudflare.outcome': 'ok',
          'http.response.status_code': 503,
          cpu_time_ms: 0
        }
      }
    ])
    expect(trace(result).spans.map((span) => span.status)).toEqual(['unknown', 'error'])
    expect(JSON.stringify(result)).not.toContain('SECRET_')
    const plain = await call({ trace_id: TRACE_ID })
    for (const value of [result.content, result.structuredContent, plain]) {
      expect(JSON.stringify(value)).not.toMatch(
        /SECRET_|scheduled-app|LHR|17 21 15|cpu_time|aaaaaaaaaaaaaaaa|bbbbbbbbbbbbbbbb|traceDetails/
      )
    }
  })

  it('drops malformed inspector fields independently and never forwards arbitrary source keys', async () => {
    serveEvents([
      otelEvent(
        'root',
        T0,
        1,
        {},
        {
          cloudflare: {
            handler_type: 'scheduled',
            script_name: '../SECRET_ADMIN',
            ray_id: 'SECRET_RAY',
            outcome: 'SECRET',
            colo: 'LHR'
          },
          faas: { cron: 'SECRET_CRON', invocation_id: 'SECRET_ID' },
          wall_time_ms: -2,
          cpu_time_ms: 'SECRET_CPU',
          'http.response.status_code': 999,
          secret: 'SECRET'
        }
      )
    ])
    const result = await call({ trace_id: TRACE_ID }, true)
    expect(result._meta?.['cloudflare.com/traceDetails']).toEqual([
      { id: 'root', fields: { 'cloudflare.handler_type': 'scheduled', 'cloudflare.colo': 'LHR' } }
    ])
    expect(JSON.stringify(result)).not.toContain('SECRET')
  })

  it('leaves out logs, span events and non-allowlisted span attributes', async () => {
    serveEvents([
      otelEvent('root', T0, 10, {}, { 'http.request.header.authorization': 'Bearer SECRET_ATTR' }),
      {
        ...otelEvent('log', T0 + 1, 0, { type: 'log', message: 'SECRET_LOG' }),
        source: 'SECRET_LOG'
      },
      otelEvent('evt', T0 + 2, 0, {
        type: 'span_event',
        parentSpanId: 'root',
        message: 'SECRET_EVENT'
      })
    ])
    const result = await call({ trace_id: TRACE_ID })
    expect(trace(result).spans.map((span) => span.id)).toEqual(['root'])
    const everything = JSON.stringify(result)
    expect(everything).not.toMatch(/SECRET_|authorization/)
  })

  it.each([true, false])('omits request paths and unrelated events (view: %s)', async (view) => {
    serveEvents([
      otelEvent('a', T0, 3, { spanName: 'fetch /SECRET_PATH?key=SECRET_QUERY' }),
      otelEvent('b', T0 + 1, 2, { spanName: 'GET https://example.test/SECRET_PATH' }),
      otelEvent('c', T0 + 2, 1, { spanName: 'inventory.lookup' }),
      otelEvent('d', T0 + 3, 1, { traceId: 'c'.repeat(32), spanName: 'SECRET_OTHER' }),
      otelEvent('e', T0 + 4, 1, { traceId: undefined, spanName: 'SECRET_MISSING' }),
      otelEvent('https://example.test/SECRET_ID', T0 + 5, 1)
    ])
    const result = await call({ trace_id: TRACE_ID }, view)
    expect(trace(result).spans.map((span) => span.name)).toEqual([
      'fetch',
      'GET',
      'inventory.lookup'
    ])
    expect(JSON.stringify(result)).not.toContain('SECRET_')
  })

  it('keeps nanosecond durations and does not treat an unset status as success', async () => {
    const start = BigInt(T0) * 1_000_000n
    serveEvents([
      otelEvent('root', T0, 0, {
        spanName: 'POST https://example.test/SECRET_PATH?token=SECRET_QUERY',
        spanStatus: 'unset',
        startTimeNs: String(start),
        endTimeNs: String(start + 100n)
      })
    ])
    const result = await call({ trace_id: TRACE_ID }, true)
    expect(trace(result).spans[0]).toMatchObject({ durationMs: 0.0001, status: 'unknown' })
    expect(JSON.stringify(result)).not.toContain('SECRET_')
  })

  it('reports incomplete telemetry instead of claiming there were no spans', async () => {
    server.use(http.post(QUERY_PATH, () => HttpResponse.json({ success: true, result: {} })))
    const result = await call({ trace_id: TRACE_ID })
    expect(result.isError).toBe(true)
    expect(result).not.toHaveProperty('structuredContent')
  })

  it('cuts a long span name without splitting an emoji', async () => {
    // 119 characters, then an emoji whose two halves straddle the 120-character cut.
    serveEvents([otelEvent('root', T0, 10, { spanName: `${'a'.repeat(119)}😀 tail` })])
    const [span] = trace(await call({ trace_id: TRACE_ID })).spans
    expect(span.name).toBe(`${'a'.repeat(119)}…`)
    expect(span.name).not.toContain('\uFFFD')
  })

  it('reads every span when the trace’s logs outnumber them', async () => {
    // As the API does: apply the request's equality filters, then its limit, to the trace's events in order.
    const spans = [
      otelEvent('root', T0, 100),
      otelEvent('a', T0 + 10, 40, { parentSpanId: 'root' }),
      otelEvent('b', T0 + 60, 30, { parentSpanId: 'root' })
    ]
    const logs = Array.from({ length: 150 }, (_, i) =>
      otelEvent(`log${i}`, T0 + i, 0, { type: 'log', message: `line ${i}` })
    )
    const stored = [...logs, ...spans]
    server.use(
      http.post(QUERY_PATH, async ({ request }) => {
        const body = z
          .object({
            limit: z.number(),
            parameters: z.object({
              filters: z.array(
                z.object({ key: z.string(), operation: z.string(), value: z.string() })
              )
            })
          })
          .parse(await request.json())
        const field = (event: (typeof stored)[number], key: string) =>
          key.startsWith('$metadata.')
            ? (event.$metadata as Record<string, unknown>)[key.slice('$metadata.'.length)]
            : undefined
        const events = stored
          .filter((event) =>
            body.parameters.filters.every(
              (filter) => filter.operation === 'eq' && field(event, filter.key) === filter.value
            )
          )
          .slice(0, body.limit)
        return HttpResponse.json({
          success: true,
          errors: [],
          messages: [],
          result: { events: { events, count: events.length } }
        })
      })
    )
    const out = trace(await call({ trace_id: TRACE_ID }))
    expect(out.spans.map((span) => span.id)).toEqual(['root', 'a', 'b'])
    expect(out.limitations).toEqual([])
  })

  it('shows each span at most once in a cyclic trace and flags the broken hierarchy', async () => {
    serveEvents([
      otelEvent('a', T0, 10, { parentSpanId: 'b' }),
      otelEvent('b', T0 + 1, 5, { parentSpanId: 'a' })
    ])
    const out = trace(await call({ trace_id: TRACE_ID }))
    expect(out.spans.map((s) => s.id)).toEqual(['a', 'b'])
    expect(out.limitations.join(' ')).toMatch(/cycle/)
  })

  it('says so when the trace has no spans', async () => {
    serveEvents([])
    const result = await call({ trace_id: TRACE_ID })
    expect(result.isError).not.toBe(true)
    expect(trace(result)).toMatchObject({ kind: 'workers_trace', traceId: TRACE_ID, spans: [] })
    expect(trace(result).limitations.length).toBeGreaterThan(0)
  })

  it('does not imply a full page is the complete trace', async () => {
    const events = Array.from({ length: 100 }, (_, i) => otelEvent(String(i), T0 + i, 1))
    const requests = serveEvents(events)
    const out = trace(await call({ trace_id: TRACE_ID }))
    expect(requests).toMatchObject([{ limit: 100 }])
    expect(out.spans).toHaveLength(100)
    expect(out.limitations).toContain('Read 100 spans. Some spans may be missing.')
  })

  it('keeps spans whose parent is missing and names the gap', async () => {
    serveEvents([
      otelEvent('root', T0, 100),
      otelEvent('orphan', T0 + 20, 5, { parentSpanId: 'never-arrived' })
    ])
    const out = trace(await call({ trace_id: TRACE_ID }))
    expect(out.spans.map((span) => span.id)).toEqual(['root', 'orphan'])
    expect(out.spans.every((span) => span.depth === 0)).toBe(true)
    expect(out.limitations.length).toBeGreaterThan(0)
  })

  it('asks for account_id, sending nothing, when the session has several accounts', async () => {
    const other = 'abcdefabcdefabcdefabcdefabcdef12'
    mockIdentityProbe({
      user: { id: 'user-1', email: 'user@example.com' },
      accounts: [
        { id: ACCOUNT_ID, name: 'Trace tests' },
        { id: other, name: 'Trace staging' }
      ]
    })
    const accounts: string[] = []
    serveEvents([otelEvent('root', T0, 10)], [], accounts)

    const result = await call({ trace_id: TRACE_ID })

    expect(result.isError).toBe(true)
    expect(result).not.toHaveProperty('structuredContent')
    expect(result.content?.[0]?.text).toContain('No account selected. Pass account_id')
    expect(result.content?.[0]?.text).toContain(other)
    expect(accounts).toEqual([])
  })

  it.each([
    ['not the expected shape', () => HttpResponse.json({ success: true, result: {} })],
    [
      'over 1 MB',
      () =>
        HttpResponse.json({
          success: true,
          result: {
            events: { events: [otelEvent('root', T0, 10, {}, { pad: 'x'.repeat(1_100_000) })] }
          }
        })
    ]
  ])('says it cannot read an answer %s, without a trace', async (_, answer) => {
    server.use(http.post(QUERY_PATH, answer))
    const result = await call({ trace_id: TRACE_ID })
    expect(result.isError).toBe(true)
    expect(result).not.toHaveProperty('structuredContent')
    expect(result.content?.[0]?.text).toContain('Try a narrower from/to window.')
  })

  it.each([
    [
      503,
      () =>
        HttpResponse.json(cfError([{ code: 10001, message: 'Internal error' }]), { status: 503 }),
      'returned HTTP 503.'
    ],
    [
      429,
      () =>
        HttpResponse.json(cfError([{ code: 971, message: 'Please wait' }]), {
          status: 429,
          headers: { 'Retry-After': '60' }
        }),
      'asks to wait 60 seconds'
    ]
  ])(
    'makes a %i answer a tool error, not a refusal, without a trace',
    async (status, answer, says) => {
      server.use(http.post(QUERY_PATH, answer))
      const result = await call({ trace_id: TRACE_ID })
      expect(result.isError).toBe(true)
      expect(result).not.toHaveProperty('structuredContent')
      const text = result.content?.[0]?.text ?? ''
      expect(text).toContain(String(status))
      expect(text).toContain(says)
      expect(text).not.toContain('Workers Observability Read')
    }
  )

  it('lists a plain tool and answers in JSON to a client without MCP Apps', async () => {
    serveEvents([otelEvent('root', T0, 10)])
    const listed = await parseMcpResult(
      await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url }))
    )
    const tool = listed.result?.tools?.find((t) => t.name === 'workers_trace')
    expect(tool).toMatchObject({ description: WORKERS_TRACE_DESCRIPTION_WITHOUT_VIEW })
    expect(tool).not.toHaveProperty('_meta.ui')

    const result = await call({ trace_id: TRACE_ID })
    expect(result._meta?.[TRACE_DASHBOARD_META]).toBeUndefined()
    expect(JSON.parse(result.content?.[0]?.text ?? '')).toEqual(trace(result))
  })

  function denyQuery() {
    server.use(
      http.post(QUERY_PATH, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
  }

  async function oauthTrace(scopes: string[], target = url) {
    const token = await connectWithOAuth(['user:read', 'account:read', ...scopes], {
      id: ACCOUNT_ID,
      name: 'Trace tests'
    })
    return exports.default.fetch(
      modernMcpRequest(
        token,
        'tools/call',
        {
          name: 'workers_trace',
          arguments: { trace_id: TRACE_ID }
        },
        { url: target, mcpApps: true }
      )
    )
  }

  it('returns an accepted trace without asking for a scope first', async () => {
    const requests = serveEvents([otelEvent('root', T0, 551)])
    const response = await oauthTrace([])
    expect(response.status).toBe(200)
    expect(response.headers.has('WWW-Authenticate')).toBe(false)
    const { result } = await parseMcpResult(response)
    expect(result?.structuredContent?.spans).toHaveLength(1)
    expect(requests).toEqual([expect.objectContaining({ dry: true })])
  })

  it('asks for Workers Observability Read, not write, after a refused trace query', async () => {
    denyQuery()
    const response = await oauthTrace([])
    expect(response.status).toBe(403)
    const challenge = response.headers.get('WWW-Authenticate')
    expect(challenge).toContain('insufficient_scope')
    expect(challenge).toContain('workers-observability.read')
    expect(challenge).not.toContain('workers-observability.write')
  })

  it('keeps the read preference in a tool challenge with the updated telemetry schema', async () => {
    await seedSpec({
      '/accounts/{account_id}/workers/observability/telemetry/query': {
        post: {
          'x-api-token-group': [
            'Observability Write',
            'Observability Read',
            'Workers Metadata Read-Only',
            'Workers Observability Write',
            'Workers Observability Read'
          ]
        }
      }
    })
    denyQuery()
    const target = new URL(url)
    target.searchParams.set('scopeChallenge', 'tool')
    const { result } = await parseMcpResult(await oauthTrace([], target.href))
    expect(result?.isError).toBe(true)
    expect(result?._meta?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining('scope="user:read account:read workers-observability.read"')
    ])
  })

  it.each([
    'workers-observability.read',
    'workers-observability.write',
    'workers-scripts.metadata_read'
  ])('does not ask for more access when a trace is refused with %s', async (scope) => {
    denyQuery()
    const response = await oauthTrace([scope])
    expect(response.headers.has('WWW-Authenticate')).toBe(false)
    const { result } = await parseMcpResult(response)
    expect(result?.isError).toBe(true)
    expect(result?._meta?.['mcp/www_authenticate']).toBeUndefined()
  })

  it('explains a denied query without a fabricated trace', async () => {
    denyQuery()
    const result = await call({ trace_id: TRACE_ID })
    expect(result.isError).toBe(true)
    expect(result).not.toHaveProperty('structuredContent')
    expect(result.content?.[0]?.text).toContain('Workers Observability Read')
  })
})
