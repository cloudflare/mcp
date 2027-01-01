import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import {
  MCP_URL,
  callTool,
  mcpToolCallRequest,
  mcpToolListRequest,
  modernMcpRequest,
  parseMcpResult,
  toolText
} from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

/**
 * Step-up (MCP scope challenge handling): when Cloudflare refuses a request an
 * OAuth connection lacks the scope for, and retrying the call is safe, the
 * response is `403 insufficient_scope` naming the scope, so the client
 * re-authorizes and retries. Driven through the real worker and OAuth flow.
 */

const ZONE_ID = '023e105f4ecef8ad9ca31a8372d0c353'
const DNS_PATH = `/zones/${ZONE_ID}/dns_records`
const RESOURCE_METADATA = 'https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp'
const BASELINE = ['user:read', 'account:read']

const GET_DNS = `async () => cloudflare.request({ method: "GET", path: "${DNS_PATH}" })`
const ACCOUNT_ID = 'acc-1'
const KV_PATH = `/accounts/${ACCOUNT_ID}/storage/kv/namespaces`
const CREATE_KV = `async () => cloudflare.request({ method: "POST", path: "${KV_PATH}", body: { title: "t" } })`
const WORKERS_UPLOAD_PATH = '/accounts/0123456789abcdef0123456789abcdef/workers/assets/upload'
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'

beforeEach(async () => {
  await seedSpec(
    {
      '/zones/{zone_id}/dns_records': {
        get: {
          summary: 'List DNS Records',
          'x-api-token-group': ['DNS Read', 'DNS Write'],
          parameters: [{ name: 'zone_id', in: 'path', required: true }]
        },
        post: {
          summary: 'Create DNS Record',
          'x-api-token-group': ['DNS Write'],
          parameters: [{ name: 'zone_id', in: 'path', required: true }]
        }
      },
      '/zones/{zone_id}/settings': {
        get: { summary: 'Zone Settings', 'x-api-token-group': ['Zone Settings Read'] }
      },
      '/accounts/{account_id}/storage/kv/namespaces': {
        post: { summary: 'Create a Namespace', 'x-api-token-group': ['Workers KV Storage Write'] }
      },
      '/accounts/{account_id}/workers/assets/upload': {
        post: { summary: 'Upload Worker Assets', 'x-api-token-group': ['Workers Scripts Write'] }
      }
    },
    ['dns']
  )
  server.use(
    http.get(`${API_BASE}${DNS_PATH}`, () =>
      HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
        status: 403
      })
    ),
    http.post(`${API_BASE}${DNS_PATH}`, () => HttpResponse.json(cfSuccess({ id: 'r1' }))),
    http.get(`${API_BASE}/zones/${ZONE_ID}/settings`, () =>
      HttpResponse.json(cfSuccess([{ id: 'ssl', value: 'full' }]))
    ),
    // Cloudflare answers some missing OAuth scopes with 401, not 403.
    http.post(`${API_BASE}${KV_PATH}`, () =>
      HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
        status: 401
      })
    )
  )
})

afterEach(async () => {
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

function expectChallenge(response: Response, scopes: string | readonly string[]): void {
  expect(response.status).toBe(403)
  const challenge = response.headers.get('WWW-Authenticate') ?? ''
  expect(challenge).toContain('error="insufficient_scope"')
  expect(challenge).toContain(`scope="${[...BASELINE, ...[scopes].flat()].join(' ')}"`)
  expect(challenge).toContain(`resource_metadata="${RESOURCE_METADATA}"`)
}

function executeModern(token: string, code: string, url = MCP_URL): Promise<Response> {
  return exports.default.fetch(
    modernMcpRequest(token, 'tools/call', { name: 'execute', arguments: { code } }, { url })
  )
}

describe('execute', () => {
  it('challenges for the missing scope', async () => {
    const token = await connectWithOAuth(BASELINE)
    expectChallenge(await executeModern(token, GET_DNS), 'dns.read')
  })

  it('names every scope the connection already holds as well as the missing one', async () => {
    const token = await connectWithOAuth([...BASELINE, 'zone-settings.read'])
    expectChallenge(await executeModern(token, GET_DNS), ['zone-settings.read', 'dns.read'])
  })

  it('treats a 401 as a missing scope when the connection holds none the endpoint accepts', async () => {
    const token = await connectWithOAuth(BASELINE)
    expectChallenge(await executeModern(token, CREATE_KV), 'workers-kv-storage.write')
  })

  it('does not request more OAuth scopes when the upload JWT is refused', async () => {
    const token = await connectWithOAuth(BASELINE)
    const uploadJwt = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 })).replace(/=+$/, '')}.signature`
    server.use(
      http.post(`${API_BASE}${WORKERS_UPLOAD_PATH}`, ({ request }) => {
        expect(request.headers.get('Authorization')).toBe(`Bearer ${uploadJwt}`)
        return HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 401
        })
      })
    )
    const response = await executeModern(
      token,
      `async () => cloudflare.request({ method: "POST", path: "${WORKERS_UPLOAD_PATH}", query: { base64: true }, headers: { Authorization: "Bearer ${uploadJwt}" }, body: new FormData() })`
    )
    const body = await parseMcpResult(response)
    expect(response.status).toBe(200)
    expect(response.headers.has('WWW-Authenticate')).toBe(false)
    expect(body.result?._meta).not.toHaveProperty('mcp/www_authenticate')
    expect(body.result?.isError).toBe(true)
    expect(toolText(body)).toMatch(/HTTP 401[\s\S]*10000/)
  })

  it('does not challenge a 401 when the connection holds an accepted scope', async () => {
    const token = await connectWithOAuth([...BASELINE, 'workers-kv-storage.write'])
    const response = await executeModern(token, CREATE_KV)

    expect(response.status).toBe(200)
    expect((await parseMcpResult(response)).result?.content?.[0]?.text).toContain(
      'Reconnect only if other requests fail with 401 too.'
    )
  })

  it('challenges a 2025-era request too', async () => {
    const token = await connectWithOAuth(BASELINE)
    const response = await exports.default.fetch(
      mcpToolCallRequest(token, 'execute', { code: GET_DNS })
    )
    expectChallenge(response, 'dns.read')
  })

  it('challenges after earlier reads', async () => {
    const token = await connectWithOAuth(BASELINE)
    const code = `async () => {
      await cloudflare.request({ method: "GET", path: "/zones/${ZONE_ID}/settings" })
      return cloudflare.request({ method: "GET", path: "${DNS_PATH}" })
    }`
    expectChallenge(await executeModern(token, code), 'dns.read')
  })

  it('does not challenge when an earlier write went through, and says why', async () => {
    const token = await connectWithOAuth(BASELINE)
    const code = `async () => {
      await cloudflare.request({ method: "POST", path: "${DNS_PATH}", body: { type: "A" } })
      return cloudflare.request({ method: "GET", path: "${DNS_PATH}" })
    }`
    const response = await executeModern(token, code)
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(body.result?.isError).toBe(true)
    expect(body.result?.content?.[0]?.text).toContain('not offered for an automatic retry')
    expect(body.result?._meta).not.toHaveProperty('mcp/www_authenticate')
  })

  it('does not challenge when the code handles the refusal', async () => {
    const token = await connectWithOAuth(BASELINE)
    const code = `async () => {
      try { await cloudflare.request({ method: "GET", path: "${DNS_PATH}" }) } catch { return "handled" }
    }`
    const response = await executeModern(token, code)

    expect(response.status).toBe(200)
    expect((await parseMcpResult(response)).result?.content?.[0]?.text).toContain('handled')
  })

  it('does not challenge when the connection already has an accepted scope', async () => {
    const token = await connectWithOAuth([...BASELINE, 'dns.write'])
    const response = await executeModern(token, GET_DNS)

    expect(response.status).toBe(200)
    expect((await parseMcpResult(response)).result?.content?.[0]?.text).toContain(
      'reconnecting will not help'
    )
  })

  it('ignores a scope the code reports that is not in the catalog', async () => {
    const token = await connectWithOAuth(BASELINE)
    const code = `async () => { const e = new Error("no"); e.missingScope = "admin"; throw e }`
    const response = await executeModern(token, code)

    expect(response.status).toBe(200)
    expect((await parseMcpResult(response)).result?.isError).toBe(true)
  })

  it('puts the challenge in the tool result with scopeChallenge=tool', async () => {
    const token = await connectWithOAuth(BASELINE)
    const response = await executeModern(token, GET_DNS, `${MCP_URL}?scopeChallenge=tool`)
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(body.result?.isError).toBe(true)
    const [challenge] = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenge).toContain('error="insufficient_scope"')
    expect(challenge).toContain('scope="user:read account:read dns.read"')
  })

  it('puts the challenge in the tool result for a ChatGPT client', async () => {
    const token = await connectWithOAuth(BASELINE, undefined, undefined, CHATGPT_REDIRECT)
    const response = await executeModern(token, GET_DNS)
    const body = await parseMcpResult(response)

    expect(response.status).toBe(200)
    expect(body.result?.isError).toBe(true)
    expect(body.result?.content?.[0]?.text).toContain('`dns.read` (DNS Read)')
    const [challenge] = body.result?._meta?.['mcp/www_authenticate'] as string[]
    expect(challenge).toContain('scope="user:read account:read dns.read"')
  })

  it('lets scopeChallenge=http override the client', async () => {
    const token = await connectWithOAuth(BASELINE, undefined, undefined, CHATGPT_REDIRECT)
    expectChallenge(
      await executeModern(token, GET_DNS, `${MCP_URL}?scopeChallenge=http`),
      'dns.read'
    )
  })

  it('never challenges a direct API token', async () => {
    mockIdentityProbe({ accounts: [{ id: 'acc-1', name: 'Acc' }] })
    const result = await callTool('cfat_direct', 'execute', { code: GET_DNS })

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('needs one of these permissions')
  })
})

async function registerClient(redirectUri = 'https://app.example.com/cb'): Promise<string> {
  const response = await exports.default.fetch(
    new Request('https://mcp.cloudflare.com/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' })
    })
  )
  return ((await response.json()) as { client_id: string }).client_id
}

describe('step-up loop protection', () => {
  it('stops re-challenging after a step-up token still lacks the scope', async () => {
    const clientId = await registerClient()
    const firstToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    expectChallenge(await executeModern(firstToken, GET_DNS), 'dns.read')

    // Simulate a completed step-up authorization that still did not grant dns.read.
    const secondToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    const retry = await executeModern(secondToken, GET_DNS)
    const body = await parseMcpResult(retry)

    expect(retry.status).toBe(200)
    expect(retry.headers.has('WWW-Authenticate')).toBe(false)
    expect(body.result?._meta).not.toHaveProperty('mcp/www_authenticate')
    expect(body.result?.isError).toBe(true)
    expect(toolText(body)).toContain('already requested the `dns.read` scope')
    expect(toolText(body)).toContain('Re-authorizing again will not help')
  })

  it('stops re-challenging in tool-result delivery mode too', async () => {
    const clientId = await registerClient(CHATGPT_REDIRECT)
    const firstToken = await connectWithOAuth(
      BASELINE,
      undefined,
      undefined,
      CHATGPT_REDIRECT,
      clientId
    )
    const first = await executeModern(firstToken, GET_DNS)
    const firstBody = await parseMcpResult(first)
    expect(firstBody.result?._meta).toHaveProperty('mcp/www_authenticate')

    const secondToken = await connectWithOAuth(
      BASELINE,
      undefined,
      undefined,
      CHATGPT_REDIRECT,
      clientId
    )
    const retry = await executeModern(secondToken, GET_DNS)
    const retryBody = await parseMcpResult(retry)

    expect(retry.status).toBe(200)
    expect(retry.headers.has('WWW-Authenticate')).toBe(false)
    expect(retryBody.result?._meta).not.toHaveProperty('mcp/www_authenticate')
    expect(retryBody.result?.isError).toBe(true)
    expect(toolText(retryBody)).toContain('Re-authorizing again will not help')
  })

  it('still challenges for a different newly required scope', async () => {
    const clientId = await registerClient()
    const firstToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    expectChallenge(await executeModern(firstToken, GET_DNS), 'dns.read')

    const secondToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    expectChallenge(await executeModern(secondToken, CREATE_KV), 'workers-kv-storage.write')
  })

  it('succeeds once the scope is granted and allows a fresh challenge if later removed', async () => {
    const clientId = await registerClient()
    const initialToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    expectChallenge(await executeModern(initialToken, GET_DNS), 'dns.read')

    server.use(
      http.get(`${API_BASE}${DNS_PATH}`, () => HttpResponse.json(cfSuccess([{ id: 'r1' }])))
    )
    const grantedToken = await connectWithOAuth(
      [...BASELINE, 'dns.read'],
      undefined,
      undefined,
      undefined,
      clientId
    )
    const success = await executeModern(grantedToken, GET_DNS)
    const successBody = await parseMcpResult(success)
    expect(success.status).toBe(200)
    expect(successBody.result?.isError).toBeFalsy()
    expect(toolText(successBody)).toContain('r1')

    // Reconnecting later without dns.read can trigger a fresh step-up challenge.
    server.use(
      http.get(`${API_BASE}${DNS_PATH}`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 403
        })
      )
    )
    const reducedToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    expectChallenge(await executeModern(reducedToken, GET_DNS), 'dns.read')
  })
})

describe('direct tools', () => {
  it('challenge for the missing scope', async () => {
    const token = await connectWithOAuth(BASELINE)
    const response = await exports.default.fetch(
      modernMcpRequest(
        token,
        'tools/call',
        { name: 'dns_records_list', arguments: { path: { zone_id: ZONE_ID } } },
        { url: `${MCP_URL}?codemode=false` }
      )
    )
    expectChallenge(response, 'dns.read')
  })

  it('challenge a connection authorized for the /mcp?codemode=false resource', async () => {
    // workers-oauth-provider maps the query-string resource to /mcp (#266), so the
    // challenge points at the /mcp metadata the client authorized against.
    const token = await connectWithOAuth(BASELINE, undefined, `${MCP_URL}?codemode=false`)
    const response = await exports.default.fetch(
      modernMcpRequest(
        token,
        'tools/call',
        { name: 'dns_records_list', arguments: { path: { zone_id: ZONE_ID } } },
        { url: `${MCP_URL}?codemode=false` }
      )
    )
    expectChallenge(response, 'dns.read')
  })

  it('stops re-challenging after a step-up did not grant the scope', async () => {
    const clientId = await registerClient()
    const firstToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    const call = (token: string) =>
      exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          { name: 'dns_records_list', arguments: { path: { zone_id: ZONE_ID } } },
          { url: `${MCP_URL}?codemode=false` }
        )
      )
    expectChallenge(await call(firstToken), 'dns.read')

    const secondToken = await connectWithOAuth(BASELINE, undefined, undefined, undefined, clientId)
    const retry = await call(secondToken)
    const retryBody = await parseMcpResult(retry)

    expect(retry.status).toBe(200)
    expect(retry.headers.has('WWW-Authenticate')).toBe(false)
    expect(retryBody.result?._meta).not.toHaveProperty('mcp/www_authenticate')
    expect(retryBody.result?.isError).toBe(true)
    expect(toolText(retryBody)).toContain('Re-authorizing again will not help')
  })
})

describe('OAuth connections over 2025-era HTTP', () => {
  it('get JSON responses', async () => {
    const token = await connectWithOAuth(BASELINE)
    const response = await exports.default.fetch(mcpToolListRequest(token))

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('application/json')
    expect((await parseMcpResult(response)).result?.tools?.map((tool) => tool.name)).toContain(
      'execute'
    )
  })

  it('still serve MCP Events', async () => {
    // The JSON path builds its own server, so it must get the same request context.
    const token = await connectWithOAuth(BASELINE)
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          Host: 'mcp.cloudflare.com',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/list' })
      })
    )
    const body = (await parseMcpResult(response)) as { error?: { code: number } }

    expect(response.headers.get('Content-Type')).toContain('application/json')
    expect(body.error?.code).not.toBe(-32601)
  })
})
