import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider'
import type { AuthorizationServerBinding } from '@cloudflare/workers-oauth-provider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WWW_AUTHENTICATE_META_KEY, oauth2 } from '../../src/oauth/index.js'
import {
  createResourceAuth,
  handleUpstream,
  redirectToUpstream,
  refreshUpstream
} from '../../src/oauth/workers.js'
import {
  ERAS,
  User,
  exampleServer,
  isJsonObject,
  parseJsonObject,
  startUpstream
} from './harness.js'
import type { Exchange, Upstream, UpstreamBehavior } from './harness.js'
import { MemoryKV } from './kv.js'

const AUTH_ORIGIN = 'https://auth.example.com'
const MCP_RESOURCE = 'https://mcp.example.com/mcp'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('split-worker OAuth (Auth Worker + MCP Resource Worker over Service Binding)', () => {
  it.each(ERAS)(
    'completes discovery, sign-in, and tool calls for a %s client across separate Workers',
    async (era) => {
      const split = await deploySplit()
      const user = new User(split, { era, url: MCP_RESOURCE })

      const { token, auth } = await user.whoami()

      expect(token).toMatch(/^upstream-access-/)
      expect(token).not.toBe(user.tokens()?.access_token)
      expect(auth.scopes).toEqual(['read:user'])
      expect(auth.userId).toBe('split-user-1')
      expect(auth.props).toEqual({ workspace: 'ws-split' })

      // Protected resource metadata came from the MCP Worker, AS endpoints from the Auth Worker.
      expect(
        split.mcpExchanges.map((e) => `${e.method} ${new URL(e.url).pathname} ${e.status}`)
      ).toEqual(
        expect.arrayContaining([
          'POST /mcp 401',
          'GET /.well-known/oauth-protected-resource/mcp 200',
          'POST /mcp 200'
        ])
      )
      expect(
        split.authExchanges.map((e) => `${e.method} ${new URL(e.url).pathname} ${e.status}`)
      ).toEqual([
        'GET /.well-known/oauth-authorization-server 200',
        'POST /register 201',
        'GET /authorize 200',
        'POST /authorize 302',
        'GET /callback 302',
        'POST /token 200'
      ])
    }
  )

  it('steps up across Workers by challenging with the MCP Worker metadata and re-authorizing at the Auth Worker', async () => {
    const split = await deploySplit()
    const user = new User(split, { url: MCP_RESOURCE })
    await user.client()

    expect(await user.text('write')).toBe('written')
    expect(await user.text('listRepos')).toBe('[{"name":"mcp"}]')

    const challenge = split.mcpExchanges.find((exchange) => exchange.status === 403)
    expect(challenge?.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )
    expect(user.authorizationUrls.map((url) => url.origin)).toEqual([AUTH_ORIGIN, AUTH_ORIGIN])
  })

  it('delivers tool-result _meta step-up across Workers for Codex without client lookups', async () => {
    const split = await deploySplit()
    const user = new User(split, { url: MCP_RESOURCE })
    await user.client()
    const accessToken = user.tokens()?.access_token ?? ''

    const response = await split.fetch(
      new Request(MCP_RESOURCE, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          'user-agent': 'codex-mcp-client/0.166.0',
          authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'write', arguments: {} }
        })
      })
    )
    expect(response.status).toBe(200)
    const payload = parseJsonObject(await response.text())
    const result = isJsonObject(payload.result) ? payload.result : undefined
    expect(result?.isError).toBe(true)
    const meta = isJsonObject(result?._meta) ? result._meta : undefined
    expect(meta?.[WWW_AUTHENTICATE_META_KEY]).toEqual([
      'Bearer realm="OAuth", error="insufficient_scope", scope="read:user repo", ' +
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error_description="Writing needs repo"'
    ])
  })

  it('refreshes expiring upstream tokens inside the Auth Worker without exposing secrets to the MCP Worker', async () => {
    let count = 0
    const split = await deploySplit({
      token: (_parameters, scopes) => {
        count++
        return {
          body: {
            access_token: `upstream-access-${count}`,
            refresh_token: `upstream-refresh-${count}`,
            expires_in: 600,
            scope: scopes.join(' ')
          }
        }
      }
    })
    const user = new User(split, { url: MCP_RESOURCE })
    const first = await user.whoami()
    expect(first.token).toBe('upstream-access-1')

    vi.setSystemTime(Date.now() + 11 * 60 * 1000)
    const second = await user.whoami()
    expect(second.token).toBe('upstream-access-2')
    expect(second.auth.props).toEqual({ workspace: 'ws-split' })
    expect(user.consentPages).toHaveLength(1)
  })

  it('rejects tokens at the MCP Worker after the grant is revoked in the Auth Worker', async () => {
    const split = await deploySplit()
    const user = new User(split, { url: MCP_RESOURCE })
    await user.client()
    const accessToken = user.tokens()?.access_token ?? ''

    const mcpRequest = () =>
      new Request(MCP_RESOURCE, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })

    expect((await split.fetch(mcpRequest())).status).toBe(200)

    const api = split.authServer.getOAuthApi(split.authEnv)
    const { items } = await api.listUserGrants('split-user-1')
    expect(items).toHaveLength(1)
    await api.revokeGrant(items[0]?.id ?? '', 'split-user-1')

    expect((await split.fetch(mcpRequest())).status).toBe(401)
  })

  it('uses custom authorizePath and callbackPath in handleUpstream and the default consent form', async () => {
    const split = await deploySplit(
      {},
      { authorizePath: '/oauth/authorize', callbackPath: '/oauth/callback' }
    )
    const user = new User(split, { url: MCP_RESOURCE })

    const { auth } = await user.whoami()
    expect(auth.scopes).toEqual(['read:user'])
    expect(user.consentPages[0]).toContain('<form method="post" action="/oauth/authorize">')
    expect(
      split.authExchanges.map((e) => `${e.method} ${new URL(e.url).pathname} ${e.status}`)
    ).toEqual([
      'GET /.well-known/oauth-authorization-server 200',
      'POST /register 201',
      'GET /oauth/authorize 200',
      'POST /oauth/authorize 302',
      'GET /oauth/callback 302',
      'POST /token 200'
    ])
  })

  it('composes a custom scope-picking consent route with redirectToUpstream and handleUpstream callback', async () => {
    const upstream = await startUpstream()
    const scopes = ['read:user', 'repo']
    const authEnv: AuthWorkerEnv = {
      OAUTH_KV: new MemoryKV(),
      CLIENT_ID: upstream.clientId,
      CLIENT_SECRET: upstream.clientSecret
    }
    const upstreamClient = oauth2({
      authorizationUrl: upstream.authorizationUrl,
      tokenUrl: upstream.tokenUrl,
      clientId: authEnv.CLIENT_ID,
      clientSecret: authEnv.CLIENT_SECRET,
      scopes: ['offline_access']
    })
    const authServer = new OAuthAuthorizationServer<AuthWorkerEnv>({
      issuer: AUTH_ORIGIN,
      resources: [MCP_RESOURCE],
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      scopesSupported: scopes,
      tokenExchangeCallback: (opts) => refreshUpstream(upstreamClient, opts)
    })
    const mcpServer = exampleServer(upstream)
    const resourceAuth = createResourceAuth<Record<string, never>>({
      resource: MCP_RESOURCE,
      authorizationServers: [AUTH_ORIGIN],
      scopes,
      requiredScopes: ['read:user'],
      validateToken: () => (resource, token) => authServer.validateToken(resource, token, authEnv)
    })
    const ctx = { waitUntil() {}, passThroughOnException() {} }

    const deployment = {
      upstream,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url)
        if (url.origin === AUTH_ORIGIN) {
          const oauth = authServer.getOAuthApi(authEnv)
          // Custom consent route: upgrades the user's selected scopes to include `repo`.
          if (url.pathname === '/authorize' && request.method === 'GET') {
            const authRequest = await oauth.parseAuthRequest(request)
            const { handle, headers } = await oauth.beginConsent(authRequest)
            headers.set('content-type', 'text/html; charset=utf-8')
            return new Response(
              `<form method="post" action="/authorize"><input name="handle" value="${handle}"></form>`,
              { status: 200, headers }
            )
          }
          if (url.pathname === '/authorize' && request.method === 'POST') {
            const form = await request.formData()
            const field = form.get('handle')
            const handle = typeof field === 'string' ? field : ''
            const approved = await oauth.approveConsent(request, handle, {
              scope: ['read:user', 'repo']
            })
            return redirectToUpstream(
              oauth,
              approved.request,
              upstreamClient,
              `${AUTH_ORIGIN}/oauth/callback`,
              approved.headers
            )
          }
          // Callback delegates directly to handleUpstream (PKCE, exchange, completeAuthorization).
          const callback = await handleUpstream(request, oauth, upstreamClient, {
            callbackPath: '/oauth/callback',
            resolveGrant: () => ({ userId: 'custom-consent-user' })
          })
          if (callback) {
            return callback
          }
          return authServer.fetch(request, authEnv, ctx)
        }
        const prm = resourceAuth.handle(request)
        if (prm) {
          return prm
        }
        const auth = await resourceAuth.authenticate(request, {})
        if (!auth.ok) {
          return auth.response
        }
        return mcpServer.fetch(request, { context: auth.context })
      }
    }

    const user = new User(deployment, { url: MCP_RESOURCE })
    const { auth } = await user.whoami()
    expect(auth.scopes).toEqual(['read:user', 'repo'])
    expect(auth.userId).toBe('custom-consent-user')
    expect(await user.text('write')).toBe('written')
  })
})

interface AuthWorkerEnv {
  readonly OAUTH_KV: MemoryKV
  readonly CLIENT_ID: string
  readonly CLIENT_SECRET: string
}

interface McpWorkerEnv {
  readonly AUTH_SERVER: AuthorizationServerBinding
}

interface SplitDeployment {
  readonly upstream: Upstream
  readonly authServer: OAuthAuthorizationServer<AuthWorkerEnv>
  readonly authEnv: AuthWorkerEnv
  readonly authExchanges: Array<Exchange>
  readonly mcpExchanges: Array<Exchange>
  fetch(request: Request): Promise<Response>
}

async function deploySplit(
  upstreamBehavior: Partial<UpstreamBehavior> = {},
  paths: { readonly authorizePath?: string; readonly callbackPath?: string } = {}
): Promise<SplitDeployment> {
  const upstream = await startUpstream(upstreamBehavior)
  const scopes = ['read:user', 'repo']
  const authorizePath = paths.authorizePath ?? '/authorize'
  const callbackPath = paths.callbackPath ?? '/callback'

  // --- Worker 1: Auth Server Worker (owns OAUTH_KV & upstream client secrets) ---
  const authEnv: AuthWorkerEnv = {
    OAUTH_KV: new MemoryKV(),
    CLIENT_ID: upstream.clientId,
    CLIENT_SECRET: upstream.clientSecret
  }
  const upstreamClient = (env: AuthWorkerEnv) =>
    oauth2({
      authorizationUrl: upstream.authorizationUrl,
      tokenUrl: upstream.tokenUrl,
      clientId: env.CLIENT_ID,
      clientSecret: env.CLIENT_SECRET,
      scopes: ['offline_access']
    })
  const authServer = new OAuthAuthorizationServer<AuthWorkerEnv>({
    issuer: AUTH_ORIGIN,
    resources: [MCP_RESOURCE],
    authorizeEndpoint: authorizePath,
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: scopes,
    tokenExchangeCallback: (opts) => refreshUpstream(upstreamClient(opts.env), opts)
  })
  const ctx = { waitUntil() {}, passThroughOnException() {} }

  async function authWorkerFetch(request: Request): Promise<Response> {
    const interactive = await handleUpstream(
      request,
      authServer.getOAuthApi(authEnv),
      upstreamClient(authEnv),
      {
        authorizePath,
        callbackPath,
        resolveGrant: () => ({
          userId: 'split-user-1',
          props: { workspace: 'ws-split' }
        })
      }
    )
    if (interactive) {
      return interactive
    }
    return authServer.fetch(request, authEnv, ctx)
  }

  // Simulated Service Binding RPC: structuredClone enforces RPC serialization boundary.
  const serviceBinding: AuthorizationServerBinding = {
    async validateToken(resource, token) {
      const validated = await authServer.validateToken(resource, token, authEnv)
      return validated ? structuredClone(validated) : null
    }
  }

  // --- Worker 2: MCP Resource Worker (NO OAUTH_KV, NO upstream client secrets) ---
  const mcpEnv: McpWorkerEnv = { AUTH_SERVER: serviceBinding }
  const mcpServer = exampleServer(upstream)
  const resourceAuth = createResourceAuth<McpWorkerEnv>({
    resource: MCP_RESOURCE,
    authorizationServers: [AUTH_ORIGIN],
    scopes,
    requiredScopes: ['read:user'],
    validateToken: (env) => (resource, token) => env.AUTH_SERVER.validateToken(resource, token)
  })

  async function mcpWorkerFetch(request: Request): Promise<Response> {
    const metadata = resourceAuth.handle(request)
    if (metadata) {
      return metadata
    }
    if (new URL(request.url).pathname === '/mcp') {
      const auth = await resourceAuth.authenticate(request, mcpEnv)
      if (!auth.ok) {
        return auth.response
      }
      return mcpServer.fetch(request, { context: auth.context })
    }
    return new Response('Not found', { status: 404 })
  }

  const authExchanges: Array<Exchange> = []
  const mcpExchanges: Array<Exchange> = []

  return {
    upstream,
    authServer,
    authEnv,
    authExchanges,
    mcpExchanges,
    async fetch(request) {
      const origin = new URL(request.url).origin
      if (origin === AUTH_ORIGIN) {
        const response = await authWorkerFetch(request)
        authExchanges.push({
          method: request.method,
          url: request.url,
          status: response.status,
          headers: response.headers
        })
        return response
      }
      const response = await mcpWorkerFetch(request)
      mcpExchanges.push({
        method: request.method,
        url: request.url,
        status: response.status,
        headers: response.headers
      })
      return response
    }
  }
}
