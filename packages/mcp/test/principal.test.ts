import { describe, expect, it, vi } from 'vitest'
import {
  ToolError,
  createContext,
  createContextKey,
  createServer,
  principalOf,
  tool,
  withPrincipal
} from '../src/index.js'
import {
  accessToken,
  authOf,
  stepUp,
  stepUpChallenge,
  tokenOf,
  tokenProps,
  withAuth
} from '../src/oauth/index.js'
import { packGrantProps, setChallengeBuilder } from '../src/oauth/context.js'
import { createResourceAuth, oauthContext } from '../src/oauth/workers.js'
import { connect } from './helpers.js'

describe('core principal primitive', () => {
  it('returns undefined when no principal is attached', () => {
    expect(principalOf(createContext())).toBeUndefined()
  })

  it('preserves non-blank principals verbatim', () => {
    const context = withPrincipal('  acct:42  ')
    expect(principalOf(context)).toBe('  acct:42  ')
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
    // @ts-expect-error JavaScript callers may supply a non-string.
    expect(principalOf(withPrincipal(42))).toBeUndefined()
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

  it('preserves an app principal when adding OAuth scopes for the first time', () => {
    const context = withPrincipal('account:42')
    withAuth(context, { auth: { scopes: [] } })
    expect(principalOf(context)).toBe('account:42')
    expect(authOf(context)?.scopes).toEqual([])
  })

  const direct = { token: 'b', audience: 'https://mcp.example.com/mcp', scope: ['read'] }
  const auth = {
    ...direct,
    token: 'a',
    clientId: 'client',
    userId: 'user',
    expiresAt: 1_900_000_000
  }
  const token = { accessToken: 'upstream', tokenType: 'Bearer' }
  const props = packGrantProps(token, undefined, false, ' acct:42 ')

  it('keeps app state on first authentication but replaces all prior grant state on reuse', () => {
    const tenant = createContextKey('')
    const context = withPrincipal('app').set(tenant, 'acme')
    expect(oauthContext({ auth: direct }, { context })).toBe(context)
    expect(principalOf(context)).toBe('app')
    oauthContext({ auth, props }, { context })
    expect(principalOf(context)).toBe(' acct:42 ')
    expect(accessToken(context)).toBe('upstream')
    expect(stepUpChallenge(context, ['write'])?.response.status).toBe(403)

    oauthContext({ auth: direct }, { context })
    expect(context.get(tenant)).toBe('acme')
    expect(authOf(context)).toEqual({ scopes: ['read'] })
    expect(principalOf(context)).toBeUndefined()
    expect(tokenOf(context)).toBeUndefined()
    expect(() => accessToken(context)).toThrow('no upstream access token')
    expect(stepUpChallenge(context, ['write'])).toBeUndefined()
    expect(() => stepUp(context, ['write'])).toThrow('This call needs the scopes write')
  })

  it('replaces auth and custom callbacks even when only a token is supplied next', () => {
    const onStepUp = vi.fn<() => undefined>()
    const context = withAuth({ auth: { scopes: [] }, principal: 'first', onStepUp })
    withAuth(context, { token })
    expect(authOf(context)).toBeUndefined()
    expect(principalOf(context)).toBeUndefined()
    expect(stepUpChallenge(context, ['write'])).toBeUndefined()
    expect(onStepUp).not.toHaveBeenCalled()
  })

  it('allows explicit overrides, including clearing a packed principal', () => {
    expect(principalOf(oauthContext({ auth, props }, { principal: 'override' }))).toBe('override')
    expect(principalOf(oauthContext({ auth, props }, { principal: '  ' }))).toBeUndefined()
    expect(packGrantProps(token, undefined, false, '  ')).not.toHaveProperty('principal')
  })

  it('does not promote client, user or application fields to caller identity', () => {
    const context = oauthContext({ auth, props: tokenProps(token, { principal: 'x' }) })
    expect(authOf(context)?.props).toEqual({ principal: 'x' })
    expect(principalOf(context)).toBeUndefined()
  })

  it('returns the same verified auth, expiry and token as the context', async () => {
    const resource = createResourceAuth({
      resource: direct.audience,
      authorizationServers: ['https://auth.example.com'],
      validateToken: () => () => Promise.resolve({ ...auth, props })
    })
    const result = await resource.authenticate(
      new Request(direct.audience, { headers: { authorization: 'Bearer a' } }),
      {}
    )
    if (!result.ok) {
      throw new Error('expected authentication to succeed')
    }
    expect(result.auth).toBe(authOf(result.context))
    expect(result.auth).toEqual({
      scopes: ['read'],
      userId: 'user',
      clientId: 'client',
      expiresAt: auth.expiresAt
    })
    expect(result.token).toBe(tokenOf(result.context))
    expect(principalOf(result.context)).toBe(' acct:42 ')
  })

  it('accepts principal directly and optional props from createResourceAuth validateToken, and allows stepUp without clientId', async () => {
    const resource = createResourceAuth({
      resource: direct.audience,
      authorizationServers: ['https://idp.example.com'],
      scopes: ['read', 'write'],
      requiredScopes: ['read'],
      validateToken: () => () =>
        Promise.resolve({
          token: 'jwt-without-azp',
          audience: direct.audience,
          scope: ['read'],
          userId: 'auth0|alice',
          principal: 'idp:https://idp.example.com:auth0|alice'
        })
    })
    const result = await resource.authenticate(
      new Request(direct.audience, { headers: { authorization: 'Bearer jwt-without-azp' } }),
      {}
    )
    if (!result.ok) {
      throw new Error('expected authentication to succeed')
    }
    expect(principalOf(result.context)).toBe('idp:https://idp.example.com:auth0|alice')
    expect(authOf(result.context)?.clientId).toBeUndefined()
    const challenge = stepUpChallenge(result.context, ['write'], 'Need write')
    expect(challenge?.response.status).toBe(403)
    expect(challenge?.header).toContain('error="insufficient_scope"')
    expect(challenge?.header).toContain('write')
    expect(challenge?.header).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"'
    )
  })

  it.each(['', '   '])('rejects a blank upstream token %j', (value) => {
    const context = withAuth({ token: { ...token, accessToken: value } })
    expect(() => accessToken(context)).toThrow('no upstream access token')
  })

  it('calls a declining custom challenge only once', () => {
    const onStepUp = vi.fn<() => undefined>()
    expect(() => stepUp(withAuth({ onStepUp }), ['write'])).toThrow(
      'This call needs the scopes write'
    )
    expect(onStepUp).toHaveBeenCalledTimes(1)
  })

  it.each(['Bearer invalid\r\nX-Test: injected', 'Bearer invalid\n', 'Bearer \u0000'])(
    'ignores malformed tool challenge headers (%j)',
    (header) => {
      const context = withAuth({
        onStepUp: () => new ToolError('private', { _meta: { 'mcp/www_authenticate': [header] } })
      })
      expect(stepUpChallenge(context, ['write'])).toBeUndefined()
    }
  )

  it('gives a custom tool challenge precedence over the provider in both APIs', () => {
    const header = 'Bearer error="insufficient_scope"'
    const error = new ToolError('custom', { _meta: { 'mcp/www_authenticate': [header] } })
    const context = withAuth({ onStepUp: () => error })
    const provider = vi.fn<() => undefined>()
    setChallengeBuilder(context, provider, false)
    const challenge = stepUpChallenge(context, ['write'])
    expect(challenge?.header).toBe(header)
    expect(challenge?.toToolError()).toBe(error)
    expect(() => stepUp(context, ['write'])).toThrow(error)
    expect(provider).not.toHaveBeenCalled()
  })
})
