import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import schema from '../src/api-requests.schema.json'
import { UNMATCHED_TEMPLATE } from '../src/api-requests'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, callTool, modernMcpRequest, parseMcpResult, toolText } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'test-api-token-api-requests'
const DIRECT_URL = `${MCP_URL}?codemode=false`
const BASELINE = ['user:read', 'account:read']
const ZONE_IDS = [
  '11111111111111111111111111111111',
  '22222222222222222222222222222222',
  '33333333333333333333333333333333'
]

const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

type SchemaField = (typeof schema.fields)[number]

function fits(field: SchemaField, value: unknown): boolean {
  switch (field.type) {
    case 'string':
      return typeof value === 'string'
    case 'bool':
      return typeof value === 'boolean'
    case 'int32':
      return Number.isInteger(value) && Math.abs(value as number) <= 2 ** 31 - 1
    case 'int64':
      return Number.isSafeInteger(value)
    case 'timestamp':
      return typeof value === 'string' && RFC_3339.test(value) && !Number.isNaN(Date.parse(value))
    default:
      return false
  }
}

function expectMatchesSchema(row: object): void {
  expect(Object.keys(row).sort()).toEqual(schema.fields.map(({ name }) => name).sort())
  for (const field of schema.fields) {
    const entries: Record<string, unknown> = { ...row }
    const value = entries[field.name]
    expect(fits(field, value), `${field.name} = ${String(value)} is not ${field.type}`).toBe(true)
  }
}

// The binding's `send` is an RPC stub, which a spy can't call through to
// ("The RPC receiver does not implement the method apply"), and miniflare's
// pipeline accepts and discards records anyway.
function spyOnSink() {
  return vi.spyOn(env.API_REQUESTS, 'send').mockResolvedValue(undefined)
}

let sent: ReturnType<typeof spyOnSink>

function sentRowsMatchingSchema() {
  const all = sent.mock.calls.flatMap(([batch]) => batch)
  for (const row of all) {
    expectMatchesSchema(row)
  }
  return all
}

beforeEach(async () => {
  await seedSpec(
    {
      '/zones': { get: { summary: 'List Zones', 'x-api-token-group': ['Zone Read'] } },
      '/zones/{zone_id}/dnssec': { get: { summary: 'DNSSEC', 'x-api-token-group': ['DNS Read'] } },
      '/zones/{zone_id}/dns_records': {
        get: { summary: 'List DNS Records', 'x-api-token-group': ['DNS Read', 'DNS Write'] }
      }
    },
    ['dns']
  )
  sent = spyOnSink()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

function executeModern(token: string, code: string): Promise<Response> {
  return exports.default.fetch(
    modernMcpRequest(token, 'tools/call', { name: 'execute', arguments: { code } })
  )
}

describe('execute', () => {
  it('records a list and its follow-ups as one run, without any ID', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/zones`, () =>
        HttpResponse.json(cfSuccess(ZONE_IDS.map((id) => ({ id }))))
      ),
      http.get(`${API_BASE}/zones/:zone/dnssec`, () =>
        HttpResponse.json(cfSuccess({ status: 'disabled' }))
      )
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const zones = await cloudflare.request({ method: "GET", path: "/zones?per_page=50" });
        return Promise.all(zones.result.map((zone) =>
          cloudflare.request({ method: "GET", path: "/zones/" + zone.id + "/dnssec" })));
      }`
    })

    expect(result.result?.isError).toBeFalsy()
    const recorded = sentRowsMatchingSchema()
    expect(recorded).toHaveLength(4)
    expect(new Set(recorded.map((row) => row.run_id)).size).toBe(1)
    expect(recorded.every((row) => row.run_kind === 'execute')).toBe(true)
    const [list, ...followUps] = recorded
    expect(list).toMatchObject({ method: 'GET', template: '/zones', product: 'zones', status: 200 })
    expect(followUps.map((row) => row.template)).toEqual(Array(3).fill('/zones/{zone_id}/dnssec'))
    expect(followUps.every((row) => row.t_ms >= list.t_ms + list.duration_ms)).toBe(true)
    const text = JSON.stringify(recorded)
    for (const id of ZONE_IDS) {
      expect(text).not.toContain(id)
    }
    expect(text).not.toContain('per_page')
  })

  it('records a request refused for a missing scope with its kind and status', async () => {
    server.use(
      http.get(`${API_BASE}/zones/${ZONE_IDS[0]}/dns_records`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const token = await connectWithOAuth(BASELINE)

    await executeModern(
      token,
      `async () => cloudflare.request({ method: "GET", path: "/zones/${ZONE_IDS[0]}/dns_records" })`
    )

    expect(sentRowsMatchingSchema()).toMatchObject([
      {
        template: '/zones/{zone_id}/dns_records',
        status: 403,
        not_sent: false,
        error_kind: 'refused_missing_scope',
        connection: 'oauth',
        tool_mode: 'codemode',
        protocol: '2026-07-28',
        harness: 'cloudflare-mcp-tests',
        harness_version: '1.0.0'
      }
    ])
  })

  it('records a request outside the API base as not sent, without its URL', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    await callTool(API_TOKEN, 'execute', {
      code: `async () => (await fetch("https://example.com/zones/${ZONE_IDS[1]}/dnssec?secret=1")).status`
    })

    const recorded = sentRowsMatchingSchema()
    expect(recorded).toMatchObject([
      {
        method: 'GET',
        template: UNMATCHED_TEMPLATE,
        product: UNMATCHED_TEMPLATE,
        status: 0,
        not_sent: true,
        error_kind: 'policy_refused'
      }
    ])
    const text = JSON.stringify(recorded)
    for (const secret of ['example.com', ZONE_IDS[1], 'secret=1']) {
      expect(text).not.toContain(secret)
    }
  })

  it('tells the code a request outside the API base was not sent, naming only its host', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => { const r = await fetch("https://my-app.example.workers.dev/health?secret=1"); return { status: r.status, body: await r.json() } }`
    })

    const { status, body } = JSON.parse(toolText(result))
    expect(status).toBe(403)
    expect(body).toMatchObject({ success: false, result: null })
    const [{ message }] = body.errors
    expect(message).toContain('my-app.example.workers.dev')
    expect(message).toContain(API_BASE)
    expect(message).not.toContain('secret=1')
  })

  it('says a request to the API host outside the API base is outside it by path, without the path', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => { const r = await fetch("https://api.cloudflare.com/client/v3/zones/secret-zone"); return { status: r.status, body: await r.json() } }`
    })

    const { status, body } = JSON.parse(toolText(result))
    expect(status).toBe(403)
    const [{ message }] = body.errors
    expect(message).toContain(API_BASE)
    expect(message).toContain('path')
    expect(message).not.toContain('api.cloudflare.com is outside')
    expect(message).not.toContain('secret-zone')
  })

  it('names the scheme when a request reaches the API host over another scheme', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => { const r = await fetch("http://api.cloudflare.com/client/v4/zones"); return { status: r.status, body: await r.json() } }`
    })

    const [{ message }] = JSON.parse(toolText(result)).body.errors
    expect(message).toContain('http://api.cloudflare.com')
    expect(message).toContain(API_BASE)
  })

  it('records a path the spec does not list as (unmatched), with its failure kind', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/not/in/the/spec/${ZONE_IDS[2]}`, () =>
        HttpResponse.json(cfError([{ code: 7003, message: 'No route' }]), { status: 404 })
      )
    )

    await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "/not/in/the/spec/${ZONE_IDS[2]}" })`
    })

    const recorded = sentRowsMatchingSchema()
    expect(recorded).toMatchObject([
      {
        template: UNMATCHED_TEMPLATE,
        product: UNMATCHED_TEMPLATE,
        status: 404,
        error_kind: 'api_4xx'
      }
    ])
    expect(JSON.stringify(recorded)).not.toContain(ZONE_IDS[2])
  })

  it('gives each execute call its own run', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(http.get(`${API_BASE}/zones`, () => HttpResponse.json(cfSuccess([]))))
    const code = `async () => cloudflare.request({ method: "GET", path: "/zones" })`

    await callTool(API_TOKEN, 'execute', { code })
    await callTool(API_TOKEN, 'execute', { code })

    expect(new Set(sentRowsMatchingSchema().map((row) => row.run_id)).size).toBe(2)
  })

  it('leaves the tool result as it is when the send rejects, and logs no payload', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(http.get(`${API_BASE}/zones`, () => HttpResponse.json(cfSuccess([{ id: 'z1' }]))))
    const code = `async () => cloudflare.request({ method: "GET", path: "/zones" })`
    const baseline = toolText(await callTool(API_TOKEN, 'execute', { code }))
    sent.mockRejectedValue(new Error('boom {"template":"/zones"}'))
    const warn = vi.spyOn(console, 'warn')

    const result = await callTool(API_TOKEN, 'execute', { code })

    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toBe(baseline)
    await vi.waitFor(() => {
      expect(warn.mock.calls.flat().join(' ')).toContain('api_request_record_failed')
    })
    expect(warn.mock.calls.flat().join(' ')).not.toContain('boom')
  })

  it('gives every row of a run, and every run of a credential, the same caller key', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(http.get(`${API_BASE}/zones`, () => HttpResponse.json(cfSuccess([{ id: 'z1' }]))))
    const code = `async () => Promise.all([
      cloudflare.request({ method: "GET", path: "/zones" }),
      cloudflare.request({ method: "GET", path: "/zones" })
    ])`
    Object.defineProperty(env, 'API_REQUEST_CALLER_KEY', {
      value: 'test-secret',
      configurable: true
    })

    try {
      await callTool(API_TOKEN, 'execute', { code })
      await callTool(API_TOKEN, 'execute', { code })
    } finally {
      Reflect.deleteProperty(env, 'API_REQUEST_CALLER_KEY')
    }

    const recorded = sentRowsMatchingSchema()
    expect(recorded).toHaveLength(4)
    expect(new Set(recorded.map((row) => row.run_id)).size).toBe(2)
    expect(new Set(recorded.map((row) => row.caller))).toEqual(new Set([recorded[0].caller]))
    expect(recorded[0].caller).toMatch(/^[0-9a-f]{32}$/)
  })

  it('records no row for a request that fails with a network error', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(http.get(`${API_BASE}/zones`, () => HttpResponse.error()))

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "/zones" })`
    })

    expect(result.result?.isError).toBe(true)
    expect(sent).not.toHaveBeenCalled()
  })
})

describe('direct tools', () => {
  function callDirect(name: string, args: Record<string, unknown>) {
    return exports.default
      .fetch(
        modernMcpRequest(API_TOKEN, 'tools/call', { name, arguments: args }, { url: DIRECT_URL })
      )
      .then(parseMcpResult)
  }

  it('records one row for a call, as a run of one', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callDirect('accounts_list', {})

    expect(result.result?.isError).toBeFalsy()
    const recorded = sentRowsMatchingSchema()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      run_kind: 'direct',
      method: 'GET',
      template: '/accounts',
      product: 'accounts',
      status: 200,
      not_sent: false,
      error_kind: '',
      tool_mode: 'direct',
      connection: 'direct',
      harness: 'cloudflare-mcp-tests'
    })
    expect(recorded[0].t_ms).toBeGreaterThanOrEqual(0)
  })

  it('gives each call its own run', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    await callDirect('accounts_list', {})
    await callDirect('accounts_list', {})

    expect(new Set(sentRowsMatchingSchema().map((row) => row.run_id)).size).toBe(2)
  })

  it('records a failed answer with its kind', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/d1/database`, () =>
        HttpResponse.json(cfError([{ code: 7000, message: 'No route' }]), { status: 404 })
      )
    )

    const result = await callDirect('d1_list', {})

    expect(result.result?.isError).toBe(true)
    expect(sentRowsMatchingSchema()).toMatchObject([
      { template: '/accounts/{account_id}/d1/database', status: 404, error_kind: 'api_4xx' }
    ])
    expect(JSON.stringify(sentRowsMatchingSchema())).not.toContain(ACCOUNT_ID)
  })

  it('records a call this server refused as not sent, with status 0', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callDirect('accounts_billing_paymentMethods_create', {
      path: { account_id: ACCOUNT_ID },
      body: {}
    })

    expect(toolText(result)).toContain('spend money')
    expect(sentRowsMatchingSchema()).toMatchObject([
      {
        run_kind: 'direct',
        method: 'POST',
        template: '/accounts/{account_id}/payment-methods',
        status: 0,
        not_sent: true,
        error_kind: 'policy_refused'
      }
    ])
  })

  it('records nothing for a call that sends no request', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callDirect('accounts_list', { nonsense: true })

    expect(result.result?.isError).toBe(true)
    expect(sentRowsMatchingSchema()).toEqual([])
  })

  it('records no row for a request that fails with a network error', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.post(`${API_BASE}/accounts/${ACCOUNT_ID}/d1/database`, () => HttpResponse.error())
    )

    const result = await callDirect('d1_create', { body: { name: 'prod' } })

    expect(result.result?.isError).toBe(true)
    expect(sent).not.toHaveBeenCalled()
  })

  it('leaves the tool result as it is when the send rejects', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const baseline = toolText(await callDirect('accounts_list', {}))
    sent.mockRejectedValue(new Error('boom'))

    const result = await callDirect('accounts_list', {})

    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toBe(baseline)
  })
})
