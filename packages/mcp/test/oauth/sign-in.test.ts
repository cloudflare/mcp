import { consentPage } from '../../src/oauth/pages.js'
import { describe, expect, it } from 'vitest'
import {
  CLIENT_REDIRECT,
  ERAS,
  RESOURCE,
  User,
  deploy,
  exampleOptions,
  parseJsonObject,
  s256
} from './harness.js'
import type { Deployment, UpstreamBehavior } from './harness.js'

describe('signing in', () => {
  it.each(ERAS)(
    'lets a %s client discover the server, register, sign the user in upstream and call tools',
    async (era) => {
      const deployment = await deploy(exampleOptions)
      const user = new User(deployment, { era })

      const { token, auth } = await user.whoami()

      const traffic = trafficOf(deployment)
      expect(traffic.slice(0, 8)).toEqual([
        'POST /mcp 401',
        'GET /.well-known/oauth-protected-resource/mcp 200',
        'GET /.well-known/oauth-authorization-server 200',
        'POST /register 201',
        'GET /authorize 200',
        'POST /authorize 302',
        'GET /callback 302',
        'POST /token 200'
      ])
      // Then only authorized MCP requests. A 2025 client also opens a stream,
      // when it gets to it, which a stateless server doesn't serve.
      const rest = traffic.slice(8)
      expect(rest).toContain('POST /mcp 200')
      expect(rest.filter((entry) => !/^(POST \/mcp 20[02]|GET \/mcp 405)$/.test(entry))).toEqual([])
      expect(era === '2026-07-28' ? rest : ['POST /mcp 200', 'POST /mcp 200']).toEqual([
        'POST /mcp 200',
        'POST /mcp 200'
      ])
      expect(deployment.exchanges[0]?.headers.get('www-authenticate')).toContain(
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
      )
      // The call gets the upstream token, never the client's, which was issued for this server alone.
      expect(token).toMatch(/^upstream-access-/)
      expect(token).not.toBe(user.tokens()?.access_token)
      expect(auth).toEqual({
        scopes: ['read:user'],
        clientId: user.clientInformation()?.client_id,
        userId: expect.any(String)
      })
    }
  )

  it('gives tools the upstream token, to call the upstream API with', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    const { token } = parseJsonObject(await user.text('me'))
    expect(deployment.upstream.apiCalls).toEqual([token])
    expect(deployment.upstream.apiCalls).not.toContain(user.tokens()?.access_token)
  })

  it('gives fromOpenApi’s fetch the upstream token too', async () => {
    const deployment = await deploy((upstream) =>
      exampleOptions(upstream, { requiredScopes: ['repo'] })
    )
    const user = new User(deployment)
    expect(await user.text('listRepos')).toBe('[{"name":"mcp"}]')
    expect(deployment.upstream.apiCalls).toHaveLength(1)
  })

  it('asks for the required scopes first, and signs in upstream with PKCE, its callback and the server’s own upstream scopes', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    await user.client()

    const [authorization] = user.authorizationUrls
    expect(authorization?.searchParams.get('scope')).toBe('read:user')
    expect(authorization?.searchParams.get('resource')).toBe(RESOURCE)

    const [upstreamAuthorization] = deployment.upstream.authorizations
    expect(Object.fromEntries(upstreamAuthorization ?? [])).toEqual({
      response_type: 'code',
      client_id: 'upstream-client',
      redirect_uri: 'https://mcp.example.com/callback',
      state: expect.any(String),
      code_challenge: expect.any(String),
      code_challenge_method: 'S256',
      scope: 'read:user offline_access'
    })
    const [exchange] = deployment.upstream.tokenExchanges
    expect(exchange?.authorization).toBe(`Basic ${btoa('upstream-client:upstream-secret')}`)
    expect(Object.fromEntries(exchange?.parameters ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: expect.stringMatching(/^upstream-code-/),
      redirect_uri: 'https://mcp.example.com/callback',
      code_verifier: expect.any(String)
    })
    expect(await s256(exchange?.parameters.get('code_verifier') ?? '')).toBe(
      upstreamAuthorization?.get('code_challenge')
    )
    // A verifier of the server's own, not the client's.
    expect(exchange?.parameters.get('code_verifier')).not.toBe(user.codeVerifier())
  })

  it('publishes its protected resource and authorization server metadata', async () => {
    const deployment = await deploy(exampleOptions)
    const resource = await (
      await deployment.fetch(
        new Request('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
      )
    ).json()
    expect(resource).toMatchObject({
      resource: RESOURCE,
      authorization_servers: ['https://mcp.example.com'],
      scopes_supported: ['read:user']
    })
    const server = await (
      await deployment.fetch(
        new Request('https://mcp.example.com/.well-known/oauth-authorization-server')
      )
    ).json()
    expect(server).toMatchObject({
      issuer: 'https://mcp.example.com',
      authorization_endpoint: 'https://mcp.example.com/authorize',
      token_endpoint: 'https://mcp.example.com/token',
      registration_endpoint: 'https://mcp.example.com/register',
      scopes_supported: ['read:user', 'repo'],
      code_challenge_methods_supported: expect.arrayContaining(['S256'])
    })
  })

  it.each([
    [
      'as it asked when the upstream provider says nothing',
      () => ({ access_token: 'a', token_type: 'bearer' }),
      ['read:user', 'repo']
    ],
    [
      'as it asked when the upstream provider returns an empty scope string (GitHub Apps)',
      () => ({ access_token: 'a', token_type: 'bearer', scope: '' }),
      ['read:user', 'repo']
    ],
    [
      'what the upstream provider granted, separated by commas as GitHub writes them',
      () => ({ access_token: 'a', scope: 'repo,read:user' }),
      ['read:user', 'repo']
    ],
    [
      'no scope it did not ask for, whatever the upstream provider grants',
      () => ({ access_token: 'a', scope: 'read:user repo admin:org' }),
      ['read:user', 'repo']
    ]
  ])('grants the client %s', async (_name, answer: () => object, scopes) => {
    // Clients ask for the scopes the resource metadata lists, the required ones.
    const deployment = await deploy(
      (upstream) => exampleOptions(upstream, { requiredScopes: ['read:user', 'repo'] }),
      {
        token: () => ({ body: answer() })
      }
    )
    const user = new User(deployment)
    await user.client()
    expect(user.tokens()?.scope).toBe(scopes.join(' '))
    expect(JSON.parse(await user.text('whoami')).auth.scopes).toEqual(scopes)
  })

  it('grants only what the upstream provider returned and challenges with 403 when a required scope is missing', async () => {
    const deployment = await deploy(
      (upstream) => exampleOptions(upstream, { requiredScopes: ['read:user', 'repo'] }),
      {
        token: () => ({ body: { access_token: 'a', token_type: 'bearer', scope: 'repo' } })
      }
    )
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow('Unauthorized')
    expect(user.tokens()?.scope).toBe('repo')
    const challenge = deployment.exchanges.find((exchange) => exchange.status === 403)
    expect(challenge?.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    expect(challenge?.headers.get('www-authenticate')).toContain('scope="repo read:user"')
  })

  it('reads a GitHub-style error, answered with 200, as a refusal', async () => {
    const deployment = await deploy(exampleOptions, githubStyleRefusal())
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow(
      /^127\.0\.0\.1:\d+ refused the authorization: bad_verification_code$/
    )
  })

  it('uses resolveGrant for stable userId, custom props, and custom scope reconciliation', async () => {
    const deployment = await deploy(
      (upstream) =>
        exampleOptions(upstream, {
          resolveGrant: ({ token }) => ({
            userId: `user-${typeof token.raw?.account_id === 'string' ? token.raw.account_id : ''}`,
            scopes: ['read:user', 'repo'],
            props: {
              instanceUrl: typeof token.raw?.instance_url === 'string' ? token.raw.instance_url : ''
            }
          })
        }),
      {
        token: () => ({
          body: {
            access_token: 'upstream-access-custom',
            account_id: 'acct-42',
            instance_url: 'https://acme.salesforce.com'
          }
        })
      }
    )
    const user = new User(deployment)
    const result = await user.whoami()
    expect(result.token).toBe('upstream-access-custom')
    expect(result.auth.userId).toBe('user-acct-42')
    expect(result.auth.scopes).toEqual(['read:user', 'repo'])
    expect(result.auth.props).toEqual({ instanceUrl: 'https://acme.salesforce.com' })
  })

  it('rejects sign-in with access_denied when resolveGrant returns null', async () => {
    const deployment = await deploy((upstream) =>
      exampleOptions(upstream, {
        resolveGrant: () => null
      })
    )
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow(/Authorization was denied/)
    expect(user.tokens()).toBeUndefined()
  })

  it('lets the Worker compose custom routes and per-request Context values', async () => {
    const deployment = await deploy(exampleOptions, {}, { tenant: 'acme' })
    const health = await deployment.fetch(new Request('https://mcp.example.com/health'))
    expect(health.status).toBe(200)
    expect(await health.text()).toBe('ok')

    const user = new User(deployment)
    const result = await user.whoami()
    expect(result.tenant).toBe('acme')
  })

  it('supports custom consent rendering and signed-cookie consent remembering', async () => {
    const secret = 'a-long-cookie-signing-secret-at-least-32-chars'
    const deployment = await deploy((upstream) =>
      exampleOptions(upstream, {
        consent: {
          render: (consent, handle) =>
            `<form method="post" action="/authorize"><p>Custom for ${consent.clientName}</p><input type="hidden" name="handle" value="${handle}"><button name="action" value="approve">OK</button></form>`,
          remember: () => ({ secret })
        }
      })
    )
    const user = new User(deployment)
    await user.client()
    expect(user.consentPages).toHaveLength(1)
    expect(user.consentPages[0]).toContain('Custom for Test client')

    // Re-authorizing the same client and scopes on the same browser skips the consent page.
    const nextAuth = user.authorizationUrls[0]
    expect(nextAuth).toBeDefined()
    const callback = await user.browser.authorize(nextAuth!, {
      consent: 'approve',
      redirectUri: user.redirectUrl,
      onConsentPage: (page) => user.consentPages.push(page)
    })
    expect(callback.get('code')).toBeTruthy()
    expect(user.consentPages).toHaveLength(1)
  })
})

describe('the consent page', () => {
  it('names the client, escaping its name, says the name is unverified, and lists the scopes and where the user goes', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment, {
      metadata: { client_name: 'Evil <script>alert(1)</script>' }
    })
    await user.client()
    const [page = ''] = user.consentPages
    const normalized = page.replaceAll(/\s+/g, ' ')
    expect(normalized).toContain(
      'Evil &lt;script&gt;alert(1)&lt;/script&gt; wants to use mcp.example.com'
    )
    expect(normalized).not.toContain('<script>alert')
    expect(normalized).toContain(
      `It will act with your 127.0.0.1:${new URL(deployment.upstream.origin).port} account.`
    )
    expect(normalized).toContain('<li><code>read:user</code></li>')
    expect(normalized).toContain('The client named itself: its name is not verified.')
    expect(normalized).toContain('go back to <strong>client.example.com</strong>')
    expect(normalized).not.toContain('on this computer')
  })

  it('escapes quoted attributes such as the consent form action and handle', () => {
    const html = consentPage(
      {
        clientId: 'c1',
        clientName: 'App',
        redirectUri: 'https://app.example.com/cb',
        redirectHost: 'app.example.com',
        redirectIsLoopback: false,
        scope: ['read:user']
      },
      'h" onclick="alert(1)',
      {
        serverHost: 'mcp.example.com',
        upstreamHost: 'idp.example.com',
        authorizePath: '/authorize" onsubmit="alert(1)'
      }
    )
    expect(html).toContain('action="/authorize&quot; onsubmit=&quot;alert(1)"')
    expect(html).toContain('value="h&quot; onclick=&quot;alert(1)"')
  })

  it('warns when the client receives the authorization on this computer', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment, {
      metadata: { redirect_uris: ['http://127.0.0.1:3000/callback'] }
    })
    await user.client()
    expect((user.consentPages[0] ?? '').replaceAll(/\s+/g, ' ')).toContain(
      'That address is on this computer, so any program running on it could receive the authorization.'
    )
  })

  it('says when the client asks for no scopes', async () => {
    const deployment = await deploy((upstream) => exampleOptions(upstream, { requiredScopes: [] }))
    const user = new User(deployment)
    await user.client()
    expect(user.consentPages[0]).toContain(
      'It asks for no permissions beyond what your account allows anyone.'
    )
  })

  it('denied, sends the client access_denied, and never reaches the upstream provider', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment, { consent: 'deny' })
    await expect(user.client()).rejects.toThrow(/access_denied/)
    expect(deployment.upstream.authorizations).toEqual([])
    expect(user.tokens()).toBeUndefined()
  })
})

describe('a sign-in that fails upstream', () => {
  it('sends the client access_denied, naming the provider, when the user refuses at the upstream provider', async () => {
    const deployment = await deploy(exampleOptions, { approve: false })
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow(/^127\.0\.0\.1:\d+ did not authorize the request$/)
    expect(deployment.upstream.tokenRequests).toEqual([])
  })

  it('sends the client server_error, with the provider’s error, when the upstream provider refuses the code', async () => {
    const deployment = await deploy(exampleOptions, {
      token: () => ({ status: 400, body: { error: 'invalid_grant' } })
    })
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow(
      /^127\.0\.0\.1:\d+ refused the authorization: invalid_grant$/
    )
    expect(user.tokens()).toBeUndefined()
  })

  it('sends the client server_error when the upstream provider answers without JSON', async () => {
    const deployment = await deploy(exampleOptions, {
      token: () => ({ status: 502, body: '<h1>Bad gateway</h1>' })
    })
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow(
      /^127\.0\.0\.1:\d+ refused the authorization: HTTP 502 without a JSON body$/
    )
  })

  it('sends the client back to its redirect URI with the state it sent', async () => {
    const deployment = await deploy(exampleOptions, { approve: false })
    const user = new User(deployment)
    await expect(user.client()).rejects.toThrow(/did not authorize/)
    const callback = deployment.exchanges.find(
      (exchange) => new URL(exchange.url).pathname === '/callback'
    )
    const location = new URL(callback?.headers.get('location') ?? '')
    expect(location.origin + location.pathname).toBe(CLIENT_REDIRECT)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe(
      user.authorizationUrls[0]?.searchParams.get('state')
    )
  })
})

/** The requests a deployment served, as `METHOD /path status`. */
function trafficOf(deployment: Deployment): Array<string> {
  return deployment.exchanges.map(
    ({ method, url, status }) => `${method} ${new URL(url).pathname} ${status}`
  )
}

/** A token endpoint that refuses as GitHub does: 200, with an `error` field. */
function githubStyleRefusal(): Partial<UpstreamBehavior> {
  return {
    token: () => ({
      body: {
        error: 'bad_verification_code',
        error_description: 'The code passed is incorrect or expired.'
      }
    })
  }
}
