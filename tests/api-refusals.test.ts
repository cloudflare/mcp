import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_BASE, cfError, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, callTool, modernMcpRequest, parseMcpResult, toolText } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

/**
 * Cloudflare answers a missing scope, an endpoint OAuth can't reach, and a
 * missing role with the same 403. These tests drive the real worker and check
 * the tool result tells them apart, in both tool modes.
 */

const ZONE_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const ACCOUNT_ID = '00000000000000000000000000000001'
const DNS_PATH = `/zones/${ZONE_ID}/dns_records`
const DOCS_URL = 'https://developers.cloudflare.com/api/resources/dns/subresources/records/'

const AUTHENTICATION_ERROR = cfError([{ code: 10000, message: 'Authentication error' }])

beforeEach(async () => {
  await seedSpec(
    {
      '/zones/{zone_id}/dns_records': {
        get: {
          summary: 'List DNS Records',
          'x-api-token-group': ['DNS Read', 'DNS Write'],
          parameters: [{ name: 'zone_id', in: 'path', required: true }]
        }
      },
      '/accounts/{account_id}/billing/profile': {
        get: {
          summary: 'Billing Profile Details',
          'x-api-token-group': ['Billing Write', 'Billing Read'],
          parameters: [{ name: 'account_id', in: 'path', required: true }]
        }
      },
      '/zones/{zone_id}/rulesets/phases/{ruleset_phase}/entrypoint': {
        get: {
          summary: 'Get a zone entry point ruleset',
          // What the pinned spec lists: forge kept only the account variant's permissions.
          'x-api-token-group': ['Account Rulesets Read', 'Account Rulesets Write', 'Logs Read'],
          parameters: [{ name: 'zone_id', in: 'path', required: true }]
        }
      },
      // What the pinned spec lists for Spend Policies: no permissions at all.
      '/accounts/{account_id}/billing/spend-policies': {
        get: {
          summary: 'List spend policies',
          parameters: [{ name: 'account_id', in: 'path', required: true }]
        },
        post: {
          summary: 'Create spend policy',
          parameters: [{ name: 'account_id', in: 'path', required: true }]
        }
      },
      '/accounts/{account_id}/tokens': {
        get: {
          summary: 'List Tokens',
          'x-api-token-group': ['API Tokens Write', 'API Tokens Read'],
          parameters: [{ name: 'account_id', in: 'path', required: true }]
        }
      }
    },
    ['dns']
  )
})

afterEach(async () => {
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

function refuseDnsRecords(): void {
  server.use(
    http.get(`${API_BASE}${DNS_PATH}`, () =>
      HttpResponse.json(
        {
          ...AUTHENTICATION_ERROR,
          errors: [{ code: 10000, message: 'Authentication error', documentation_url: DOCS_URL }]
        },
        { status: 403 }
      )
    )
  )
}

// `scopeChallenge=tool` keeps the tool result when a scope is missing, instead of a 403 challenge.
async function execute(token: string, code: string): Promise<string> {
  const body = await parseMcpResult(
    await exports.default.fetch(
      modernMcpRequest(
        token,
        'tools/call',
        { name: 'execute', arguments: { code } },
        { url: `${MCP_URL}?scopeChallenge=tool` }
      )
    )
  )
  return body.result?.content?.[0]?.text ?? ''
}

const GET_DNS = `async () => cloudflare.request({ method: "GET", path: "${DNS_PATH}" })`

describe('execute explains a refused request', () => {
  it('names the scope an OAuth connection is missing', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    refuseDnsRecords()

    const text = await execute(token, GET_DNS)

    expect(text).toContain(`Cloudflare API error: GET ${DNS_PATH} returned HTTP 403.`)
    expect(text).toContain('"message": "Authentication error"')
    expect(text).toContain(DOCS_URL)
    expect(text).toContain('was not granted a scope this endpoint accepts')
    expect(text).toContain('`dns.read` (DNS Read)')
  })

  it('says reconnecting will not help when the connection already has the scope', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read', 'dns.read'])
    refuseDnsRecords()

    const text = await execute(token, GET_DNS)

    expect(text).toContain('already has `dns.read` (DNS Read)')
    expect(text).toContain('reconnecting will not help')
  })

  it('limits the successful JSON list probe and passes through the original body', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    const prefix = '{"success":true,"result":[{"id":"record"}],"padding":"'
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(prefix + 'x'.repeat(8192)))
      }
    })
    server.use(
      http.get(
        `${API_BASE}${DNS_PATH}`,
        () => new HttpResponse(upstream, { headers: { 'Content-Type': 'application/json' } })
      )
    )

    const text = await execute(
      token,
      `async () => {
        const response = await cloudflare.request({ method: "GET", path: "${DNS_PATH}", as: "response" });
        const reader = response.body.getReader();
        try {
          const { value } = await reader.read();
          return new TextDecoder().decode(value.subarray(0, ${prefix.length}));
        } finally {
          await reader.cancel();
        }
      }`
    )

    expect(text).toBe(prefix)
  })

  it('points to an API token for an endpoint OAuth cannot reach', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'], {
      id: ACCOUNT_ID,
      name: 'Acc'
    })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/tokens`, () =>
        HttpResponse.json(AUTHENTICATION_ERROR, { status: 403 })
      )
    )

    const text = await execute(
      token,
      `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/tokens" })`
    )

    expect(text).toContain('No OAuth scope covers this endpoint')
  })

  it('names the internal billing scope a billing endpoint needs', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'], {
      id: ACCOUNT_ID,
      name: 'Acc'
    })
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/billing/profile`, () =>
        HttpResponse.json(AUTHENTICATION_ERROR, { status: 403 })
      )
    )

    const text = await execute(
      token,
      `async () => cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/billing/profile" })`
    )

    expect(text).toContain('was not granted a scope this endpoint accepts')
    expect(text).toContain('`billing:read` (Billing Read)')
  })

  it('lists the permissions an API token needs', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    refuseDnsRecords()

    const text = toolText(await callTool('cfat_refused', 'execute', { code: GET_DNS }))

    expect(text).toContain('returned HTTP 403')
    expect(text).toContain('needs one of these permissions: DNS Read (`dns.read`)')
  })

  it('keeps the explanation in the error when the code catches it', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    refuseDnsRecords()

    const text = toolText(
      await callTool('cfat_refused', 'execute', {
        code: `async () => { try { await cloudflare.request({ method: "GET", path: "${DNS_PATH}" }) } catch (e) { return e.message } }`
      })
    )

    expect(text).toContain('needs one of these permissions: DNS Read')
  })

  it('shows an error without a code as Cloudflare sent it', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}${DNS_PATH}`, () =>
        HttpResponse.json(
          { success: false, errors: [{ message: 'No access to the specified resource.' }] },
          { status: 403 }
        )
      )
    )

    const text = toolText(await callTool('cfat_refused', 'execute', { code: GET_DNS }))

    expect(text).toContain(`GET ${DNS_PATH} returned HTTP 403.`)
    expect(text).toContain('"message": "No access to the specified resource."')
    expect(text).toContain('This endpoint needs')
    expect(text).not.toContain('undefined')
  })

  it('adds nothing to errors other than 401 and 403', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}${DNS_PATH}`, () =>
        HttpResponse.json(cfError([{ code: 7003, message: 'Could not route' }]), {
          status: 404
        })
      )
    )

    const text = toolText(await callTool('cfat_refused', 'execute', { code: GET_DNS }))

    expect(text).toContain(`GET ${DNS_PATH} returned HTTP 404.`)
    expect(text).toContain('"code": 7003')
    expect(text).not.toContain('permission')
  })
})

describe('direct tools explain a refused request', () => {
  it('names the scope an OAuth connection is missing', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    refuseDnsRecords()

    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          { name: 'dns_records_list', arguments: { path: { zone_id: ZONE_ID } } },
          { url: `${MCP_URL}?codemode=false&scopeChallenge=tool` }
        )
      )
    )
    const text = body.result?.content?.[0]?.text ?? ''

    expect(body.result?.isError).toBe(true)
    expect(text).toContain(`Cloudflare API error: GET ${DNS_PATH} returned HTTP 403.`)
    expect(text).toContain('Authentication error')
    expect(text).toContain('`dns.read` (DNS Read)')
  })
})

describe('a refused Cache Rules request asks for Cache Settings', () => {
  const CACHE_RULES = `/zones/${ZONE_ID}/rulesets/phases/http_request_cache_settings/entrypoint`

  function refuseCacheRules(): void {
    server.use(
      http.get(`${API_BASE}${CACHE_RULES}`, () =>
        HttpResponse.json(AUTHENTICATION_ERROR, { status: 403 })
      )
    )
  }

  it('in execute, even when the connection holds Account Rulesets', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read', 'account-rulesets.read'])
    refuseCacheRules()

    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          {
            name: 'execute',
            arguments: {
              code: `async () => cloudflare.request({ method: "GET", path: "${CACHE_RULES}" })`
            }
          },
          { url: `${MCP_URL}?scopeChallenge=tool` }
        )
      )
    )
    const text = body.result?.content?.[0]?.text ?? ''

    expect(text).toContain('was not granted a scope this endpoint accepts')
    expect(text).toContain('`cache-settings.read` (Cache Settings Read)')
    expect(text).not.toContain('already has')
    const challenges = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenges).toHaveLength(1)
    expect(challenges[0]).toContain('cache-settings.read')
    expect(challenges[0]).toContain('account-rulesets.read')
  })

  it('in the direct tools', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    refuseCacheRules()

    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          {
            name: 'rulesets_entrypoint_get',
            arguments: {
              path: {
                account_or_zone: 'zones',
                account_or_zone_id: ZONE_ID,
                ruleset_phase: 'http_request_cache_settings'
              }
            }
          },
          { url: `${MCP_URL}?codemode=false&scopeChallenge=tool` }
        )
      )
    )
    const text = body.result?.content?.[0]?.text ?? ''

    expect(body.result?.isError).toBe(true)
    expect(text).toContain(`Cloudflare API error: GET ${CACHE_RULES} returned HTTP 403.`)
    expect(text).toContain('`cache-settings.read` (Cache Settings Read)')
    expect(text).not.toContain('account-rulesets')
    const challenges = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenges[0]).toContain('cache-settings.read')
  })
})

describe('a refused Spend Policies request asks for a billing scope', () => {
  const POLICIES = `/accounts/${ACCOUNT_ID}/billing/spend-policies`
  const ACCOUNT = { id: ACCOUNT_ID, name: 'Acc' }
  const POLICY = {
    action: 'notification',
    enabled: true,
    name: 'Workers over $10',
    notification_email: 'user@example.com',
    product_id: 'workers',
    threshold_cents: 1000
  }
  const CREATE = `async () => cloudflare.request({
    method: "POST",
    path: "${POLICIES}",
    body: {
      action: "notification",
      enabled: true,
      name: "Workers over $10",
      notification_email: "user@example.com",
      product_id: "workers",
      threshold_cents: 1000
    }
  })`
  const LIST = `async () => cloudflare.request({ method: "GET", path: "${POLICIES}" })`

  function refusePolicies(): void {
    server.use(
      http.all(`${API_BASE}${POLICIES}`, () =>
        HttpResponse.json(AUTHENTICATION_ERROR, { status: 403 })
      )
    )
  }

  async function executeResult(token: string, code: string) {
    return parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          { name: 'execute', arguments: { code } },
          { url: `${MCP_URL}?scopeChallenge=tool` }
        )
      )
    )
  }

  it('in execute, challenges billing:write for a refused create', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'], ACCOUNT)
    refusePolicies()

    const body = await executeResult(token, CREATE)
    const text = body.result?.content?.[0]?.text ?? ''

    expect(text).toContain('was not granted a scope this endpoint accepts')
    expect(text).toContain('`billing:write` (Billing Write)')
    expect(text).not.toContain('lists no permissions')
    const challenges = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenges).toHaveLength(1)
    expect(challenges[0]).toContain('billing:write')
  })

  it('in execute, challenges billing:read for a refused list', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'], ACCOUNT)
    refusePolicies()

    const body = await executeResult(token, LIST)

    const challenges = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenges).toHaveLength(1)
    expect(challenges[0]).toContain('billing:read')
    expect(challenges[0]).not.toContain('billing:write')
  })

  it('in execute, does not challenge again once the connection holds billing:write', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read', 'billing:write'], ACCOUNT)
    refusePolicies()

    const body = await executeResult(token, CREATE)
    const text = body.result?.content?.[0]?.text ?? ''

    expect(text).toContain('already has `billing:write` (Billing Write)')
    expect(text).toContain('reconnecting will not help')
    expect(body.result?._meta?.['mcp/www_authenticate']).toBeUndefined()
  })

  it('in execute, names the permission an API token needs', async () => {
    mockIdentityProbe({ accounts: [ACCOUNT] })
    refusePolicies()

    const text = toolText(await callTool('cfat_refused', 'execute', { code: CREATE }))

    expect(text).toContain(`POST ${POLICIES} returned HTTP 403.`)
    expect(text).toContain('needs one of these permissions: Billing Write (`billing:write`)')
  })

  it('in the direct tools, challenges billing:write for a refused create', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'], ACCOUNT)
    refusePolicies()

    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          {
            name: 'billing_spendPolicies_create',
            arguments: { path: { account_id: ACCOUNT_ID }, body: POLICY }
          },
          { url: `${MCP_URL}?codemode=false&scopeChallenge=tool` }
        )
      )
    )
    const text = body.result?.content?.[0]?.text ?? ''

    expect(body.result?.isError).toBe(true)
    expect(text).toContain(`Cloudflare API error: POST ${POLICIES} returned HTTP 403.`)
    expect(text).toContain('`billing:write` (Billing Write)')
    const challenges = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenges).toHaveLength(1)
    expect(challenges[0]).toContain('billing:write')
  })

  it('in the direct tools, names the permission an API token needs', async () => {
    mockIdentityProbe({ accounts: [ACCOUNT] })
    refusePolicies()

    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          'cfat_refused',
          'tools/call',
          { name: 'billing_spendPolicies_list', arguments: { path: { account_id: ACCOUNT_ID } } },
          { url: `${MCP_URL}?codemode=false` }
        )
      )
    )
    const text = body.result?.content?.[0]?.text ?? ''

    expect(text).toContain(`GET ${POLICIES} returned HTTP 403.`)
    expect(text).toContain(
      'needs one of these permissions: Billing Read (`billing:read`), Billing Write (`billing:write`)'
    )
  })
})

describe('a 403 about the resource or the account is not a refusal', () => {
  // Cloudflare's answers, from production: Zaraz in realtime mode, and Images on an account without it.
  const NOT_PREVIEW = cfError([{ code: 403, message: 'Forbidden: workflow is not preview' }])
  const NO_IMAGES = cfError([
    {
      code: 5403,
      message: 'The given account is not valid or is not authorized to access this service'
    }
  ])

  function answerDnsRecords(body: object): void {
    server.use(http.get(`${API_BASE}${DNS_PATH}`, () => HttpResponse.json(body, { status: 403 })))
  }

  async function executeResult(token: string, code: string) {
    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          { name: 'execute', arguments: { code } },
          { url: `${MCP_URL}?scopeChallenge=tool` }
        )
      )
    )
    return { text: body.result?.content?.[0]?.text ?? '', meta: body.result?._meta }
  }

  it('reports it as Cloudflare sent it, with no step-up, when a scope is missing', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    answerDnsRecords(NOT_PREVIEW)

    const { text, meta } = await executeResult(token, GET_DNS)

    expect(text).toContain(`GET ${DNS_PATH} returned HTTP 403.`)
    expect(text).toContain('"message": "Forbidden: workflow is not preview"')
    expect(text).not.toContain('was not granted')
    expect(meta).not.toHaveProperty('mcp/www_authenticate')
  })

  it('does not blame the role when the connection has the scope', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read', 'dns.read'])
    answerDnsRecords(NO_IMAGES)

    const { text } = await executeResult(token, GET_DNS)

    expect(text).toContain('"code": 5403')
    expect(text).not.toContain('reconnecting will not help')
  })

  it('still refuses when one of the errors is an authentication error', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    answerDnsRecords(
      cfError([
        { code: 5403, message: 'Not entitled' },
        { code: 10000, message: 'Authentication error' }
      ])
    )

    const { text, meta } = await executeResult(token, GET_DNS)

    expect(text).toContain('`dns.read` (DNS Read)')
    expect(meta?.['mcp/www_authenticate']).toHaveLength(1)
  })

  it('reports it as Cloudflare sent it from a direct tool', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    answerDnsRecords(NOT_PREVIEW)

    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          { name: 'dns_records_list', arguments: { path: { zone_id: ZONE_ID } } },
          { url: `${MCP_URL}?codemode=false&scopeChallenge=tool` }
        )
      )
    )
    const text = body.result?.content?.[0]?.text ?? ''

    expect(body.result?.isError).toBe(true)
    expect(text).toContain('Forbidden: workflow is not preview')
    expect(text).not.toContain('`dns.read`')
    expect(body.result?._meta).not.toHaveProperty('mcp/www_authenticate')
  })
})

describe('execute explains a GraphQL query refused for a missing analytics permission', () => {
  // GraphQL answers 200. Cloudflare's errors, from a token without analytics permissions.
  const ZONE_DENIED = {
    data: null,
    errors: [
      {
        message: `Actor 'com.cloudflare.api.token.x' does not have permission 'com.cloudflare.api.account.zone.analytics.read' for zone ${ZONE_ID}`
      }
    ]
  }
  const ACCOUNT_DENIED = { data: null, errors: [{ message: 'authorization denied' }] }
  const QUERY = `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { zones { zoneTag } } }" } })`
  const NATIVE_QUERY = `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { zones { zoneTag } } }" }, as: "response" }).then(response => response.json())`

  function answerGraphql(body: object): void {
    server.use(http.post(`${API_BASE}/graphql`, () => HttpResponse.json(body)))
  }

  async function executeResult(token: string, code: string) {
    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          { name: 'execute', arguments: { code } },
          { url: `${MCP_URL}?scopeChallenge=tool` }
        )
      )
    )
    return { text: body.result?.content?.[0]?.text ?? '', meta: body.result?._meta }
  }

  it('names the zone analytics scope and steps up for it', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    answerGraphql(ZONE_DENIED)

    const { text, meta } = await executeResult(token, QUERY)

    expect(text).toContain(
      "does not have permission 'com.cloudflare.api.account.zone.analytics.read'"
    )
    expect(text).toContain('`analytics.read` (Analytics Read)')
    expect(text).not.toContain('not offered for an automatic retry')
    const challenges = meta?.['mcp/www_authenticate'] as string[]
    expect(challenges).toHaveLength(1)
    expect(challenges[0]).toContain('analytics.read')
  })

  it('names the account analytics permission an API token needs', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    answerGraphql(ACCOUNT_DENIED)

    const text = toolText(await callTool('cfat_refused', 'execute', { code: QUERY }))

    expect(text).toContain('GraphQL error: authorization denied')
    expect(text).toContain('needs one of these permissions: Account Analytics Read')
  })

  it('does not step up when the connection already has the scope', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read', 'analytics.read'])
    answerGraphql(ZONE_DENIED)

    const { text, meta } = await executeResult(token, QUERY)

    expect(text).toContain('already has `analytics.read` (Analytics Read)')
    expect(meta).not.toHaveProperty('mcp/www_authenticate')
  })

  it('adds nothing to other GraphQL errors', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    answerGraphql({ data: null, errors: [{ message: 'unknown field "zonez"' }] })

    const text = toolText(await callTool('cfat_refused', 'execute', { code: QUERY }))

    expect(text).toContain('GraphQL error: unknown field "zonez"')
    expect(text).not.toContain('permission')
  })

  it('names the zone analytics scope and steps up with as: "response"', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    answerGraphql(ZONE_DENIED)

    const { text, meta } = await executeResult(token, NATIVE_QUERY)

    expect(text).toContain(
      "does not have permission 'com.cloudflare.api.account.zone.analytics.read'"
    )
    expect(text).toContain('`analytics.read` (Analytics Read)')
    const challenges = meta?.['mcp/www_authenticate'] as string[]
    expect(challenges).toHaveLength(1)
    expect(challenges[0]).toContain('analytics.read')
  })

  it('lets callers read a GraphQL stream that exceeds the permission probe before EOF', async () => {
    const token = await connectWithOAuth(['user:read', 'account:read'])
    const prefix = '{"data":{"viewer":{"padding":"'
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(prefix + 'x'.repeat(128 * 1024)))
      }
    })
    server.use(
      http.post(
        `${API_BASE}/graphql`,
        () => new HttpResponse(upstream, { headers: { 'Content-Type': 'application/json' } })
      )
    )

    const { text, meta } = await executeResult(
      token,
      `async () => {
        const response = await cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { zones { zoneTag } } }" }, as: "response" });
        const reader = response.body.getReader();
        try {
          const { value } = await reader.read();
          return new TextDecoder().decode(value.subarray(0, ${prefix.length}));
        } finally {
          await reader.cancel();
        }
      }`
    )

    expect(text).toBe(prefix)
    expect(meta).not.toHaveProperty('mcp/www_authenticate')
  })

  it('leaves non-permission GraphQL errors on the native response', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const body = { data: null, errors: [{ message: 'unknown field "zonez"' }] }
    answerGraphql(body)

    const result = await callTool('cfat_refused', 'execute', { code: NATIVE_QUERY })

    expect(result.result?.isError).toBeFalsy()
    expect(JSON.parse(toolText(result))).toEqual(body)
  })
})

describe('execute names an account in the path the session cannot use', () => {
  const OTHER_ACCOUNT = '00000000000000000000000000000009'

  it('names the token’s account when a refused path names another one', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}/accounts/${OTHER_ACCOUNT}/workers/scripts`, () =>
        HttpResponse.json(AUTHENTICATION_ERROR, { status: 403 })
      )
    )

    const text = toolText(
      await callTool('cfat_refused', 'execute', {
        code: `async () => cloudflare.request({ method: "GET", path: "/accounts/${OTHER_ACCOUNT}/workers/scripts" })`
      })
    )

    expect(text).toContain(`The request's account ${OTHER_ACCOUNT} is not this token's account`)
    expect(text).toContain(`scoped to ${ACCOUNT_ID} (Acc)`)
    expect(text).not.toContain('omit account_id')
  })
})
