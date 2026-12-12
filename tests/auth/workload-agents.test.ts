import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { API_BASE, cfError, cfSuccess } from '../helpers/cloudflare-api'
import { clearKv } from '../helpers/kv'
import { callTool, toolText } from '../helpers/mcp'
import { server } from '../setup/msw'

/**
 * Agents signing in with a Workload Authorization Grant, through the real
 * provider: a platform signs a grant, `/token` exchanges it, and the token
 * that comes back acts as the linked Cloudflare account with a credential
 * minted for that agent.
 */

const ORIGIN = 'https://mcp.cloudflare.com'
const ISSUER = 'https://agents.example.com'
const ACCOUNT = { id: 'account-1', name: 'Account One' }
const MINTING_TOKEN = 'test-minting-token'
const POLICIES = [
  {
    effect: 'allow',
    permission_groups: [{ id: 'workers-scripts-read' }],
    resources: { [`com.cloudflare.api.account.${ACCOUNT.id}`]: '*' }
  }
]
const TOKENS_URL = `${API_BASE}/accounts/${ACCOUNT.id}/tokens`

function links(link: Record<string, unknown> = {}): string {
  return JSON.stringify([
    { issuer: ISSUER, account: ACCOUNT, mintingToken: MINTING_TOKEN, policies: POLICIES, ...link }
  ])
}

// Before the first request loads the worker: the provider accepts grants only where agents are linked.
Object.assign(env, { WORKLOAD_AGENT_LINKS: links() })

let signingKey: CryptoKey
let publicJwk: JsonWebKey

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCodePoint(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function encode(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)))
}

/** A grant as the platform signs it, with `claims` overriding the defaults. */
async function signGrant(claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const signingInput = [
    encode({ alg: 'ES256', typ: 'oauth-wag+jwt', kid: 'test-key' }),
    encode({
      iss: ISSUER,
      sub: 'release-bot',
      aud: ORIGIN,
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      ...claims
    })
  ].join('.')
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    new TextEncoder().encode(signingInput)
  )
  return `${signingInput}.${base64url(new Uint8Array(signature))}`
}

/** Serve the platform's discovery document and keys, as the provider fetches them. */
function servePlatformKeys(issuer = ISSUER): void {
  server.use(
    http.get(`${issuer}/.well-known/openid-configuration`, () =>
      HttpResponse.json({ issuer, jwks_uri: `${issuer}/jwks` })
    ),
    http.get(`${issuer}/jwks`, () =>
      HttpResponse.json({ keys: [{ ...publicJwk, kid: 'test-key', alg: 'ES256', use: 'sig' }] })
    )
  )
}

interface MintRequest {
  authorization: string | null
  body: { name: string; expires_on: string; policies: unknown }
}

/** Answer Cloudflare's create-token endpoint and record what it was asked. */
function mockMint(
  respond: (count: number) => Response = (count) =>
    HttpResponse.json(cfSuccess({ id: `minted-${count}`, value: `cfat_minted_${count}` }))
): Array<MintRequest> {
  const requests: Array<MintRequest> = []
  server.use(
    http.post(TOKENS_URL, async ({ request }) => {
      requests.push({
        authorization: request.headers.get('Authorization'),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The worker's own request body.
        body: (await request.json()) as MintRequest['body']
      })
      return respond(requests.length)
    })
  )
  return requests
}

function exchange(assertion: string): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion
      })
    })
  )
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  error?: string
}

async function tokenResponse(response: Response): Promise<TokenResponse> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The provider's token response.
  return (await response.json()) as TokenResponse
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify'
  ])
  if (!('privateKey' in pair)) {
    throw new Error('expected a key pair')
  }
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey)
  if (!('kty' in exported)) {
    throw new Error('expected a JWK')
  }
  signingKey = pair.privateKey
  publicJwk = exported
})

afterEach(async () => {
  vi.useRealTimers()
  Object.assign(env, { WORKLOAD_AGENT_LINKS: links() })
  await clearKv(env.OAUTH_KV)
})

describe('an agent signing in with a Workload Authorization Grant', () => {
  it('gets a short token that acts as the linked account, with a credential minted for it', async () => {
    servePlatformKeys()
    const mints = mockMint()

    const response = await exchange(await signGrant())
    const token = await tokenResponse(response)

    expect(response.status).toBe(200)
    expect(token.expires_in).toBe(300)
    expect(token.refresh_token).toBeUndefined()

    expect(mints).toHaveLength(1)
    expect(mints[0].authorization).toBe(`Bearer ${MINTING_TOKEN}`)
    expect(mints[0].body.name).toBe('mcp-agent agents.example.com release-bot')
    expect(mints[0].body.policies).toEqual(POLICIES)
    // The minted credential outlives the MCP token holding it, by a minute.
    const mintedFor = Date.parse(mints[0].body.expires_on) - Date.now()
    expect(mintedFor).toBeGreaterThan(300_000)
    expect(mintedFor).toBeLessThanOrEqual(361_000)

    const whoami = await callTool(token.access_token ?? '', 'whoami', {})
    expect(whoami.result?.structuredContent).toEqual({
      id: `account:${ACCOUNT.id}`,
      name: ACCOUNT.name
    })
  })

  it('calls the Cloudflare API with its own minted credential', async () => {
    servePlatformKeys()
    mockMint()
    let authorization: string | null = null
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT.id}/workers/scripts`, ({ request }) => {
        authorization = request.headers.get('Authorization')
        return HttpResponse.json(cfSuccess([{ id: 'worker-1' }]))
      })
    )
    const { access_token: accessToken } = await tokenResponse(await exchange(await signGrant()))

    const result = await callTool(accessToken ?? '', 'execute', {
      code: 'async () => cloudflare.request({ method: "GET", path: `/accounts/${accountId}/workers/scripts` })'
    })

    expect(toolText(result)).toContain('worker-1')
    expect(authorization).toBe('Bearer cfat_minted_1')
  })

  it('is refused when its platform is not linked, and nothing is minted', async () => {
    const mints = mockMint()

    const response = await exchange(await signGrant({ iss: 'https://elsewhere.example.com' }))

    expect(response.status).toBe(400)
    expect((await tokenResponse(response)).error).toBe('invalid_grant')
    expect(mints).toHaveLength(0)
  })

  it('is refused when the link names other agents', async () => {
    Object.assign(env, { WORKLOAD_AGENT_LINKS: links({ subjects: ['triage-bot'] }) })
    servePlatformKeys()
    const mints = mockMint()

    const response = await exchange(await signGrant())

    expect(response.status).toBe(400)
    expect((await tokenResponse(response)).error).toBe('invalid_grant')
    expect(mints).toHaveLength(0)
  })

  it('is refused when the links are not valid configuration', async () => {
    Object.assign(env, { WORKLOAD_AGENT_LINKS: links({ mintingToken: '' }) })
    const mints = mockMint()

    const response = await exchange(await signGrant())

    expect((await tokenResponse(response)).error).toBe('invalid_grant')
    expect(mints).toHaveLength(0)
  })

  it('is told to try again when Cloudflare rate-limits the mint', async () => {
    servePlatformKeys()
    mockMint(() =>
      HttpResponse.json(cfError([{ code: 971, message: 'Rate limited' }]), {
        status: 429,
        headers: { 'Retry-After': '7' }
      })
    )

    const response = await exchange(await signGrant())

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('7')
    expect((await tokenResponse(response)).error).toBe('temporarily_unavailable')
  })

  it('gets a server error, not a refused grant, when the minting token is rejected', async () => {
    servePlatformKeys()
    mockMint(() =>
      HttpResponse.json(cfError([{ code: 9109, message: 'Invalid access token' }]), { status: 403 })
    )

    const response = await exchange(await signGrant())

    expect(response.status).toBe(502)
    expect((await tokenResponse(response)).error).toBe('server_error')
  })

  it('has its earlier credential deleted once that has expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    servePlatformKeys()
    mockMint()
    const deleted: Array<string> = []
    server.use(
      http.delete(`${TOKENS_URL}/:id`, ({ params }) => {
        deleted.push(String(params.id))
        return HttpResponse.json(cfSuccess({ id: params.id }))
      })
    )

    await exchange(await signGrant())
    // Still valid at the next sign-in: kept.
    vi.setSystemTime(Date.now() + 240_000)
    await exchange(await signGrant())
    await vi.waitFor(async () =>
      expect(await env.OAUTH_KV.list({ prefix: 'agent-tokens:' })).toMatchObject({
        keys: [{}]
      })
    )
    expect(deleted).toEqual([])

    // Seven minutes on, the first has expired.
    vi.setSystemTime(Date.now() + 180_000)
    await exchange(await signGrant())

    await vi.waitFor(() => expect(deleted).toEqual(['minted-1']))
  })

  it('finds the grant advertised in the authorization server metadata', async () => {
    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)
    )

    expect(await response.json()).toMatchObject({
      authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:wag']
    })
  })
})
