import { describe, expect, it } from 'vitest'
import { authOf as authOfFromSubpath, withAuth as withAuthFromSubpath } from '../src/auth.js'
import type { AuthContext } from '../src/auth.js'
import {
  authOf,
  createContext,
  createContextKey,
  createServer,
  tool,
  withAuth
} from '../src/index.js'
import {
  accessToken,
  authOf as authOfFromOAuth,
  stepUp,
  stepUpChallenge,
  tokenOf,
  withAuth as withAuthFromOAuth,
  withOAuth
} from '../src/oauth/index.js'
import { oauthContext } from '../src/oauth/workers.js'
import { connect } from './helpers.js'

describe('core auth primitives', () => {
  it('returns undefined from authOf when no auth is attached', () => {
    expect(authOf(createContext())).toBeUndefined()
  })

  it('attaches AuthContext to a fresh Context with 1-arg withAuth', () => {
    const auth: AuthContext<{ readonly tier: string }> = {
      principal: 'acct:42',
      scopes: ['read'],
      clientId: 'cli-1',
      userId: 'usr-1',
      expiresAt: 1_900_000_000,
      props: { tier: 'pro' }
    }
    const context = withAuth(auth)
    expect(authOf<{ readonly tier: string }>(context)).toEqual(auth)
    // All entry points share the exact same underlying context key.
    expect(authOfFromSubpath(context)).toEqual(auth)
    expect(authOfFromOAuth(context)).toEqual(auth)
  })

  it('attaches AuthContext to an existing Context with 2-arg withAuth while preserving other keys', () => {
    const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })
    const existing = createContext().set(kTenant, 'acme')
    const returned = withAuth(existing, { principal: 'key:1' })

    expect(returned).toBe(existing)
    expect(returned.get(kTenant)).toBe('acme')
    expect(authOf(returned)).toEqual({ principal: 'key:1' })

    // Re-exports from ./auth and ./oauth support both overloads too.
    expect(authOf(withAuthFromSubpath({ principal: 'subpath' }))).toEqual({
      principal: 'subpath'
    })
    expect(authOf(withAuthFromOAuth({ principal: 'oauth-reexport' }))).toEqual({
      principal: 'oauth-reexport'
    })
  })

  it('distinguishes undefined scopes (no scope model) from empty scopes ([])', () => {
    const apiKeyCtx = withAuth({ principal: 'api-key:abc' })
    expect(authOf(apiKeyCtx)?.scopes).toBeUndefined()

    const zeroScopeCtx = withAuth({ principal: 'oauth:xyz', scopes: [] })
    expect(authOf(zeroScopeCtx)?.scopes).toEqual([])
  })

  it('supports non-OAuth callers (API key and external JWT) via server.fetch without OAuth credentials', async () => {
    const inspect = tool({
      name: 'inspect',
      description: 'Returns caller identity and OAuth credential presence',
      handle: (_args, context) => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              auth: authOf(context),
              hasToken: tokenOf(context) !== undefined,
              hasChallenge: stepUpChallenge(context, ['write']) !== undefined
            })
          }
        ]
      })
    })
    const server = createServer({ name: 'non-oauth', version: '1.0.0', tools: [inspect] })

    // API key caller: principal + props, no scopes, no OAuth token or step-up challenge.
    const apiKeyContext = withAuth({
      principal: 'apikey:prod-1',
      props: { tenant: 'acme' }
    })
    const apiKeyClient = await connect({
      fetch: (request) => server.fetch(request, { context: apiKeyContext })
    })
    const apiKeyResult = await apiKeyClient.callTool({ name: 'inspect', arguments: {} })
    const apiKeyText =
      Array.isArray(apiKeyResult.content) && apiKeyResult.content[0]?.type === 'text'
        ? apiKeyResult.content[0].text
        : ''
    expect(JSON.parse(apiKeyText)).toEqual({
      auth: { principal: 'apikey:prod-1', props: { tenant: 'acme' } },
      hasToken: false,
      hasChallenge: false
    })

    // External JWT caller: principal + scopes + expiresAt, still decoupled from OAuth tokens.
    const jwtContext = withAuth({
      principal: 'jwt:sub-99',
      scopes: ['invoices:read'],
      expiresAt: 2_000_000_000
    })
    const jwtClient = await connect({
      fetch: (request) => server.fetch(request, { context: jwtContext })
    })
    const jwtResult = await jwtClient.callTool({ name: 'inspect', arguments: {} })
    const jwtText =
      Array.isArray(jwtResult.content) && jwtResult.content[0]?.type === 'text'
        ? jwtResult.content[0].text
        : ''
    expect(JSON.parse(jwtText)).toEqual({
      auth: { principal: 'jwt:sub-99', scopes: ['invoices:read'], expiresAt: 2_000_000_000 },
      hasToken: false,
      hasChallenge: false
    })

    expect(() => accessToken(apiKeyContext)).toThrow('no upstream access token')
    expect(() => stepUp(apiKeyContext, ['write'])).toThrow('This call needs the scopes write')
  })

  it('decouples identity from OAuth credentials with withOAuth', () => {
    // Identity only via withOAuth: authOf is truthy, tokenOf and stepUpChallenge are undefined.
    const identityOnly = withOAuth({ auth: { principal: 'user:1' } })
    expect(authOf(identityOnly)).toEqual({ principal: 'user:1' })
    expect(tokenOf(identityOnly)).toBeUndefined()
    expect(stepUpChallenge(identityOnly, ['repo'])).toBeUndefined()

    // Token only via withOAuth: tokenOf/accessToken work while authOf is undefined.
    const tokenOnly = withOAuth(createContext(), {
      token: { accessToken: 'tok-123', tokenType: 'Bearer' }
    })
    expect(authOf(tokenOnly)).toBeUndefined()
    expect(tokenOf(tokenOnly)).toEqual({ accessToken: 'tok-123', tokenType: 'Bearer' })
    expect(accessToken(tokenOnly)).toBe('tok-123')

    // Custom onStepUp works even when auth.scopes is undefined.
    const withCustomStepUp = withOAuth({
      auth: { principal: 'user:2' },
      onStepUp: (needed) =>
        new Response(null, {
          status: 403,
          headers: {
            'www-authenticate': `Bearer error="insufficient_scope", scope="${needed.join(' ')}"`
          }
        })
    })
    const challenge = stepUpChallenge(withCustomStepUp, ['repo'])
    expect(challenge?.response.status).toBe(403)
    expect(challenge?.header).toContain('scope="repo"')
  })
})

describe('oauthContext principal and expiresAt', () => {
  it('passes through explicit principal without ever deriving it from userId or clientId', () => {
    const withoutPrincipal = oauthContext({
      auth: {
        token: 't',
        audience: 'https://mcp.example.com/mcp',
        scope: ['read:user'],
        clientId: 'client-1',
        userId: 'user-1',
        expiresAt: 1_900_000_000
      }
    })
    expect(authOf(withoutPrincipal)).toEqual({
      scopes: ['read:user'],
      clientId: 'client-1',
      userId: 'user-1',
      expiresAt: 1_900_000_000
    })
    expect(authOf(withoutPrincipal)?.principal).toBeUndefined()

    const withPrincipal = oauthContext(
      {
        auth: {
          token: 't',
          audience: 'https://mcp.example.com/mcp',
          scope: ['read:user'],
          clientId: 'client-1',
          userId: 'user-1'
        }
      },
      { principal: 'account:explicit-1' }
    )
    expect(authOf(withPrincipal)?.principal).toBe('account:explicit-1')
    expect(authOf(withPrincipal)?.userId).toBe('user-1')
    expect(authOf(withPrincipal)?.clientId).toBe('client-1')
  })
})
