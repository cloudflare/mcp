import { CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cfAccountsSuccess, cfSuccess } from '../helpers/cloudflare-api'
import { clearKv } from '../helpers/kv'
import { modernMcpRequest, parseMcpResult } from '../helpers/mcp'
import { ALL_SCOPES, SCOPE_TEMPLATES } from '../../src/auth/scopes'
import { server } from '../setup/msw'
import { MCP_APP_TOOLS } from '../../src/mcp-apps/registry'

/**
 * Worker-seam tests for the OAuth route layer (`createAuthHandlers` in
 * src/auth/oauth-handler.ts), driven end to end through `exports.default.fetch`
 * — exactly how the deployed worker serves them via OAuthProvider. Exercises
 * the consent dialog, the route-level error paths, and the `auth_user` metrics
 * those paths emit (none of which had coverage before).
 *
 * Real auth, real OAUTH_KV, real OAuthProvider; the only mock is the
 * MCP_METRICS Analytics Engine binding, spied so we can assert the `auth_user`
 * datapoints without querying Analytics Engine.
 */

const REDIRECT_URI = 'https://app.example.com/cb'
const MCP_ORIGIN = 'https://mcp.cloudflare.com'
const MCP_RESOURCE = `${MCP_ORIGIN}/mcp`
const DOWNSTREAM_CODE_VERIFIER = 'test-downstream-code-verifier'
const DOWNSTREAM_CODE_CHALLENGE = 'I4fhllfHqqQsgap17V2SDI0scSei8H7U0e0rZBDIcbo'

/** Register a client via the provider's RFC 7591 endpoint; returns its id. */
async function registerClient(): Promise<string> {
  const res = await exports.default.fetch(
    new Request(`${MCP_ORIGIN}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: 'none'
      })
    })
  )
  expect(res.status).toBe(201)
  return ((await res.json()) as { client_id: string }).client_id
}

function authorizeUrl(params: Record<string, string>): string {
  const u = new URL(`${MCP_ORIGIN}/authorize`)
  u.searchParams.set('resource', MCP_RESOURCE)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  u.searchParams.set('code_challenge', DOWNSTREAM_CODE_CHALLENGE)
  u.searchParams.set('code_challenge_method', 'S256')
  return u.toString()
}

function embeddedTemplateScopes(html: string): Record<string, string[]> {
  const encoded = html.match(/const TEMPLATES = ([^;]+);/)?.[1]
  expect(encoded).toBeTruthy()
  return JSON.parse(encoded!) as Record<string, string[]>
}

function embeddedInitialScopes(html: string): string[] {
  const encoded = html.match(/const INITIAL_SCOPES = ([^;]+);/)?.[1]
  expect(encoded).toBeTruthy()
  return JSON.parse(encoded!) as string[]
}

/** The consent dialog posts back only this browser-bound handle; the request stays server-side. */
function consentHandle(html: string): string {
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1]
  expect(handle).toBeTruthy()
  return handle!
}

async function beginAuthorization(options: { state?: string; scopes?: string } = {}): Promise<{
  clientId: string
  state: string
  sessionCookie: string
  location: string
}> {
  const clientId = await registerClient()
  const authRes = await exports.default.fetch(
    new Request(
      authorizeUrl({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        resource: MCP_RESOURCE,
        code_challenge: DOWNSTREAM_CODE_CHALLENGE,
        code_challenge_method: 'S256',
        scope: options.scopes ?? 'user:read',
        ...(options.state === undefined ? {} : { state: options.state })
      })
    )
  )
  const html = await authRes.text()
  const consentCookie = cookiesFrom(authRes)
  const handle = consentHandle(html)

  const postRes = await exports.default.fetch(
    new Request(`${MCP_ORIGIN}/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: consentCookie },
      body: new URLSearchParams({
        handle,
        scopes: options.scopes ?? 'user:read'
      }).toString(),
      redirect: 'manual'
    })
  )
  expect(postRes.status).toBe(302)
  const location = postRes.headers.get('location')!
  return {
    clientId,
    state: new URL(location).searchParams.get('state')!,
    sessionCookie: cookiesFrom(postRes),
    location
  }
}

function useCloudflareAuthSuccess(scope = 'user:read'): {
  userCalls: () => number
  accountCalls: () => number
} {
  let userCalls = 0
  let accountCalls = 0
  server.use(
    http.post('https://dash.cloudflare.com/oauth2/token', () =>
      HttpResponse.json({
        access_token: 'access-token',
        expires_in: 3600,
        refresh_token: 'refresh-token',
        scope,
        token_type: 'bearer'
      })
    ),
    http.get('https://api.cloudflare.com/client/v4/user', () => {
      userCalls++
      return HttpResponse.json(cfSuccess({ id: 'user-1', email: 'user@example.com' }))
    }),
    http.get('https://api.cloudflare.com/client/v4/accounts', () => {
      accountCalls++
      return HttpResponse.json(cfAccountsSuccess([{ id: 'acc-1', name: 'Account One' }]))
    })
  )
  return { userCalls: () => userCalls, accountCalls: () => accountCalls }
}

/** Collapse a response's Set-Cookie header(s) into a Cookie request header. */
function cookiesFrom(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? '']
  return raw
    .filter(Boolean)
    .map((c) => c.split(';')[0])
    .join('; ')
}

type Datapoint = { indexes?: string[]; blobs?: Array<string | null> }

/** Index1 values of every datapoint written via the spied MCP_METRICS binding. */
function writtenEvents(spy: ReturnType<typeof vi.spyOn>): string[] {
  return (spy.mock.calls as unknown[][]).map((args) => (args[0] as Datapoint)?.indexes?.[0] ?? '')
}

let metricsSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  metricsSpy = vi.spyOn(env.MCP_METRICS, 'writeDataPoint')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await clearKv(env.OAUTH_KV)
})

describe('OAuth metadata policy', () => {
  it('serves the OpenAI app verification token', async () => {
    const response = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/.well-known/openai-apps-challenge`)
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    await expect(response.text()).resolves.toBe('dQ0VUqjILNASTqFl73Rc8kt2ttMpEMmpqEZWsRhlpfc')
  })

  it('serves the Muse connector verification file', async () => {
    const response = await exports.default.fetch(
      new Request(
        `${MCP_ORIGIN}/.well-known/muse-challenge/20ba9ff978f128aafaf42f89e80dea7443a4fdab46ee01e1b9e03b1bbaf3251c`
      )
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    await expect(response.text()).resolves.toBe(
      'muse-challenge=20ba9ff978f128aafaf42f89e80dea7443a4fdab46ee01e1b9e03b1bbaf3251c'
    )
  })

  it('advertises the canonical MCP endpoint as the protected resource', async () => {
    const response = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`)
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ resource: MCP_RESOURCE })
  })

  it('advertises RFC 9207 authorization response issuer support', async () => {
    const response = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/.well-known/oauth-authorization-server`)
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      issuer: MCP_ORIGIN,
      authorization_response_iss_parameter_supported: true
    })
  })
  it('advertises the scope catalogue on the authorization server, and the required scopes on the resource', async () => {
    // Two lists with one name: the authorization server's is everything it can grant (RFC 8414);
    // the resource's is what any access needs (RFC 9728), which clients request first.
    const server = (await (
      await exports.default.fetch(
        new Request(`${MCP_ORIGIN}/.well-known/oauth-authorization-server`)
      )
    ).json()) as { scopes_supported?: string[] }
    expect(server.scopes_supported).toEqual([...ALL_SCOPES])

    const resource = (await (
      await exports.default.fetch(
        new Request(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`)
      )
    ).json()) as { scopes_supported?: string[] }
    expect(resource.scopes_supported).toEqual(['user:read', 'account:read'])

    const challenge = await exports.default.fetch(
      new Request(MCP_RESOURCE, {
        method: 'GET',
        headers: { Host: 'mcp.cloudflare.com', Accept: 'application/json, text/event-stream' }
      })
    )
    expect(challenge.status).toBe(401)
    expect(challenge.headers.get('WWW-Authenticate')).toContain('scope="user:read account:read"')
  })
})

describe('GET /authorize', () => {
  it('renders the consent dialog for a registered client', async () => {
    const clientId = await registerClient()

    const res = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          resource: MCP_RESOURCE,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256',
          scope: 'user:read'
        })
      )
    )

    expect(res.status).toBe(200)
    const body = await res.text()
    // Consent form with CSRF protection and a session-binding cookie.
    expect(body).toContain('<form')
    expect(res.headers.get('Set-Cookie')).toBeTruthy()
    // Cloudflare's authorization screen picks individual scopes. This page offers
    // the built-in templates, plus any saved in the browser by the old picker, and
    // says where to narrow them. New templates can no longer be saved.
    expect(body).not.toContain('data-scope=')
    expect(body).not.toContain('Save as template')
    expect(body).toContain('cf-mcp-consent:user-templates:v1')
    expect(body).toContain('You can narrow scopes further, later in the authorization flow.')
    expect(body).toContain(
      'Clients that support stepup auth can request more scopes when calling tools.'
    )

    const templates = embeddedTemplateScopes(body)
    expect(Object.keys(templates)).toEqual(['minimal', 'read-only', 'full-access'])
    // Minimal is identity and accounts only; step-up adds the rest when a tool needs it.
    expect([...templates['minimal']].sort()).toEqual([
      'account:read',
      'offline_access',
      'user:read'
    ])
    expect(templates['read-only']).toHaveLength(202)
    expect(templates['read-only']).toContain('teams-pii.read')
    expect(templates['full-access']).toHaveLength(403)
    expect(templates['full-access']).toContain('logs.write')
    expect(templates['full-access']).toContain('ssl-and-certificates.read')
    expect(templates['read-only']).toContain('realtime.read')
    expect(templates['full-access']).toContain('realtime.read')
    expect(templates['full-access']).not.toContain('realtime.realtime')
    // The internal billing scopes are granted by step-up only, so no template asks for them.
    expect(ALL_SCOPES).toEqual(expect.arrayContaining(['billing:read', 'billing:write']))
    for (const scope of ['billing:read', 'billing:write']) {
      expect(templates['read-only']).not.toContain(scope)
      expect(templates['full-access']).not.toContain(scope)
    }
    // Happy path emits no auth_user event.
    expect(writtenEvents(metricsSpy)).not.toContain('auth_user')
  })

  it('treats a request for only the required scopes as no preference: the Minimal default', async () => {
    // What an MCP client sends after reading the 401's scope="user:read account:read".
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'user:read account:read'
        })
      )
    )

    expect(response.status).toBe(200)
    const body = await response.text()
    // Minimal is the default; step-up asks for the rest when a tool needs it.
    expect([...embeddedInitialScopes(body)].sort()).toEqual([
      'account:read',
      'offline_access',
      'user:read'
    ])
    expect(body).toContain('const INITIAL_TEMPLATE = "minimal";')
    expect(body).toContain('const PRESELECT = true;')
  })

  it('does not preselect Full access when a client asks for every scope', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: SCOPE_TEMPLATES['full-access'].scopes.join(' ')
        })
      )
    )

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('const INITIAL_TEMPLATE = "full-access";')
    expect(body).toContain('const PRESELECT = false;')
    expect(body).toContain('id="chooseAccess"')
  })

  it('defaults to Minimal and labels the client unverified when no scope is requested', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI
        })
      )
    )

    expect(response.status).toBe(200)
    const body = await response.text()
    expect([...embeddedInitialScopes(body)].sort()).toEqual([
      'account:read',
      'offline_access',
      'user:read'
    ])
    expect(body).toContain('const INITIAL_TEMPLATE = "minimal";')
    expect(body).toContain(
      '<span class="client-verification" id="clientVerification">Unverified client</span>'
    )
    expect(body).toContain('<span class="client-detail-host">app.example.com</span>')
  })

  it('preserves valid requested scopes and preselects them with required scopes', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'access.write'
        })
      )
    )

    expect(response.status).toBe(200)
    const html = await response.text()
    expect(embeddedInitialScopes(html)).toEqual([
      'access.write',
      'user:read',
      'offline_access',
      'account:read'
    ])
    // The page lists what the client asked for, by name.
    expect(html).toContain('This client asked for:')
    expect(html).toContain('<li class="badge">Access: Apps and Policies Write</li>')
    // A write scope is offered, not chosen for the user.
    expect(html).toContain('const PRESELECT = false;')
  })

  it('accepts a step-up request for an internal billing scope', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'user:read account:read billing:write'
        })
      )
    )

    expect(response.status).toBe(200)
    const html = await response.text()
    expect(embeddedInitialScopes(html)).toContain('billing:write')
    expect(html).toContain('<li class="badge">Billing Write</li>')
    // A write scope is offered, not chosen for the user.
    expect(html).toContain('const PRESELECT = false;')
  })

  it('preselects a step-up request for an internal billing read scope', async () => {
    // A Spend Policies read steps up to billing:read. It is outside every template but still a
    // read, so it is preselected and the page doesn't claim it can change the account.
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'user:read account:read billing:read'
        })
      )
    )

    expect(response.status).toBe(200)
    const html = await response.text()
    expect(embeddedInitialScopes(html)).toContain('billing:read')
    expect(html).toContain('const INITIAL_TEMPLATE = "__requested__";')
    expect(html).toContain('const PRESELECT = true;')
    expect(html).not.toContain('id="chooseAccess"')
  })

  it('rejects a resource other than the canonical MCP endpoint', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          resource: MCP_ORIGIN,
          state: 'client-state'
        })
      ),
      { redirect: 'manual' }
    )

    expect(response.status).toBe(302)
    const redirect = new URL(response.headers.get('location')!)
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI)
    expect(redirect.searchParams.get('error')).toBe('invalid_target')
    expect(redirect.searchParams.get('state')).toBe('client-state')
    expect(redirect.searchParams.get('iss')).toBe(MCP_ORIGIN)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(writtenEvents(metricsSpy)).not.toContain('auth_user')
    expect((await env.OAUTH_KV.list({ prefix: 'grant:' })).keys).toHaveLength(0)
  })

  it('rejects unknown requested scopes instead of silently downgrading them', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'access:write'
        })
      )
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Unknown OAuth scope: access:write')
  })

  it('always shows consent, including for repeated read-only requests', async () => {
    const clientId = await registerClient()
    const request = () =>
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'user:read'
        })
      )

    const firstResponse = await exports.default.fetch(request())
    const secondResponse = await exports.default.fetch(request())

    expect(firstResponse.status).toBe(200)
    expect(secondResponse.status).toBe(200)
    expect(await firstResponse.text()).toContain('<form')
    expect(await secondResponse.text()).toContain('<form')
  })

  it('silently drops stale custom-template scopes outside the catalog', async () => {
    const clientId = await registerClient()
    const authRes = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256',
          scope: 'user:read'
        })
      )
    )
    const html = await authRes.text()
    const form = new URLSearchParams({ handle: consentHandle(html) })
    form.append('scopes', 'dns.read')
    form.append('scopes', 'removed-from-catalog.read')
    const response = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookiesFrom(authRes)
        },
        body: form.toString(),
        redirect: 'manual'
      })
    )

    expect(response.status).toBe(302)
    const forwardedScopes = new URL(response.headers.get('location')!).searchParams
      .get('scope')!
      .split(' ')
    expect(forwardedScopes).toContain('dns.read')
    expect(forwardedScopes).toContain('user:read')
    expect(forwardedScopes).toContain('account:read')
    expect(forwardedScopes).toContain('offline_access')
    expect(forwardedScopes).not.toContain('removed-from-catalog.read')
  })

  it('forwards only the edited base scopes, keeping the Cloudflare URL short', async () => {
    // Some corporate proxies reject URLs over 16 KB; full access alone puts ~8 KB of scopes in it.
    const clientId = await registerClient()
    const authRes = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256',
          scope: 'user:read account:read'
        })
      )
    )
    const html = await authRes.text()
    expect(html).toContain('<summary>Advanced</summary>')
    expect(html).toContain('<label for="scopesBox" class="field-label">Edit base scopes</label>')

    const edited = ['zone.write', 'workers-scripts.write', 'ssl-and-certificates.write']
    const form = new URLSearchParams({ handle: consentHandle(html), decision: 'approve' })
    for (const scope of edited) form.append('scopes', scope)
    const response = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookiesFrom(authRes)
        },
        body: form.toString(),
        redirect: 'manual'
      })
    )

    expect(response.status).toBe(302)
    const location = response.headers.get('location')!
    expect(new URL(location).searchParams.get('scope')!.split(' ').sort()).toEqual(
      [...edited, 'user:read', 'account:read', 'offline_access'].sort()
    )
    expect(location.length).toBeLessThan(1024)
  })

  it('sends Cancel back to the MCP client as access_denied, without going to Cloudflare', async () => {
    const clientId = await registerClient()
    const authRes = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256',
          scope: 'user:read',
          state: 'client-state'
        })
      )
    )
    const html = await authRes.text()
    expect(html).toContain('name="decision" value="deny"')

    const response = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookiesFrom(authRes)
        },
        body: new URLSearchParams({ handle: consentHandle(html), decision: 'deny' }).toString(),
        redirect: 'manual'
      })
    )

    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location')!)
    expect(location.origin + location.pathname).toBe(REDIRECT_URI)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe('client-state')
    expect(location.searchParams.get('iss')).toBe(MCP_ORIGIN)
  })

  it('does not redirect a known client with an invalid redirect URI', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'https://attacker.example/callback',
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256'
        })
      ),
      { redirect: 'manual' }
    )

    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect(await response.text()).toContain('Invalid redirect URI')
  })

  it('redirects a known client PKCE error with state and issuer', async () => {
    const clientId = await registerClient()
    const url = new URL(`${MCP_ORIGIN}/authorize`)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      resource: MCP_RESOURCE,
      state: 'client-state'
    }).toString()
    const response = await exports.default.fetch(new Request(url), { redirect: 'manual' })

    expect(response.status).toBe(302)
    const redirect = new URL(response.headers.get('location')!)
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI)
    expect(redirect.searchParams.get('error')).toBe('invalid_request')
    expect(redirect.searchParams.get('state')).toBe('client-state')
    expect(redirect.searchParams.get('iss')).toBe(MCP_ORIGIN)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('redirects an unsupported response type with the correct OAuth code', async () => {
    const clientId = await registerClient()
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'unsupported',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          state: 'client-state',
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256'
        })
      ),
      { redirect: 'manual' }
    )

    expect(response.status).toBe(302)
    const redirect = new URL(response.headers.get('location')!)
    expect(redirect.searchParams.get('error')).toBe('unsupported_response_type')
    expect(redirect.searchParams.get('state')).toBe('client-state')
    expect(redirect.searchParams.get('iss')).toBe(MCP_ORIGIN)
  })

  it('returns a local invalid_request page for an unknown client', async () => {
    const res = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: 'does-not-exist',
          redirect_uri: REDIRECT_URI,
          resource: MCP_RESOURCE,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256'
        })
      )
    )

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('Invalid client_id')
    expect(writtenEvents(metricsSpy)).not.toContain('auth_user')
  })

  it('returns a local retryable error when CIMD metadata resolution fails', async () => {
    vi.spyOn(
      (env as Env & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER,
      'lookupClient'
    ).mockRejectedValueOnce(
      new CimdFetchError('https://client.example.com/oauth.json', new Error('upstream timeout'))
    )

    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: 'https://client.example.com/oauth.json',
          redirect_uri: REDIRECT_URI,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256'
        })
      )
    )

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('30')
    expect(await response.text()).toContain('Client metadata is temporarily unavailable')
    expect(writtenEvents(metricsSpy)).not.toContain('auth_user')
  })

  it('returns a local invalid_request page when client_id is missing', async () => {
    const response = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          redirect_uri: REDIRECT_URI,
          code_challenge: DOWNSTREAM_CODE_CHALLENGE,
          code_challenge_method: 'S256'
        })
      )
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('client_id is required')
    expect(writtenEvents(metricsSpy)).not.toContain('auth_user')
  })
})

describe('GET /oauth/callback', () => {
  it('completes the full login flow and redirects back to the client with a code', async () => {
    const { state: cfState, sessionCookie } = await beginAuthorization()

    // The state forwarded to Cloudflare is an opaque token (RFC 6749 §10.12),
    // not a base64-encoded AuthRequest. Decoding it must NOT yield JSON with
    // request fields like client_id/redirect_uri (the pre-opaque-state shape).
    let decodedAsJson: unknown
    try {
      decodedAsJson = JSON.parse(atob(cfState))
    } catch {
      decodedAsJson = null
    }
    expect(decodedAsJson).not.toMatchObject({ clientId: expect.anything() })
    expect(decodedAsJson).not.toMatchObject({ redirectUri: expect.anything() })

    useCloudflareAuthSuccess()

    // GET /oauth/callback -> 302 back to the client redirect URI with a code.
    const cbRes = await exports.default.fetch(
      new Request(
        `${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(cfState)}`,
        { headers: { Cookie: sessionCookie }, redirect: 'manual' }
      )
    )

    expect(cbRes.status).toBe(302)
    const redirect = new URL(cbRes.headers.get('location')!)
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI)
    expect(redirect.searchParams.get('code')).toBeTruthy()
    expect(redirect.searchParams.get('iss')).toBe(MCP_ORIGIN)

    // A successful login records an auth_user datapoint with the userId (blob3)
    // and no error message (blob4).
    const authUserCall = (metricsSpy.mock.calls as unknown[][]).find(
      (args) => (args[0] as Datapoint)?.indexes?.[0] === 'auth_user'
    )
    expect(authUserCall).toBeTruthy()
    const dp = authUserCall![0] as Datapoint
    expect(dp.blobs?.[2]).toBe('user-1')
    expect(dp.blobs?.[3]).toBeFalsy()
  })

  /** Sign in end to end and exchange the code, returning a refresh() for the issued refresh token. */
  async function signInAndIssueTokens(): Promise<{ refresh: () => Promise<Response> }> {
    const { clientId, state, sessionCookie } = await beginAuthorization()
    useCloudflareAuthSuccess()
    const callback = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: sessionCookie },
        redirect: 'manual'
      })
    )
    const code = new URL(callback.headers.get('location')!).searchParams.get('code')!
    const token = (body: Record<string, string>) =>
      exports.default.fetch(
        new Request(`${MCP_ORIGIN}/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(body).toString()
        })
      )
    const tokens = (await (
      await token({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_verifier: DOWNSTREAM_CODE_VERIFIER
      })
    ).json()) as { refresh_token: string }
    expect((await env.OAUTH_KV.list({ prefix: 'grant:' })).keys).toHaveLength(1)
    return {
      refresh: () =>
        token({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: clientId
        })
    }
  }

  it('revokes the grant when Cloudflare says the upstream refresh token is dead', async () => {
    const { refresh } = await signInAndIssueTokens()

    // The user revoked the app at Cloudflare: the upstream refresh answers invalid_grant.
    server.use(
      http.post('https://dash.cloudflare.com/oauth2/token', () =>
        HttpResponse.text('invalid grant', { status: 400 })
      )
    )
    const response = await refresh()
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_grant' })
    // workers-oauth-provider 1.x revoked the grant, so the client reauthorizes.
    expect((await env.OAUTH_KV.list({ prefix: 'grant:' })).keys).toHaveLength(0)
  })

  it.each([
    // A bug on our side: before, a 400 mapped to invalid_grant and revoked every affected grant.
    [
      'our request is rejected (invalid_request)',
      400,
      { error: 'invalid_request' },
      502,
      'server_error'
    ],
    // Our own client credentials: before, the MCP client was told invalid_client.
    [
      'our client credentials are rejected (invalid_client)',
      401,
      { error: 'invalid_client' },
      502,
      'server_error'
    ],
    // An outage: before, a non-retryable 502 server_error.
    ['Cloudflare is down (500)', 500, { error: 'server_error' }, 503, 'temporarily_unavailable']
  ])(
    'keeps the grant when the upstream refresh fails because %s, and it refreshes once Cloudflare recovers',
    async (_label, upstreamStatus, upstreamBody, status, error) => {
      const { refresh } = await signInAndIssueTokens()

      server.use(
        http.post('https://dash.cloudflare.com/oauth2/token', () =>
          HttpResponse.json(upstreamBody, { status: upstreamStatus })
        )
      )
      const failed = await refresh()
      expect(failed.status).toBe(status)
      await expect(failed.json()).resolves.toMatchObject({ error })
      if (error === 'temporarily_unavailable') expect(failed.headers.get('Retry-After')).toBe('30')
      expect((await env.OAUTH_KV.list({ prefix: 'grant:' })).keys).toHaveLength(1)

      useCloudflareAuthSuccess()
      const recovered = await refresh()
      expect(recovered.status).toBe(200)
      await expect(recovered.json()).resolves.toMatchObject({ access_token: expect.any(String) })
    }
  )

  it('carries a requested write scope through the complete OAuth exchange', async () => {
    const { clientId, state, sessionCookie, location } = await beginAuthorization({
      scopes: 'access.write'
    })
    const upstreamScopes = new URL(location).searchParams.get('scope')?.split(' ') ?? []
    expect(upstreamScopes).toEqual(
      expect.arrayContaining(['access.write', 'user:read', 'account:read', 'offline_access'])
    )

    useCloudflareAuthSuccess('access.write user:read account:read offline_access')
    const callback = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: sessionCookie },
        redirect: 'manual'
      })
    )
    const code = new URL(callback.headers.get('location')!).searchParams.get('code')
    expect(code).toBeTruthy()

    const tokenParams = {
      grant_type: 'authorization_code',
      code: code!,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: DOWNSTREAM_CODE_VERIFIER
    }
    const mismatchedResourceResponse = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...tokenParams, resource: `${MCP_ORIGIN}/other` }).toString()
      })
    )
    expect(mismatchedResourceResponse.status).toBe(400)
    await expect(mismatchedResourceResponse.json()).resolves.toMatchObject({
      error: 'invalid_target'
    })

    // Omitting resource inherits the grant's canonical MCP resource binding.
    const tokenResponse = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(tokenParams).toString()
      })
    )
    expect(tokenResponse.status).toBe(200)
    const token = (await tokenResponse.json()) as { scope: string }
    expect(token.scope.split(' ')).toEqual(
      expect.arrayContaining(['access.write', 'user:read', 'account:read', 'offline_access'])
    )
  })

  it('claims only the scopes Cloudflare granted, not every scope the user picked', async () => {
    const { clientId, state, sessionCookie } = await beginAuthorization({ scopes: 'access.write' })
    // The user picked access.write, but Cloudflare granted only the bootstrap scopes.
    useCloudflareAuthSuccess('user:read account:read offline_access')
    const callback = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: sessionCookie },
        redirect: 'manual'
      })
    )
    const code = new URL(callback.headers.get('location')!).searchParams.get('code')!
    const token = (await (
      await exports.default.fetch(
        new Request(`${MCP_ORIGIN}/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: clientId,
            redirect_uri: REDIRECT_URI,
            code_verifier: DOWNSTREAM_CODE_VERIFIER
          }).toString()
        })
      )
    ).json()) as { scope: string }
    expect(token.scope.split(' ').sort()).toEqual(['account:read', 'offline_access', 'user:read'])
  })

  it('serves modern MCP without externally resolving the provider-issued token', async () => {
    const { clientId, state, sessionCookie } = await beginAuthorization()
    const probes = useCloudflareAuthSuccess()
    const callback = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: sessionCookie },
        redirect: 'manual'
      })
    )
    const code = new URL(callback.headers.get('location')!).searchParams.get('code')
    expect(code).toBeTruthy()

    const tokenResponse = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code!,
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_verifier: DOWNSTREAM_CODE_VERIFIER,
          resource: MCP_RESOURCE
        }).toString()
      })
    )
    expect(tokenResponse.status).toBe(200)
    const { access_token } = (await tokenResponse.json()) as { access_token: string }
    expect(probes.userCalls()).toBe(1)
    expect(probes.accountCalls()).toBe(1)

    const mcpResponse = await exports.default.fetch(modernMcpRequest(access_token, 'tools/list'))
    const mcpBody = await parseMcpResult(mcpResponse)

    expect(mcpResponse.status).toBe(200)
    expect(probes.userCalls()).toBe(1)
    expect(probes.accountCalls()).toBe(1)
    expect(mcpBody.result?.resultType).toBe('complete')
    expect(mcpBody.result?.tools?.map((tool) => tool.name)).toEqual([
      'docs',
      'search',
      'execute',
      'whoami',
      ...MCP_APP_TOOLS.map((tool) => tool.name)
    ])
    expect((await env.OAUTH_KV.list({ prefix: 'client:' })).keys).toHaveLength(1)
  })

  it('preserves Unicode downstream client state without encoding it into upstream state', async () => {
    const downstreamState = 'client-state-🔐-你好'
    const { state, sessionCookie } = await beginAuthorization({ state: downstreamState })
    // The upstream state is an opaque 256-bit handle; the client's state stays server-side.
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)

    useCloudflareAuthSuccess()
    const res = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: sessionCookie },
        redirect: 'manual'
      })
    )

    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('state')).toBe(downstreamState)
  })

  it('keeps the upstream authorization URL bounded for large downstream state', async () => {
    const short = await beginAuthorization({ state: 'short' })
    const large = await beginAuthorization({ state: 'x'.repeat(8192) })

    expect(large.location.length).toBe(short.location.length)
    expect(large.location.length).toBeLessThan(2048)
  })

  it('finishes two authorizations started in the same browser, in either order', async () => {
    const first = await beginAuthorization({ state: 'tab-a' })
    const second = await beginAuthorization({ state: 'tab-b' })
    useCloudflareAuthSuccess()
    const cookie = `${first.sessionCookie}; ${second.sessionCookie}`
    const finish = (state: string) =>
      exports.default.fetch(
        new Request(
          `${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`,
          {
            headers: { Cookie: cookie },
            redirect: 'manual'
          }
        )
      )

    const b = await finish(second.state)
    const a = await finish(first.state)
    expect(new URL(b.headers.get('location')!).searchParams.get('state')).toBe('tab-b')
    expect(new URL(a.headers.get('location')!).searchParams.get('state')).toBe('tab-a')
  })

  it('tells the MCP client access_denied when the user declines at Cloudflare', async () => {
    const { state, sessionCookie } = await beginAuthorization({ state: 'client-state' })

    const res = await exports.default.fetch(
      new Request(
        `${MCP_ORIGIN}/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: sessionCookie }, redirect: 'manual' }
      )
    )

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.origin + location.pathname).toBe(REDIRECT_URI)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe('client-state')
    expect(location.searchParams.get('iss')).toBe(MCP_ORIGIN)
  })

  it('rejects a valid state token without its session-binding cookie', async () => {
    const { state } = await beginAuthorization()

    const res = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        redirect: 'manual'
      })
    )

    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain('started in a different browser or browser profile')
    expect(html).toContain('Error code: invalid_request')
  })

  it('rejects a valid state token bound to a different browser session', async () => {
    const first = await beginAuthorization()
    const second = await beginAuthorization()

    const res = await exports.default.fetch(
      new Request(
        `${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(first.state)}`,
        { headers: { Cookie: second.sessionCookie }, redirect: 'manual' }
      )
    )

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('started in a different browser or browser profile')
  })

  it('rejects replay after a state token has completed authorization', async () => {
    const { state, sessionCookie } = await beginAuthorization()
    useCloudflareAuthSuccess()
    const callbackUrl = `${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`

    const first = await exports.default.fetch(
      new Request(callbackUrl, { headers: { Cookie: sessionCookie }, redirect: 'manual' })
    )
    expect(first.status).toBe(302)

    const replay = await exports.default.fetch(
      new Request(callbackUrl, { headers: { Cookie: sessionCookie }, redirect: 'manual' })
    )
    expect(replay.status).toBe(400)
    const html = await replay.text()
    expect(html).toContain('This sign-in has already finished')
    expect(html).toContain('If your app shows Cloudflare as connected, you can close this page.')
    expect(html).not.toContain('start again')
  })

  it('explains a consent form submitted twice as a finished sign-in', async () => {
    const clientId = await registerClient()
    const authRes = await exports.default.fetch(
      new Request(
        authorizeUrl({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: 'user:read'
        })
      )
    )
    const consentCookie = cookiesFrom(authRes)
    const handle = consentHandle(await authRes.text())
    const submit = () =>
      exports.default.fetch(
        new Request(`${MCP_ORIGIN}/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: consentCookie },
          body: new URLSearchParams({ handle, scopes: 'user:read' }).toString(),
          redirect: 'manual'
        })
      )

    expect((await submit()).status).toBe(302)
    const again = await submit()

    expect(again.status).toBe(400)
    expect(await again.text()).toContain('This sign-in has already finished')
  })

  it('returns 400 invalid_request when the code is missing', async () => {
    const res = await exports.default.fetch(new Request(`${MCP_ORIGIN}/oauth/callback`))

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('invalid_request')
  })

  it('logs an auth_user error when state is missing', async () => {
    const res = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode`)
    )

    // No state -> finishUpstream throws -> caught -> auth_user error logged.
    expect(res.status).toBe(400)
    expect(writtenEvents(metricsSpy)).toContain('auth_user')
  })

  it.each([
    ['unknown', crypto.randomUUID()],
    ['malformed', 'not-a-uuid'],
    ['oversized', 'x'.repeat(1024)]
  ])('rejects an %s state token as invalid_request', async (_, state) => {
    const res = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: '__Host-oauth-upstream-0123456789abcdef=deadbeef' }
      })
    )

    expect(res.status).toBe(400)
    expect(await res.text()).toContain('invalid_request')
    expect(writtenEvents(metricsSpy)).toContain('auth_user')
  })

  it('rejects whitespace-prefixed or handle-derived upstream cookies without consuming the transaction', async () => {
    const { state, sessionCookie } = await beginAuthorization({ state: 'client-state' })
    const upstreamCookie = sessionCookie
      .split('; ')
      .find((cookie) => cookie.startsWith('__Host-oauth-upstream-'))!
    const callbackUrl = `${MCP_ORIGIN}/oauth/callback?code=authcode&state=${encodeURIComponent(state)}`

    for (const prefix of ['\x0b', '\x0c', '\xa0', '\u2000']) {
      const res = await exports.default.fetch(
        new Request(callbackUrl, {
          headers: { Cookie: `other=1; ${prefix}${upstreamCookie}` },
          redirect: 'manual'
        })
      )
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('Error code: invalid_request')
    }

    const eq = upstreamCookie.indexOf('=')
    const cookieName = upstreamCookie.slice(0, eq)
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state))
    const stateHash = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
    const forgedHashRes = await exports.default.fetch(
      new Request(callbackUrl, {
        headers: { Cookie: `${cookieName}=${stateHash}` },
        redirect: 'manual'
      })
    )
    expect(forgedHashRes.status).toBe(400)
    expect(await forgedHashRes.text()).toContain('Error code: invalid_request')

    useCloudflareAuthSuccess()
    const validRes = await exports.default.fetch(
      new Request(callbackUrl, { headers: { Cookie: upstreamCookie }, redirect: 'manual' })
    )
    expect(validRes.status).toBe(302)
  })

  it('remembers an approved built-in template in a cookie and does not set it on cancel', async () => {
    const clientId = await registerClient()
    const getUrl = authorizeUrl({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: 'user:read account:read'
    })

    // 1. Cancel does not set the remembered-choice cookie.
    const firstGet = await exports.default.fetch(new Request(getUrl))
    const firstHtml = await firstGet.text()
    const firstHandle = firstHtml.match(/name="handle" value="([^"]+)"/)![1]
    const firstCookie = firstGet.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    const denied = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: firstCookie
        },
        body: new URLSearchParams({ handle: firstHandle, decision: 'deny' }).toString(),
        redirect: 'manual'
      })
    )
    expect(denied.status).toBe(302)
    expect(
      denied.headers.getSetCookie().some((c) => c.startsWith('cf_mcp_consent_template='))
    ).toBe(false)

    // 2. Approving Read only sets the cookie, and the next baseline GET /authorize preselects it.
    const secondGet = await exports.default.fetch(new Request(getUrl))
    const secondHtml = await secondGet.text()
    const secondHandle = secondHtml.match(/name="handle" value="([^"]+)"/)![1]
    const secondCookie = secondGet.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    const approved = await exports.default.fetch(
      new Request(`${MCP_ORIGIN}/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: secondCookie
        },
        body: new URLSearchParams([
          ['handle', secondHandle],
          ['decision', 'approve'],
          ...SCOPE_TEMPLATES['read-only'].scopes.map((s) => ['scopes', s])
        ]).toString(),
        redirect: 'manual'
      })
    )
    expect(approved.status).toBe(302)
    const remembered = approved.headers
      .getSetCookie()
      .find((c) => c.startsWith('cf_mcp_consent_template='))
    expect(remembered).toContain('cf_mcp_consent_template=read-only')
    expect(remembered).toContain('HttpOnly')
    expect(remembered).toContain('Path=/authorize')

    const reconnect = await exports.default.fetch(
      new Request(getUrl, { headers: { Cookie: remembered!.split(';')[0] } })
    )
    const reconnectHtml = await reconnect.text()
    expect(reconnectHtml).toContain('const INITIAL_TEMPLATE = "read-only";')
    expect(reconnectHtml).toContain('const PRESELECT = true;')
  })
})
