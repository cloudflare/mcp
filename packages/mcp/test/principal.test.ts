import { describe, expect, it } from 'vitest'
import {
  createContext,
  createContextKey,
  createServer,
  principalOf,
  tool,
  withPrincipal
} from '../src/index.js'
import { accessToken, authOf, stepUpChallenge, tokenOf, withAuth } from '../src/oauth/index.js'
import { oauthContext } from '../src/oauth/workers.js'
import { connect } from './helpers.js'

describe('core principal primitive', () => {
  it('returns undefined when no principal is attached', () => {
    expect(principalOf(createContext())).toBeUndefined()
  })

  it('attaches a principal to a fresh Context with 1-arg withPrincipal and trims whitespace', () => {
    const context = withPrincipal('  acct:42  ')
    expect(principalOf(context)).toBe('acct:42')
  })

  it('attaches a principal to an existing Context with 2-arg withPrincipal while preserving other keys', () => {
    const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })
    const existing = createContext().set(kTenant, 'acme')
    const returned = withPrincipal(existing, 'key:1')

    expect(returned).toBe(existing)
    expect(returned.get(kTenant)).toBe('acme')
    expect(principalOf(returned)).toBe('key:1')
  })

  it('fails closed to undefined for empty or whitespace-only principals', () => {
    expect(principalOf(withPrincipal(''))).toBeUndefined()
    expect(principalOf(withPrincipal('   \t\n  '))).toBeUndefined()

    // Overwriting an existing principal with blank clears it rather than keeping stale state.
    const existing = withPrincipal('acct:42')
    expect(principalOf(withPrincipal(existing, '   '))).toBeUndefined()
  })

  it('supports non-OAuth apps using withPrincipal and a custom createContextKey without OAuth imports', async () => {
    interface ApiKeyAuth {
      readonly tenant: string
      readonly role: 'reader' | 'admin'
    }
    const kApiKeyAuth = createContextKey<ApiKeyAuth | undefined>(undefined, {
      description: 'api-key-auth'
    })

    const inspect = tool({
      name: 'inspect',
      description: 'Reads core principal and app-defined auth context',
      handle: (_args, context) => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              principal: principalOf(context),
              appAuth: context.get(kApiKeyAuth),
              oauthAuth: authOf(context),
              hasToken: tokenOf(context) !== undefined
            })
          }
        ]
      })
    })
    const server = createServer({ name: 'non-oauth', version: '1.0.0', tools: [inspect] })

    const context = withPrincipal('apikey:prod-1').set(kApiKeyAuth, {
      tenant: 'acme',
      role: 'admin'
    })
    const client = await connect({
      fetch: (request) => server.fetch(request, { context })
    })
    const result = await client.callTool({ name: 'inspect', arguments: {} })
    const text =
      Array.isArray(result.content) && result.content[0]?.type === 'text'
        ? result.content[0].text
        : ''
    expect(JSON.parse(text)).toEqual({
      principal: 'apikey:prod-1',
      appAuth: { tenant: 'acme', role: 'admin' },
      hasToken: false
    })
    expect(() => accessToken(context)).toThrow('no upstream access token')
  })
})

describe('OAuth withAuth and oauthContext principal handling', () => {
  it('supports 1-arg and 2-arg withAuth with optional principal', () => {
    const fresh = withAuth({
      auth: { scopes: ['read:user'], userId: 'u-1' },
      principal: 'org:acme:u-1'
    })
    expect(authOf(fresh)).toEqual({ scopes: ['read:user'], userId: 'u-1' })
    expect(principalOf(fresh)).toBe('org:acme:u-1')
    expect(tokenOf(fresh)).toBeUndefined()
    expect(stepUpChallenge(fresh, ['repo'])).toBeUndefined()

    const tokenOnly = withAuth(createContext(), {
      token: { accessToken: 'tok-1', tokenType: 'Bearer' }
    })
    expect(authOf(tokenOnly)).toBeUndefined()
    expect(principalOf(tokenOnly)).toBeUndefined()
    expect(accessToken(tokenOnly)).toBe('tok-1')
  })

  it('passes through explicit principal in oauthContext without ever deriving it from userId or clientId', () => {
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
    expect(principalOf(withoutPrincipal)).toBeUndefined()
    expect(authOf(withoutPrincipal)).toEqual({
      scopes: ['read:user'],
      clientId: 'client-1',
      userId: 'user-1',
      expiresAt: 1_900_000_000
    })

    const withExplicit = oauthContext(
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
    expect(principalOf(withExplicit)).toBe('account:explicit-1')
    expect(authOf(withExplicit)?.userId).toBe('user-1')
    expect(authOf(withExplicit)?.clientId).toBe('client-1')

    const withBlank = oauthContext(
      {
        auth: {
          token: 't',
          audience: 'https://mcp.example.com/mcp',
          scope: ['read:user'],
          clientId: 'client-1',
          userId: 'user-1'
        }
      },
      { principal: '   ' }
    )
    expect(principalOf(withBlank)).toBeUndefined()
  })
})
