import { describe, expect, it } from 'vitest'
import { createContext } from '../../src/index.js'
import { WWW_AUTHENTICATE_META_KEY, stepUpChallenge, withOAuth } from '../../src/oauth/index.js'
import { oauthContext } from '../../src/oauth/workers.js'
import { connect } from '../helpers.js'
import {
  ERAS,
  User,
  deploy,
  exampleOptions,
  exampleServer,
  isJsonObject,
  parseJsonObject,
  parseWhoami
} from './harness.js'
import type { Deployment } from './harness.js'

describe('stepping up', () => {
  it.each(ERAS)(
    'makes a %s client authorize again with every scope the call needs, then retries it',
    async (era) => {
      const deployment = await deploy(exampleOptions)
      const user = new User(deployment, { era })
      await user.client()

      expect(await user.text('write')).toBe('written')

      const challenge = deployment.exchanges.find((exchange) => exchange.status === 403)
      expect(challenge?.headers.get('www-authenticate')).toBe(
        'Bearer realm="OAuth", error="insufficient_scope", scope="read:user repo", ' +
          'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error_description="Writing needs repo"'
      )
      // The client asks for the scopes it has and the missing one, and the user approves them all.
      expect(user.authorizationUrls.map((url) => url.searchParams.get('scope'))).toEqual([
        'read:user',
        'read:user repo'
      ])
      expect(user.consentPages).toHaveLength(2)
      expect(user.consentPages[1]).toContain('<li><code>repo</code></li>')
      expect(
        deployment.upstream.authorizations.map((authorization) => authorization.get('scope'))
      ).toEqual(['read:user offline_access', 'read:user repo offline_access'])
      expect(JSON.parse(await user.text('whoami')).auth.scopes).toEqual(['read:user', 'repo'])
    }
  )

  it('works from fromOpenApi’s fetch, when the upstream API refuses the call', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    expect(await user.text('listRepos')).toBe('[{"name":"mcp"}]')
    // Refused once with the first token, then answered with the second.
    expect(deployment.upstream.apiCalls).toHaveLength(2)
    expect(new Set(deployment.upstream.apiCalls).size).toBe(2)
    expect(challengeOf(deployment)).toContain('error_description="Listing repositories needs repo"')
  })

  it('answers with an error result, not a challenge, when the token already has the scopes', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    expect(await user.call('profile')).toEqual({
      content: [
        {
          type: 'text',
          text: "The profile needs read:user: this call needs the scopes read:user, which the access token already has, so authorizing again won't help"
        }
      ],
      isError: true
    })
    expect(user.consentPages).toHaveLength(1)
  })

  it('answers with an error result, not a challenge, for a scope the server doesn’t grant', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    expect(await user.call('admin')).toEqual({
      content: [
        { type: 'text', text: 'Administering needs admin: this call needs the scopes admin' }
      ],
      isError: true
    })
    expect(challengeOf(deployment)).toBeUndefined()
  })

  it('challenges again while the upstream provider won’t grant the scope, leaving the client to give up', async () => {
    const deployment = await deploy(exampleOptions, {
      token: () => ({ body: { access_token: `narrow-${crypto.randomUUID()}`, scope: 'read:user' } })
    })
    const user = new User(deployment)
    await user.client()
    // The harness's client retries a call once after signing in again, then gives up.
    await expect(user.call('write')).rejects.toThrow('Unauthorized')
    const challenges = deployment.exchanges.filter((exchange) => exchange.status === 403)
    expect(
      challenges.map(
        (exchange) => /scope="([^"]+)"/.exec(exchange.headers.get('www-authenticate') ?? '')?.[1]
      )
    ).toEqual(['read:user repo', 'read:user repo'])
    expect(user.tokens()?.scope).toBe('read:user')
  })

  it('keeps the grant the user has when they deny the step-up', async () => {
    const deployment = await deploy(exampleOptions)
    const user = new User(deployment)
    await user.client()
    user.denyNext()
    await expect(user.call('write')).rejects.toThrow('access_denied')
    expect(JSON.parse(await user.text('whoami')).auth.scopes).toEqual(['read:user'])
  })

  it('ends a call with an error result naming the scopes when the server isn’t behind OAuth', async () => {
    const deployment = await deploy(exampleOptions)
    const client = await connect(exampleServer(deployment.upstream))
    expect(await client.callTool({ name: 'write', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'Writing needs repo: this call needs the scopes repo' }],
      isError: true
    })
    expect(await client.callTool({ name: 'whoami', arguments: {} })).toMatchObject({
      content: [
        {
          type: 'text',
          text: 'This call has no upstream access token: authenticate the request with createOAuth or createResourceAuth'
        }
      ],
      isError: true
    })
  })

  it('allows unit-testing OAuth tools directly with withOAuth and server.fetch', async () => {
    const deployment = await deploy(exampleOptions)
    const server = exampleServer(deployment.upstream)
    const context = withOAuth(createContext(), {
      auth: { scopes: ['read:user', 'repo'], userId: 'u-1', props: { org: 'acme' } },
      token: { accessToken: 'unit-test-token', tokenType: 'Bearer' }
    })
    const response = await server.fetch(
      new Request('https://mcp.example.com/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'whoami', arguments: {} }
        })
      }),
      { context }
    )
    const payload = parseJsonObject(await response.text())
    const content = isJsonObject(payload.result) ? payload.result.content : undefined
    const first = Array.isArray(content) ? content[0] : undefined
    const text = isJsonObject(first) && typeof first.text === 'string' ? first.text : ''
    expect(parseWhoami(text)).toEqual({
      token: 'unit-test-token',
      auth: { scopes: ['read:user', 'repo'], userId: 'u-1', props: { org: 'acme' } }
    })
  })

  it.each(['codex-mcp-client/0.166.0', 'codex/1.2.0', 'openai-mcp/1.0.0'])(
    'returns a tool-result _meta challenge for %s User-Agent, including from fromOpenApi',
    async (userAgent) => {
      const deployment = await deploy(exampleOptions)
      const user = new User(deployment)
      await user.client()
      const token = user.tokens()?.access_token ?? ''

      for (const [toolName, expectedDescription] of [
        ['write', 'Writing needs repo'],
        ['listRepos', 'Listing repositories needs repo']
      ] as const) {
        const response = await deployment.fetch(
          toolCallRequest(toolName, { authorization: `Bearer ${token}`, 'user-agent': userAgent })
        )
        expect(response.status).toBe(200)
        const payload = parseJsonObject(await response.text())
        const result = isJsonObject(payload.result) ? payload.result : undefined
        expect(result?.isError).toBe(true)
        const meta = isJsonObject(result?._meta) ? result._meta : undefined
        const challenges = meta?.[WWW_AUTHENTICATE_META_KEY]
        expect(challenges).toEqual([
          `Bearer realm="OAuth", error="insufficient_scope", scope="read:user repo", ` +
            `resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error_description="${expectedDescription}"`
        ])
      }
    }
  )

  it.each([
    'https://chatgpt.com/oauth/codex/client.json',
    'https://chatgpt.com/oauth/client.json',
    'https://chatgpt.com/oauth/1a2b3c4d/client.json'
  ])('returns a tool-result _meta challenge for CIMD client %s', async (clientId) => {
    const deployment = await deploy(exampleOptions)
    const server = exampleServer(deployment.upstream)
    const request = toolCallRequest('write')
    const context = oauthContext(
      {
        auth: {
          token: 't',
          audience: 'https://mcp.example.com/mcp',
          scope: ['read:user'],
          clientId
        }
      },
      { scopes: ['read:user', 'repo'], requiredScopes: ['read:user'], request }
    )
    const response = await server.fetch(request, { context })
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

  it.each([
    { clientId: 'https://claude.ai/oauth/claude-code-client-metadata', ua: 'claude-code/2.1.0' },
    { clientId: 'https://chatgpt.com/oauth/1a2b3c4d/client.json?redirect=x', ua: 'custom/1.0' },
    { clientId: 'https://chatgpt.com/oauth/1a2b3c4d/extra/client.json', ua: 'custom/1.0' },
    { clientId: 'https://chatgpt.com.evil.example/oauth/1a2b3c4d/client.json', ua: 'custom/1.0' },
    { clientId: 'http://chatgpt.com/oauth/1a2b3c4d/client.json', ua: 'custom/1.0' }
  ])('keeps HTTP 403 step-up for non-tool client $clientId', async ({ clientId, ua }) => {
    const deployment = await deploy(exampleOptions)
    const server = exampleServer(deployment.upstream)
    const request = toolCallRequest('write', { 'user-agent': ua })
    const context = oauthContext(
      {
        auth: {
          token: 't',
          audience: 'https://mcp.example.com/mcp',
          scope: ['read:user'],
          clientId
        }
      },
      { scopes: ['read:user', 'repo'], requiredScopes: ['read:user'], request }
    )
    const response = await server.fetch(request, { context })
    expect(response.status).toBe(403)
    expect(response.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
  })

  it('strips offline_access, preserves requiredScopes, and leaves CORS to the caller on HTTP 403 step-up', async () => {
    const deployment = await deploy(exampleOptions)
    const server = exampleServer(deployment.upstream)
    const request = toolCallRequest('write', { origin: 'https://inspector.example.com' })
    const context = oauthContext(
      {
        auth: {
          token: 't',
          audience: 'https://mcp.example.com/mcp',
          scope: ['offline_access'],
          clientId: 'dcr-client'
        }
      },
      {
        scopes: ['read:user', 'repo'],
        requiredScopes: ['read:user', 'offline_access'],
        request
      }
    )
    const response = await server.fetch(request, { context })
    expect(response.status).toBe(403)
    expect(response.headers.get('www-authenticate')).toContain('scope="read:user repo"')
    expect(response.headers.get('www-authenticate')).not.toContain('offline_access')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('builds a reusable challenge via stepUpChallenge without throwing', () => {
    const context = oauthContext(
      {
        auth: {
          token: 't',
          audience: 'https://mcp.example.com/mcp',
          scope: ['read:user'],
          clientId: 'dcr-client'
        }
      },
      { scopes: ['read:user', 'repo'], requiredScopes: ['read:user'] }
    )
    const built = stepUpChallenge(context, ['repo'], 'Writing needs repo')
    expect(built).toBeDefined()
    expect(built?.response.status).toBe(403)
    expect(built?.header).toContain('error="insufficient_scope", scope="read:user repo"')
    expect(built?.toToolError('Custom refusal detail').result).toEqual({
      content: [{ type: 'text', text: 'Custom refusal detail' }],
      isError: true,
      _meta: { [WWW_AUTHENTICATE_META_KEY]: [built?.header] }
    })

    // Returns undefined when scopes are already held, unsupported, or token has no clientId.
    expect(stepUpChallenge(context, ['read:user'])).toBeUndefined()
    expect(stepUpChallenge(context, ['admin'])).toBeUndefined()
    expect(stepUpChallenge(createContext(), ['repo'])).toBeUndefined()
    const direct = oauthContext(
      { auth: { token: 'cfat_1', audience: 'https://mcp.example.com/mcp', scope: [] } },
      { scopes: ['read:user', 'repo'] }
    )
    expect(stepUpChallenge(direct, ['repo'])).toBeUndefined()
  })

  it('does not emit step-up challenges for direct tokens without a clientId', async () => {
    const deployment = await deploy(exampleOptions)
    const server = exampleServer(deployment.upstream)
    const request = toolCallRequest('write', { 'user-agent': 'codex-mcp-client/0.166.0' })
    const context = oauthContext(
      {
        auth: {
          token: 'cfat_static',
          audience: 'https://mcp.example.com/mcp',
          scope: []
        }
      },
      { scopes: ['read:user', 'repo'], requiredScopes: ['read:user'], request }
    )
    const response = await server.fetch(request, { context })
    expect(response.status).toBe(200)
    const payload = parseJsonObject(await response.text())
    const result = isJsonObject(payload.result) ? payload.result : undefined
    expect(result).toEqual({
      content: [{ type: 'text', text: 'Writing needs repo: this call needs the scopes repo' }],
      isError: true
    })
  })
})

/** Builds a JSON-RPC `tools/call` HTTP request to the example MCP resource. */
function toolCallRequest(name: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request('https://mcp.example.com/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...extraHeaders
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} }
    })
  })
}

/** The `WWW-Authenticate` header of the first `403` the deployment answered. */
function challengeOf(deployment: Deployment): string | undefined {
  return (
    deployment.exchanges
      .find((exchange) => exchange.status === 403)
      ?.headers.get('www-authenticate') ?? undefined
  )
}
