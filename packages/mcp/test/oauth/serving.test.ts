import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider'
import { describe, expect, it } from 'vitest'
import { createOAuth, refreshUpstream } from '../../src/oauth/workers.js'
import type { OAuthOptions } from '../../src/oauth/workers.js'
import { RESOURCE, User, deploy, exampleOptions } from './harness.js'
import type { TestEnv, Upstream } from './harness.js'

describe('the MCP endpoint', () => {
  it('answers a request without a token with a challenge naming its resource metadata', async () => {
    const deployment = await deploy(exampleOptions)
    const response = await deployment.fetch(mcpRequest(RESOURCE))
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )
  })

  it.each([
    ['one it never issued', 'not-a-token'],
    ['the upstream provider’s', 'upstream-access-1'],
    ['one shaped like its own', 'user:grant:secret']
  ])('refuses a token that is %s', async (_name, token) => {
    const deployment = await deploy(exampleOptions)
    const response = await deployment.fetch(mcpRequest(RESOURCE, token))
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })

  it('refuses the client’s token once its grant is revoked', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    const { userId = '' } = (await user.whoami()).auth
    const token = user.tokens()?.access_token ?? ''
    expect((await deployment.fetch(mcpRequest(RESOURCE, token))).status).toBe(200)

    const oauth = deployment.oauth.authorizationServer?.getOAuthApi(deployment.env)
    expect(oauth).toBeDefined()
    if (!oauth) {
      return
    }
    const { items } = await oauth.listUserGrants(userId)
    expect(items).toHaveLength(1)
    await oauth.revokeGrant(items[0]?.id ?? '', userId)
    expect((await deployment.fetch(mcpRequest(RESOURCE, token))).status).toBe(401)
  })

  it('serves a resource at its own path, with its metadata at the matching well-known path', async () => {
    const resource = 'https://mcp.example.com/v1/github/mcp'
    const deployment = await deploy((upstream) => exampleOptions(upstream, { resource }))
    const user = new User(deployment, { url: resource })
    expect(JSON.parse(await user.text('whoami')).auth.scopes).toEqual(['read:user'])
    expect(deployment.exchanges[1]?.url).toBe(
      'https://mcp.example.com/.well-known/oauth-protected-resource/v1/github/mcp'
    )
    expect(user.authorizationUrls[0]?.searchParams.get('resource')).toBe(resource)
  })
})

describe('without a resource', () => {
  it('serves /mcp on the origin each request arrives at, as a resource of its own', async () => {
    const deployment = await deploy(withoutResource)
    for (const origin of ['https://one.example.com', 'http://localhost:8787']) {
      const metadata = await deployment.fetch(
        new Request(`${origin}/.well-known/oauth-protected-resource/mcp`)
      )
      expect(await metadata.json()).toMatchObject({
        resource: `${origin}/mcp`,
        authorization_servers: [origin]
      })
    }
  })

  it('signs a client in at the origin it connects to, whose tokens no other origin accepts', async () => {
    const deployment = await deploy(withoutResource)
    const user = new User(deployment, { url: 'http://localhost:8787/mcp' })
    expect(JSON.parse(await user.text('whoami')).auth.scopes).toEqual(['read:user'])
    expect(user.authorizationUrls[0]?.origin).toBe('http://localhost:8787')
    expect(deployment.upstream.authorizations[0]?.get('redirect_uri')).toBe(
      'http://localhost:8787/callback'
    )

    const token = user.tokens()?.access_token ?? ''
    expect((await deployment.fetch(mcpRequest('http://localhost:8787/mcp', token))).status).toBe(
      200
    )
    expect((await deployment.fetch(mcpRequest('https://one.example.com/mcp', token))).status).toBe(
      401
    )
  })
})

describe('authorization requests it can’t answer at a redirect URI', () => {
  it('shows an error page for a client it doesn’t know', async () => {
    const deployment = await deploy(exampleOptions)
    const response = await deployment.fetch(
      new Request(
        `https://mcp.example.com/authorize?response_type=code&client_id=unknown&redirect_uri=${encodeURIComponent('https://evil.example.com/cb')}` +
          '&code_challenge=x&code_challenge_method=S256'
      )
    )
    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const page = await response.text()
    expect(page).toContain('<h1>Authorization failed</h1>')
    expect(response.headers.get('location')).toBeNull()
  })

  it('shows an error page for a redirect URI the client didn’t register', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    await user.client()
    const clientId = user.clientInformation()?.client_id ?? ''
    const response = await deployment.fetch(
      new Request(
        `https://mcp.example.com/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('https://evil.example.com/cb')}` +
          '&code_challenge=x&code_challenge_method=S256'
      )
    )
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Authorization failed')
  })

  it('refuses a callback that wasn’t started in the same browser', async () => {
    const deployment = await deploy(exampleOptions)
    const response = await deployment.fetch(
      new Request('https://mcp.example.com/callback?code=c&state=forged')
    )
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Authorization failed')
    expect(deployment.upstream.tokenRequests).toEqual([])
  })

  it('refuses a callback replayed in another browser', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    await user.client()
    const callback = deployment.exchanges.find(
      (exchange) => new URL(exchange.url).pathname === '/callback'
    )
    const replayed = await deployment.fetch(new Request(callback?.url ?? ''))
    expect(replayed.status).toBe(400)
    expect(deployment.upstream.tokenRequests).toHaveLength(1)
  })

  it('answers 404 for paths it doesn’t serve', async () => {
    const deployment = await deploy(exampleOptions)
    expect((await deployment.fetch(new Request('https://mcp.example.com/'))).status).toBe(404)
    expect(
      (await deployment.fetch(new Request('https://mcp.example.com/callback', { method: 'POST' })))
        .status
    ).toBe(404)
  })
})

describe('options', () => {
  it('must list every required scope among the scopes', () => {
    expect(() =>
      createOAuth<TestEnv>({
        resource: RESOURCE,
        upstream: {
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'c',
          clientSecret: 's'
        },
        scopes: ['read:user', 'repo'],
        requiredScopes: ['read:user', 'admin']
      })
    ).toThrow('The required scope admin is not in scopes')
  })

  it('exposes the underlying OAuthAuthorizationServer when resource is set', async () => {
    const deployment = await deploy(exampleOptions)
    expect(deployment.oauth.authorizationServer).toBeDefined()
    const dynamic = await deploy(withoutResource)
    expect(dynamic.oauth.authorizationServer).toBeUndefined()
  })

  it('supports resourceName and custom endpoints in createOAuth without reflecting Origin headers', async () => {
    const deployment = await deploy((upstream) =>
      exampleOptions(upstream, {
        resourceName: 'Example MCP Server',
        endpoints: {
          authorize: '/oauth/authorize',
          callback: '/oauth/callback',
          token: '/oauth/token',
          register: '/oauth/register'
        }
      })
    )
    const prm = await deployment.fetch(
      new Request('https://mcp.example.com/.well-known/oauth-protected-resource/mcp', {
        headers: { origin: 'https://evil.example.com' }
      })
    )
    expect(prm.status).toBe(200)
    expect(prm.headers.get('access-control-allow-origin')).toBeNull()
    expect(await prm.json()).toMatchObject({ resource_name: 'Example MCP Server' })

    const unauth = await deployment.fetch(
      new Request(RESOURCE, {
        method: 'POST',
        headers: { origin: 'https://evil.example.com' }
      })
    )
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('access-control-allow-origin')).toBeNull()

    const user = new User(deployment)
    expect((await user.whoami()).auth.scopes).toEqual(['read:user'])
    expect(deployment.exchanges.map((exchange) => new URL(exchange.url).pathname)).toEqual(
      expect.arrayContaining([
        '/oauth/register',
        '/oauth/authorize',
        '/oauth/callback',
        '/oauth/token'
      ])
    )
  })

  it('advertises a custom authorizationServer’s path-based issuer in protected-resource metadata', async () => {
    const tenantIssuer = 'https://mcp.example.com/tenant'
    const deployment = await deploy((upstream) => {
      const base = exampleOptions(upstream)
      const authServer = new OAuthAuthorizationServer<TestEnv>({
        issuer: tenantIssuer,
        resources: [RESOURCE],
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/token',
        clientRegistrationEndpoint: '/register',
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: [...base.scopes],
        tokenExchangeCallback: (exchangeOptions) =>
          refreshUpstream(
            typeof base.upstream === 'function'
              ? base.upstream(exchangeOptions.env)
              : base.upstream,
            exchangeOptions
          )
      })
      return {
        ...base,
        issuer: tenantIssuer,
        authorizationServer: authServer
      }
    })

    const prm = await deployment.fetch(
      new Request('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
    )
    expect(prm.status).toBe(200)
    expect(await prm.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [tenantIssuer]
    })

    const asMeta = await deployment.fetch(
      new Request('https://mcp.example.com/.well-known/oauth-authorization-server/tenant')
    )
    expect(asMeta.status).toBe(200)
    expect(await asMeta.json()).toMatchObject({ issuer: tenantIssuer })

    const user = new User(deployment)
    expect((await user.whoami()).auth.scopes).toEqual(['read:user'])
  })
})

/** A `tools/list` request, as a 2025-06-18 client sends it, with `token` if given. */
function mcpRequest(url: string, token?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...(token !== undefined && { authorization: `Bearer ${token}` })
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  })
}

/** The example options, without a resource. */
function withoutResource(upstream: Upstream): OAuthOptions<TestEnv> {
  const { resource: _resource, ...options } = exampleOptions(upstream)
  return options
}
