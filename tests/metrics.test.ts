import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AuthUser,
  DocsSearch,
  MetricsEventIndexId,
  MetricsError,
  McpEventsCall,
  McpEventsCallback,
  MetricsTracker,
  ResponseSchemaMismatch,
  ToolCall,
  protocolVersionHeader,
  toolCallClient,
  userAgentProduct
} from '../src/metrics'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { clearSpec, seedSpec } from './helpers/spec'
import {
  MCP_URL,
  callTool,
  mcpToolCallRequest,
  modernMcpRequest,
  parseMcpResult,
  toolText
} from './helpers/mcp'
import { server } from './setup/msw'

const SERVER_INFO = { name: 'cloudflare-api', version: '0.1.0' }

describe('ToolCall', () => {
  it('maps a successful tool call to the correct datapoint', () => {
    const event = new ToolCall({ userId: 'user-1', toolName: 'execute' })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.indexes).toEqual([MetricsEventIndexId.TOOL_CALL])
    // blob1/blob2 reserved for server name/version, blob3=userId, blob4=toolName
    expect(dp.blobs).toEqual(['cloudflare-api', '0.1.0', 'user-1', 'execute'])
    // double1 = errorCode (undefined when success)
    expect(dp.doubles).toEqual([undefined])
  })

  it('includes the errorCode for failed tool calls', () => {
    const event = new ToolCall({ userId: 'user-1', toolName: 'search', errorCode: -32602 })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.doubles?.[0]).toBe(-32602)
  })

  it('puts the client in blob5-blob10, keeping the shared slots in place', () => {
    const event = new ToolCall({
      userId: 'user-1',
      toolName: 'execute',
      client: {
        name: 'claude-code',
        version: '2.1.0',
        userAgent: 'claude-code/2.1.0',
        protocol: '2026-07-28',
        mode: 'codemode',
        connection: 'oauth'
      }
    })
    event.serverInfo = SERVER_INFO

    expect(event.toDataPoint().blobs).toEqual([
      'cloudflare-api',
      '0.1.0',
      'user-1',
      'execute',
      'claude-code', // blob5 client name
      '2.1.0', // blob6 client version
      'claude-code/2.1.0', // blob7 User-Agent product
      '2026-07-28', // blob8 protocol
      'codemode', // blob9 tool mode
      'oauth' // blob10 connection kind
    ])
  })

  it('puts the error kind in blob11 and the HTTP status in double2 for a failed call', () => {
    const event = new ToolCall({
      toolName: 'd1_list',
      errorCode: -1,
      client: { protocol: '2025', mode: 'direct', connection: 'oauth' },
      error: { kind: 'refused_missing_scope', status: 403 }
    })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.blobs?.slice(7)).toEqual(['2025', 'direct', 'oauth', 'refused_missing_scope'])
    expect(dp.doubles).toEqual([-1, 403])
  })

  it('keeps blob11 in place for a failure without a client, and writes 0 with no status', () => {
    const event = new ToolCall({
      toolName: 'execute',
      errorCode: -1,
      error: { kind: 'code_error' }
    })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.blobs).toEqual([
      'cloudflare-api',
      '0.1.0',
      null,
      'execute',
      null,
      null,
      null,
      null,
      null,
      null,
      'code_error'
    ])
    expect(dp.doubles).toEqual([-1, 0])
  })

  it('records an error code without a kind as other', () => {
    const event = new ToolCall({ toolName: 'search', errorCode: -32602 })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.blobs?.[10]).toBe('other')
    expect(dp.doubles).toEqual([-32602, 0])
  })

  it('writes null for client fields it does not know', () => {
    const event = new ToolCall({
      toolName: 'execute',
      client: { protocol: '2025', mode: 'direct', connection: 'direct' }
    })
    event.serverInfo = SERVER_INFO

    expect(event.toDataPoint().blobs).toEqual([
      'cloudflare-api',
      '0.1.0',
      null,
      'execute',
      null,
      null,
      null,
      '2025',
      'direct',
      'direct'
    ])
  })
})

describe('userAgentProduct', () => {
  it('keeps only the first product token', () => {
    expect(userAgentProduct('claude-code/2.1.0 (darwin; arm64) node/22')).toBe('claude-code/2.1.0')
    expect(userAgentProduct('  Cursor/1.2  ')).toBe('Cursor/1.2')
  })

  it('returns undefined for a missing or blank User-Agent', () => {
    expect(userAgentProduct(null)).toBeUndefined()
    expect(userAgentProduct('   ')).toBeUndefined()
  })

  it('caps the token at 128 characters', () => {
    expect(userAgentProduct('x'.repeat(500))).toHaveLength(128)
  })
})

describe('protocolVersionHeader', () => {
  it('keeps a protocol version the SDK supports', () => {
    expect(protocolVersionHeader('2025-06-18')).toBe('2025-06-18')
    expect(protocolVersionHeader(' 2025-03-26 ')).toBe('2025-03-26')
  })

  it('drops a missing, blank or unsupported version', () => {
    expect(protocolVersionHeader(null)).toBeUndefined()
    expect(protocolVersionHeader('')).toBeUndefined()
    expect(protocolVersionHeader('1999-01-01')).toBeUndefined()
    expect(protocolVersionHeader('x'.repeat(500))).toBeUndefined()
  })
})

describe('toolCallClient', () => {
  const request = {
    mode: 'codemode',
    connection: 'oauth',
    userAgent: 'node/22.1.0'
  } as const

  function contextWith(envelope: Record<string, unknown> | undefined) {
    return { mcpReq: { envelope } } as unknown as Parameters<typeof toolCallClient>[1]
  }

  it('prefers the 2026-07-28 envelope clientInfo and protocol version', () => {
    const ctx = contextWith({
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'Claude Code', version: '2.1.0' }
    })

    expect(toolCallClient(request, ctx)).toEqual({
      name: 'Claude Code',
      version: '2.1.0',
      userAgent: 'node/22.1.0',
      protocol: '2026-07-28',
      mode: 'codemode',
      connection: 'oauth'
    })
  })

  it('names a 2026-07-28 client whose clientInfo has no version', () => {
    const ctx = contextWith({ 'io.modelcontextprotocol/clientInfo': { name: 'Claude Code' } })

    expect(toolCallClient(request, ctx)).toMatchObject({ name: 'Claude Code', version: undefined })
  })

  it('falls back to the User-Agent for a 2025-era call', () => {
    expect(toolCallClient(request, contextWith(undefined))).toMatchObject({
      name: 'node',
      version: '22.1.0',
      protocol: '2025'
    })
  })

  it("records a 2025-era call's MCP-Protocol-Version, and prefers the envelope's", () => {
    const legacy = { ...request, protocolVersion: '2025-06-18' }
    expect(toolCallClient(legacy, contextWith(undefined)).protocol).toBe('2025-06-18')
    const ctx = contextWith({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28' })
    expect(toolCallClient(legacy, ctx).protocol).toBe('2026-07-28')
  })

  it('tolerates a missing context and a non-string clientInfo', () => {
    expect(toolCallClient({ mode: 'direct', connection: 'direct' })).toEqual({
      name: undefined,
      version: undefined,
      userAgent: undefined,
      protocol: '2025',
      mode: 'direct',
      connection: 'direct'
    })
    const ctx = contextWith({ 'io.modelcontextprotocol/clientInfo': { name: 42 } })
    expect(toolCallClient(request, ctx).name).toBe('node')
  })

  it.each([
    ['node', 'node', undefined],
    ['foo/', 'foo', undefined],
    ['/1.0', undefined, undefined],
    ['foo/1.0/beta', 'foo', '1.0/beta']
  ])('splits the User-Agent %j into name %j and version %j', (userAgent, name, version) => {
    expect(toolCallClient({ ...request, userAgent })).toMatchObject({ name, version })
  })
})

describe('AuthUser', () => {
  it('maps userId and errorMessage', () => {
    const event = new AuthUser({ userId: 'user-1', errorMessage: 'denied' })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.indexes).toEqual([MetricsEventIndexId.AUTH_USER])
    expect(dp.blobs).toEqual(['cloudflare-api', '0.1.0', 'user-1', 'denied'])
  })
})

describe('ResponseSchemaMismatch', () => {
  it('keeps the shared slots and puts mismatch fields in the later ones', () => {
    const event = new ResponseSchemaMismatch({
      userId: 'user-1',
      toolName: 'get_zones_dns_records',
      method: 'GET',
      pathTemplate: '/zones/{zone_id}/dns_records',
      product: 'dns_records',
      forgeTool: 'dns_records_list',
      responseKey: '200',
      specRevision: 'cloudflare/api-schemas@933e9f6',
      status: 200,
      errorCount: 3,
      counted: true,
      sampleInterval: 4,
      first: {
        keyword: 'required',
        schemaLocation: '#/components/schemas/dns-records_dns-record-response/required',
        instancePath: '/result/*'
      }
    })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.indexes).toEqual([MetricsEventIndexId.RESPONSE_SCHEMA_MISMATCH])
    expect(dp.indexes).toEqual(['response_schema_mismatch'])
    expect(dp.blobs).toEqual([
      'cloudflare-api', // blob1 server name
      '0.1.0', // blob2 server version
      'user-1', // blob3 userId
      'get_zones_dns_records', // blob4 toolName
      'GET', // blob5 method
      '/zones/{zone_id}/dns_records', // blob6 path template
      'dns_records', // blob7 product
      'dns_records_list', // blob8 forge tool
      '200', // blob9 response key
      'required', // blob10 keyword
      '#/components/schemas/dns-records_dns-record-response/required', // blob11 schema location
      '/result/*', // blob12 instance path
      'cloudflare/api-schemas@933e9f6' // blob13 spec revision
    ])
    // double1 errorCode 0, double2 status, double3 count, double4 sample interval, double5 counted
    expect(dp.doubles).toEqual([0, 200, 3, 4, 1])
  })

  it('writes null for an absent user or spec revision, keeping later positions in place', () => {
    const event = new ResponseSchemaMismatch({
      toolName: 't',
      method: 'GET',
      pathTemplate: '/p',
      product: 'p',
      forgeTool: 't_list',
      responseKey: 'default',
      specRevision: null,
      status: 500,
      errorCount: 1,
      counted: false,
      sampleInterval: 1,
      first: {
        keyword: 'type',
        schemaLocation: '#/responses/default/schema/type',
        instancePath: '/'
      }
    })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.blobs?.[2]).toBeNull()
    expect(dp.blobs?.[7]).toBe('t_list')
    expect(dp.blobs?.[8]).toBe('default')
    expect(dp.blobs?.[12]).toBeNull()
    expect(dp.doubles).toEqual([0, 500, 1, 1, 0])
  })
})

function slots(dp: AnalyticsEngineDataPoint) {
  return Object.fromEntries([
    ...(dp.blobs ?? []).map((value, i) => [`blob${i + 1}`, value]),
    ...(dp.doubles ?? []).map((value, i) => [`double${i + 1}`, value])
  ])
}

describe('McpEventsCall', () => {
  const client = {
    name: 'codex',
    version: '1.2.0',
    userAgent: 'codex/1.2.0',
    protocol: '2026-07-28',
    mode: 'direct',
    connection: 'oauth'
  } as const

  function dataPoint(call: ConstructorParameters<typeof McpEventsCall>[0]) {
    const event = new McpEventsCall(call)
    event.serverInfo = SERVER_INFO
    return event.toDataPoint()
  }

  it('puts a successful subscribe in the tool_call slots, with the event name last', () => {
    const dp = dataPoint({
      userId: 'user-1',
      method: 'events/subscribe',
      client,
      eventName: 'cloudflare.alert.workers_observability_real_time_issue'
    })

    expect(dp.indexes).toEqual(['mcp_events_call'])
    expect(slots(dp)).toEqual({
      blob1: 'cloudflare-api',
      blob2: '0.1.0',
      blob3: 'user-1',
      blob4: 'events/subscribe',
      blob5: 'codex',
      blob6: '1.2.0',
      blob7: 'codex/1.2.0',
      blob8: '2026-07-28',
      blob9: 'direct',
      blob10: 'oauth',
      blob11: null,
      blob12: null,
      blob13: 'cloudflare.alert.workers_observability_real_time_issue',
      double1: 0,
      double2: 0
    })
  })

  it('fills the client slots with nulls when there is no client, and names no event for a list', () => {
    const dp = dataPoint({ method: 'events/list' })

    expect(dp.blobs).toEqual([
      'cloudflare-api',
      '0.1.0',
      null,
      'events/list',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null
    ])
    expect(dp.doubles).toEqual([0, 0])
  })

  it.each([
    [{ kind: 'not_found' }, -32_011, ['not_found', null], 0],
    [{ kind: 'forbidden' }, -32_012, ['forbidden', null], 0],
    [{ kind: 'forbidden', status: 403 }, -32_012, ['forbidden', null], 403],
    [
      { kind: 'callback_endpoint', reason: 'tls_error' },
      -32_015,
      ['callback_endpoint', 'tls_error'],
      0
    ],
    [{ kind: 'api_error', status: 503 }, -32_603, ['api_error', null], 503],
    [{ kind: 'internal' }, -32_603, ['internal', null], 0]
  ] as const)('records the failure %j', (error, code, [kind, detail], status) => {
    const dp = dataPoint({
      method: 'events/subscribe',
      client,
      eventName: 'cloudflare.alert.x',
      failure: { error, code }
    })

    expect(dp.blobs?.slice(10)).toEqual([kind, detail, 'cloudflare.alert.x'])
    expect(dp.doubles).toEqual([code, status])
  })

  it('clips an event name to 128 characters', () => {
    const dp = dataPoint({
      method: 'events/unsubscribe',
      eventName: `cloudflare.alert.${'a'.repeat(300)}`
    })

    expect(dp.blobs?.[12]).toHaveLength(128)
  })
})

describe('McpEventsCallback', () => {
  const subscriptionId = `sub_${'a'.repeat(64)}`

  it('puts a delivery in the callback slots with no user', () => {
    const event = new McpEventsCallback({
      outcome: 'delivered',
      alertType: 'workers_observability_real_time_issue',
      subscriptionId,
      ansStatus: 204,
      subscriberStatus: 202,
      latencyMs: 87
    })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.indexes).toEqual(['mcp_events_callback'])
    expect(slots(dp)).toEqual({
      blob1: 'cloudflare-api',
      blob2: '0.1.0',
      blob3: null,
      blob4: 'delivered',
      blob5: null,
      blob6: 'workers_observability_real_time_issue',
      blob7: subscriptionId,
      double1: 204,
      double2: 202,
      double3: 87
    })
  })

  it('names the mismatched field and keeps the subscriber doubles at 0', () => {
    const event = new McpEventsCallback({
      outcome: 'mismatch',
      detail: 'policy_id',
      alertType: 'workers_observability_real_time_issue',
      subscriptionId,
      ansStatus: 403
    })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.blobs?.slice(3)).toEqual([
      'mismatch',
      'policy_id',
      'workers_observability_real_time_issue',
      subscriptionId
    ])
    expect(dp.doubles).toEqual([403, 0, 0])
  })

  it('leaves the subscription slots null when the path matched none', () => {
    const event = new McpEventsCallback({ outcome: 'unknown_path', ansStatus: 404 })
    event.serverInfo = SERVER_INFO
    const dp = event.toDataPoint()

    expect(dp.blobs).toEqual(['cloudflare-api', '0.1.0', null, 'unknown_path', null, null, null])
    expect(dp.doubles).toEqual([404, 0, 0])
  })
})

describe('DocsSearch', () => {
  const client = {
    name: 'claude-code',
    version: '2.1.0',
    userAgent: 'claude-code/2.1.0',
    protocol: '2026-07-28',
    mode: 'codemode',
    connection: 'oauth'
  } as const

  function dataPoint(search: ConstructorParameters<typeof DocsSearch>[0]) {
    const event = new DocsSearch(search)
    event.serverInfo = SERVER_INFO
    return event.toDataPoint()
  }

  it('puts a search with results in the tool_call slots, with the outcome after the client', () => {
    const dp = dataPoint({
      userId: 'user-1',
      client,
      resultCount: 3,
      topUrl: 'https://developers.cloudflare.com/workers/runtime-apis/kv/',
      latencyMs: 412,
      queryLength: 26
    })

    expect(dp.indexes).toEqual(['docs_search'])
    expect(slots(dp)).toEqual({
      blob1: 'cloudflare-api',
      blob2: '0.1.0',
      blob3: 'user-1',
      blob4: 'docs',
      blob5: 'claude-code',
      blob6: '2.1.0',
      blob7: 'claude-code/2.1.0',
      blob8: '2026-07-28',
      blob9: 'codemode',
      blob10: 'oauth',
      blob11: 'ok',
      blob12: null,
      blob13: 'https://developers.cloudflare.com/workers/runtime-apis/kv/',
      double1: 0,
      double2: 3,
      double3: 412,
      double4: 26
    })
  })

  it('records a search with no results as empty, with nulls for the missing client and URL', () => {
    const dp = dataPoint({ resultCount: 0, latencyMs: 90, queryLength: 5 })

    expect(dp.blobs).toEqual([
      'cloudflare-api',
      '0.1.0',
      null,
      'docs',
      null,
      null,
      null,
      null,
      null,
      null,
      'empty',
      null,
      null
    ])
    expect(dp.doubles).toEqual([0, 0, 90, 5])
  })

  it.each(['not_configured', 'invalid_response', 'search_failed'] as const)(
    'records the failure %s',
    (error) => {
      const dp = dataPoint({ client, resultCount: 0, latencyMs: 7, queryLength: 12, error })

      expect(dp.blobs?.slice(10)).toEqual(['error', error, null])
      expect(dp.doubles).toEqual([-1, 0, 7, 12])
    }
  )

  it("drops the top URL's query and fragment and clips it to 256 characters", () => {
    const long = `https://developers.cloudflare.com/${'a'.repeat(300)}`
    expect(
      dataPoint({
        resultCount: 1,
        topUrl: 'https://developers.cloudflare.com/r2/?q=secret#frag',
        latencyMs: 1,
        queryLength: 1
      }).blobs?.[12]
    ).toBe('https://developers.cloudflare.com/r2/')
    expect(
      dataPoint({ resultCount: 1, topUrl: long, latencyMs: 1, queryLength: 1 }).blobs?.[12]
    ).toHaveLength(256)
  })
})

describe('MetricsEvent guards', () => {
  it('throws when server info is not set', () => {
    const event = new ToolCall({ toolName: 'execute' })
    expect(() => event.toDataPoint()).toThrow(MetricsError)
  })

  it('rejects attempts to set reserved blobs', () => {
    const event = new ToolCall({ toolName: 'execute' })
    event.serverInfo = SERVER_INFO
    expect(() => event.mapBlobs({ blob1: 'nope' })).toThrow(MetricsError)
  })
})

describe('MetricsTracker', () => {
  afterEach(() => vi.restoreAllMocks())

  it('writes a datapoint to the real binding with server info injected', () => {
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const tracker = new MetricsTracker(env.MCP_METRICS, SERVER_INFO)

    tracker.logEvent(new ToolCall({ userId: 'user-1', toolName: 'execute' }))

    expect(writeSpy).toHaveBeenCalledTimes(1)
    expect(writeSpy).toHaveBeenCalledWith({
      indexes: [MetricsEventIndexId.TOOL_CALL],
      blobs: ['cloudflare-api', '0.1.0', 'user-1', 'execute'],
      doubles: [undefined]
    })
  })

  it('is a no-op when the binding is missing', () => {
    const tracker = new MetricsTracker(undefined, SERVER_INFO)
    expect(() => tracker.logEvent(new ToolCall({ toolName: 'execute' }))).not.toThrow()
  })

  it('records an errorCode for a tool call that failed (isError result)', () => {
    const event = new ToolCall({ userId: 'user-1', toolName: 'execute', errorCode: -1 })
    event.serverInfo = SERVER_INFO
    expect(event.toDataPoint().doubles?.[0]).toBe(-1)
  })

  it('swallows write errors so tool calls are never broken by metrics', () => {
    vi.spyOn(env.MCP_METRICS, 'writeDataPoint').mockImplementation(() => {
      throw new Error('AE down')
    })
    const tracker = new MetricsTracker(env.MCP_METRICS, SERVER_INFO)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => tracker.logEvent(new ToolCall({ toolName: 'execute' }))).not.toThrow()
    expect(errSpy).toHaveBeenCalled()
  })
})

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'test-api-token-metrics'

/**
 * Worker-seam coverage for attachMetrics in src/server.ts: a real tools/call
 * for `execute` must emit a tool_call datapoint through the real MCP_METRICS
 * binding. This exercises the production emission path (userId-from-props,
 * logResult, errorCodeOf) that the unit tests above never touch.
 */
describe('tool_call emission via the real worker', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    await clearKv(env.OAUTH_KV)
    await clearSpec()
  })

  function findToolCall(spy: ReturnType<typeof vi.spyOn>) {
    return (spy.mock.calls as unknown[][])
      .map(
        (args) =>
          args[0] as { indexes?: string[]; blobs?: Array<string | null>; doubles?: number[] }
      )
      .find((dp) => dp?.indexes?.[0] === 'tool_call')
  }

  it('emits a tool_call datapoint on a successful execute', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/tokens/verify`, () =>
        HttpResponse.json(cfSuccess({ id: 'token-1', status: 'active' }))
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/tokens/verify" })`
    })

    const dp = findToolCall(writeSpy)
    expect(dp).toBeTruthy()
    expect(dp!.blobs?.[3]).toBe('execute') // blob4 = toolName
    expect(dp!.doubles?.[0]).toBeUndefined() // success -> no errorCode
  })

  it('emits a tool_call datapoint from the direct tools', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'accounts_list', {})
    const request = new Request(`${MCP_URL}?codemode=false`, base)

    const result = await parseMcpResult(await exports.default.fetch(request))

    expect(result.result?.isError).toBeFalsy()
    const dp = findToolCall(writeSpy)
    expect(dp).toBeTruthy()
    expect(dp!.blobs?.[3]).toBe('accounts_list')
    expect(dp!.doubles?.[0]).toBeUndefined()
  })

  it('names a 2025-era client by its User-Agent', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'accounts_list', {})
    base.headers.set('User-Agent', 'opencode/1.4.2 (darwin)')
    const request = new Request(`${MCP_URL}?codemode=false`, base)

    await parseMcpResult(await exports.default.fetch(request))

    // blob5..blob10: name, version, UA product, protocol, mode, connection
    expect(findToolCall(writeSpy)!.blobs?.slice(4)).toEqual([
      'opencode',
      '1.4.2',
      'opencode/1.4.2',
      '2025',
      'direct',
      'direct'
    ])
  })

  it("records a 2025-era client's MCP-Protocol-Version header", async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'accounts_list', {})
    base.headers.set('MCP-Protocol-Version', '2025-06-18')

    await parseMcpResult(
      await exports.default.fetch(new Request(`${MCP_URL}?codemode=false`, base))
    )

    expect(findToolCall(writeSpy)!.blobs?.[7]).toBe('2025-06-18') // blob8 = protocol
  })

  it('names a 2026-07-28 client by its envelope clientInfo', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await exports.default.fetch(
      modernMcpRequest(
        API_TOKEN,
        'tools/call',
        { name: 'execute', arguments: { code: 'async () => 1' } },
        { headers: { 'User-Agent': 'node' } }
      )
    )

    expect(findToolCall(writeSpy)!.blobs?.slice(4)).toEqual([
      'cloudflare-mcp-tests',
      '1.0.0',
      'node',
      '2026-07-28',
      'codemode',
      'direct'
    ])
  })

  it('records errorCode -1 when the tool returns an isError result', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    // Throwing inside the executed code makes the execute tool return isError.
    await callTool(API_TOKEN, 'execute', {
      code: `async () => { throw new Error("boom") }`
    })

    const dp = findToolCall(writeSpy)
    expect(dp).toBeTruthy()
    expect(dp!.blobs?.[3]).toBe('execute')
    expect(dp!.doubles?.[0]).toBe(-1) // isError -> -1
    expect(dp!.blobs?.[10]).toBe('code_error') // blob11 = error kind
    expect(dp!.doubles?.[1]).toBe(0) // double2 = no API status
  })

  it('records why execute failed: the API status of the request the code ended with', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/d1/database`, () =>
        HttpResponse.json(cfError([{ code: 7500, message: 'Internal error' }]), { status: 500 })
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/d1/database" })`
    })

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[10]).toBe('api_5xx')
    expect(dp.doubles?.slice(0, 2)).toEqual([-1, 500])
  })

  it('records a refused execute request as a refusal', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/d1/database`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/d1/database" })`
    })

    // A directly resolved token: Cloudflare refused it, and no scope would help.
    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[10]).toBe('refused_other')
    expect(dp.doubles?.[1]).toBe(403)
  })

  it('records a GraphQL refusal, which Cloudflare sends as a 200, as a 403', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({ data: null, errors: [{ message: 'authorization denied' }] })
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { __typename } }" } })`
    })

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[10]).toBe('refused_other') // a directly resolved token
    expect(dp.doubles?.[1]).toBe(403)
  })

  it('records a failed GraphQL query that is not a refusal with its own status', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json({ data: null, errors: [{ message: 'totally broken' }] })
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { __typename } }" } })`
    })

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[10]).toBe('api_other')
    expect(dp.doubles?.[1]).toBe(200)
  })

  it('records a request this server refused as policy_refused', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "POST", path: "/accounts/${ACCOUNT_ID}/ai/run/bytedance/seedream-5-pro", body: {} })`
    })

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[10]).toBe('policy_refused')
    expect(dp.doubles?.[1]).toBe(0) // never sent, so no Cloudflare status
  })

  it('records an asset upload sent without an upload JWT as policy_refused', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "POST", path: "/pages/assets/check-missing", body: { hashes: ["a"] } })`
    })

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[10]).toBe('policy_refused')
    expect(dp.doubles?.[1]).toBe(0) // never sent, so no Cloudflare status
  })

  it('records code that read a missing accountId as needs_account', async () => {
    // A user token on two accounts has no account to default to.
    mockIdentityProbe({
      user: { id: 'user-1', email: 'user@example.com' },
      accounts: [
        { id: ACCOUNT_ID, name: 'Acc' },
        { id: '00000000000000000000000000000002', name: 'Other' }
      ]
    })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'execute', { code: 'async () => accountId' })

    expect(findToolCall(writeSpy)!.blobs?.[10]).toBe('needs_account')
  })

  it('records why a direct tool failed', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/zones`, () =>
        HttpResponse.json(cfError([{ code: 1000, message: 'Unavailable' }]), { status: 503 })
      )
    )
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'zones_list', {})

    await parseMcpResult(
      await exports.default.fetch(new Request(`${MCP_URL}?codemode=false`, base))
    )

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[3]).toBe('zones_list')
    expect(dp.blobs?.[10]).toBe('api_5xx')
    expect(dp.doubles?.slice(0, 2)).toEqual([-1, 503])
  })

  it('records an unknown direct tool as unknown_tool', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'no_such_tool', {})

    await parseMcpResult(
      await exports.default.fetch(new Request(`${MCP_URL}?codemode=false`, base))
    )

    expect(findToolCall(writeSpy)!.blobs?.[10]).toBe('unknown_tool')
  })

  it('records arguments a direct tool refused as invalid_arguments', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'zones_list', { query: { no_such_parameter: 1 } })

    await parseMcpResult(
      await exports.default.fetch(new Request(`${MCP_URL}?codemode=false`, base))
    )

    expect(findToolCall(writeSpy)!.blobs?.[10]).toBe('invalid_arguments')
  })

  it('records a direct tool that needs an account the session cannot pick as needs_account', async () => {
    mockIdentityProbe({
      user: { id: 'user-1', email: 'user@example.com' },
      accounts: [
        { id: ACCOUNT_ID, name: 'Acc' },
        { id: '00000000000000000000000000000002', name: 'Other' }
      ]
    })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
    const base = mcpToolCallRequest(API_TOKEN, 'd1_list', {})

    await parseMcpResult(
      await exports.default.fetch(new Request(`${MCP_URL}?codemode=false`, base))
    )

    expect(findToolCall(writeSpy)!.blobs?.[10]).toBe('needs_account')
  })

  it.each(['Number.NaN', 'Infinity', '1.5', '-5', '"500"'])(
    'keeps the error of code that threw with apiStatus %s, and records it as code_error',
    async (apiStatus) => {
      mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
      const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

      const result = await callTool(API_TOKEN, 'execute', {
        code: `async () => { throw Object.assign(new Error("boom"), { apiStatus: ${apiStatus} }) }`
      })

      expect(toolText(result)).toBe('Error: boom')
      const dp = findToolCall(writeSpy)!
      expect(dp.blobs?.[10]).toBe('code_error')
      expect(dp.doubles?.[1]).toBe(0)
    }
  )

  it.each(['execute', 'search'])(
    'records %s code that does not parse as code_error',
    async (tool) => {
      mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
      const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

      const result = await callTool(API_TOKEN, tool, { code: 'async () => { return 1 +; }' })

      expect(toolText(result)).toContain('SyntaxError')
      expect(findToolCall(writeSpy)!.blobs?.[10]).toBe('code_error')
    }
  )

  it('records a search the forge tools service failed as internal', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    vi.spyOn(env.FORGE_TOOLS, 'search').mockRejectedValue(new Error('service unavailable'))
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    const result = await callTool(API_TOKEN, 'search', { code: 'async () => 1' })

    expect(toolText(result)).toContain('service unavailable')
    expect(findToolCall(writeSpy)!.blobs?.[10]).toBe('internal')
  })

  it('records search code that threw as code_error', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callTool(API_TOKEN, 'search', { code: 'async () => { throw new Error("boom") }' })

    const dp = findToolCall(writeSpy)!
    expect(dp.blobs?.[3]).toBe('search')
    expect(dp.blobs?.[10]).toBe('code_error')
    expect(dp.doubles?.[1]).toBe(0)
  })
})

/**
 * Worker-seam coverage for the `docs` tool in both tool modes: each search
 * emits one docs_search datapoint, and none of them holds the query.
 */
describe('docs_search emission via the real worker', () => {
  const QUERY = 'customer-acme kv binding'

  afterEach(async () => {
    vi.restoreAllMocks()
    Reflect.deleteProperty(env, 'AI')
    await clearKv(env.OAUTH_KV)
  })

  function stubAi(search: () => Promise<unknown>) {
    Object.defineProperty(env, 'AI', {
      value: { autorag: () => ({ search }) },
      configurable: true
    })
  }

  const aiSearchResponse = (filenames: Array<string>) => ({
    object: 'vector_store.search_results.page',
    search_query: QUERY,
    data: filenames.map((filename, i) => ({
      file_id: `file-${i}`,
      filename,
      score: 0.9,
      attributes: {},
      content: [{ id: `chunk-${i}`, type: 'text', text: 'Some docs.' }]
    })),
    has_more: false,
    next_page: null
  })

  function docsSearches(spy: ReturnType<typeof vi.spyOn>) {
    return (spy.mock.calls as unknown[][])
      .map(
        (args) =>
          args[0] as { indexes?: string[]; blobs?: Array<string | null>; doubles?: number[] }
      )
      .filter((dp) => dp?.indexes?.[0] === 'docs_search')
  }

  async function callDirect(args: Record<string, unknown>) {
    const base = mcpToolCallRequest(API_TOKEN, 'docs', args)
    return parseMcpResult(
      await exports.default.fetch(new Request(`${MCP_URL}?codemode=false`, base))
    )
  }

  it('records a Code Mode search with its result count, top URL and query length', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    stubAi(async () => aiSearchResponse(['workers/runtime-apis/kv/index.md', 'kv/api/index.md']))
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    const result = await callTool(API_TOKEN, 'docs', { query: QUERY })

    expect(result.result?.isError).toBeFalsy()
    const [dp, ...rest] = docsSearches(writeSpy)
    expect(rest).toHaveLength(0)
    expect(dp.blobs?.[3]).toBe('docs')
    expect(dp.blobs?.[8]).toBe('codemode') // blob9 = tool mode
    expect(dp.blobs?.slice(10)).toEqual([
      'ok',
      null,
      'https://developers.cloudflare.com/workers/runtime-apis/kv/'
    ])
    expect(dp.doubles?.[0]).toBe(0)
    expect(dp.doubles?.[1]).toBe(2)
    expect(dp.doubles?.[3]).toBe(QUERY.length)
    expect(JSON.stringify(writeSpy.mock.calls)).not.toContain('customer-acme')
  })

  it('records a direct-tool search that found nothing as empty', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    stubAi(async () => aiSearchResponse([]))
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    const result = await callDirect({ query: QUERY })

    expect(result.result?.isError).toBeFalsy()
    const [dp, ...rest] = docsSearches(writeSpy)
    expect(rest).toHaveLength(0)
    expect(dp.blobs?.[8]).toBe('direct')
    expect(dp.blobs?.slice(10)).toEqual(['empty', null, null])
    expect(dp.doubles?.slice(0, 2)).toEqual([0, 0])
    expect(JSON.stringify(writeSpy.mock.calls)).not.toContain('customer-acme')
  })

  it('records a failed search and still fails the call as before', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    stubAi(async () => {
      throw Object.assign(new Error('bad request'), { status: 400 })
    })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    const result = await callDirect({ query: QUERY })

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('bad request')
    const [dp] = docsSearches(writeSpy)
    expect(dp.blobs?.slice(10)).toEqual(['error', 'search_failed', null])
    expect(dp.doubles?.[0]).toBe(-1)
    const toolCall = (writeSpy.mock.calls as unknown[][])
      .map((args) => args[0] as { indexes?: string[]; blobs?: Array<string | null> })
      .find((point) => point?.indexes?.[0] === 'tool_call')
    expect(toolCall?.blobs?.[10]).toBe('internal')
  })

  it('records a response that does not parse as invalid_response', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    stubAi(async () => ({ unexpected: true }))
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    await callDirect({ query: QUERY })

    expect(docsSearches(writeSpy)[0].blobs?.slice(10, 12)).toEqual(['error', 'invalid_response'])
  })

  it('records a search where docs search is not configured', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const writeSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')

    const result = await callTool(API_TOKEN, 'docs', { query: QUERY })

    expect(toolText(result)).toContain('not configured')
    expect(docsSearches(writeSpy)[0].blobs?.slice(10, 12)).toEqual(['error', 'not_configured'])
  })
})
