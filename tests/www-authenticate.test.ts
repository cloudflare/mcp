import { describe, expect, it } from 'vitest'
import type { Connection } from '../src/api-permissions'
import {
  MISSING_SCOPE_HEADER,
  REFUSAL_HINT_HEADER,
  refusalFor,
  reviewResponse
} from '../src/api-refusals'
import type { AuthProps } from '../src/auth/types'
import { ScopeChallenge, WWW_AUTHENTICATE_META_KEY } from '../src/scope-challenge'
import { apiCallResult } from '../src/tools/api-call-result'
import {
  isServerWwwAuthenticateEnabled,
  parseBearerChallenge,
  sessionAccountIdsForProps
} from '../src/www-authenticate'

const OPTED_IN_ACCOUNT = '11111111111111111111111111111111'
const OTHER_ACCOUNT = '22222222222222222222222222222222'

const OAUTH_MINIMAL: Connection = { kind: 'oauth', scopes: ['user:read', 'account:read'] }

const DNS_CHALLENGE =
  'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read", error_description="The access token is missing the required scope: dns.read"'

describe('parseBearerChallenge', () => {
  it('parses canonical Cloudflare insufficient_scope and invalid_token challenges', () => {
    expect(parseBearerChallenge(DNS_CHALLENGE)).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      errorDescription: 'The access token is missing the required scope: dns.read'
    })

    expect(
      parseBearerChallenge('Bearer realm="api.cloudflare.com", error="invalid_token"')
    ).toEqual({
      kind: 'invalid_token',
      errorDescription: undefined
    })

    expect(
      parseBearerChallenge(
        'Basic realm="other", Bearer realm="API.CLOUDFLARE.COM", error="insufficient_scope", scope="workers-scripts.write"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'workers-scripts.write',
      errorDescription: undefined
    })
  })

  it('ignores Bearer-like text inside quoted parameters of preceding schemes (RFC 9110 §11.6.1)', () => {
    expect(
      parseBearerChallenge(
        'Basic realm="foo, Bearer error=\\"insufficient_scope\\", scope=\\"dns.read\\""'
      )
    ).toBeUndefined()

    expect(
      parseBearerChallenge(
        'Basic realm="foo", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      errorDescription: undefined
    })

    expect(
      parseBearerChallenge(
        'Basic realm="a\\"b, Bearer error=\\"invalid_token\\"", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="workers.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'workers.read',
      errorDescription: undefined
    })

    // Escaped backslash immediately before closing quote must still terminate the string.
    expect(
      parseBearerChallenge(
        'Basic realm="foo\\\\", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      errorDescription: undefined
    })

    // Preceding token68 and bare schemes before a real Bearer challenge.
    expect(
      parseBearerChallenge(
        'Negotiate, Custom dG9rZW4==, Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      errorDescription: undefined
    })
  })

  it('rejects foreign realms, multi-scope values, invalid scope syntax, and malformed headers', () => {
    expect(
      parseBearerChallenge(
        'Bearer realm="evil.example", error="insufficient_scope", scope="dns.read"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read workers.write"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="billing:read"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Basic realm="unterminated, Bearer realm="api.cloudflare.com", error="invalid_token"'
      )
    ).toBeUndefined()
    expect(parseBearerChallenge('Basic realm="foo\\')).toBeUndefined()
    expect(
      parseBearerChallenge('Bearer realm="api.cloudflare.com" error="invalid_token"')
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="evil.example", error="insufficient_scope", scope="dns.read", realm="api.cloudflare.com"'
      )
    ).toBeUndefined()
    expect(parseBearerChallenge('Basic realm="api.cloudflare.com"')).toBeUndefined()
    expect(parseBearerChallenge(null)).toBeUndefined()
  })
})

describe('isServerWwwAuthenticateEnabled', () => {
  it('fails closed by default and gates strictly on opted-in accounts or wildcard', () => {
    expect(
      isServerWwwAuthenticateEnabled({}, `/accounts/${OPTED_IN_ACCOUNT}/workers`, [
        OPTED_IN_ACCOUNT
      ])
    ).toBe(false)
    expect(
      isServerWwwAuthenticateEnabled(
        {
          OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'false',
          OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: '*'
        },
        `/accounts/${OPTED_IN_ACCOUNT}/workers`,
        [OPTED_IN_ACCOUNT]
      )
    ).toBe(false)
    expect(
      isServerWwwAuthenticateEnabled(
        {
          OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
          OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: ''
        },
        `/accounts/${OPTED_IN_ACCOUNT}/workers`,
        [OPTED_IN_ACCOUNT]
      )
    ).toBe(false)

    const gatedEnv = {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: ` ${OPTED_IN_ACCOUNT} `
    }
    expect(
      isServerWwwAuthenticateEnabled(gatedEnv, `/accounts/${OPTED_IN_ACCOUNT}/workers`, [])
    ).toBe(true)
    expect(
      isServerWwwAuthenticateEnabled(gatedEnv, `/accounts/${OTHER_ACCOUNT}/workers`, [
        OPTED_IN_ACCOUNT
      ])
    ).toBe(false)
    expect(
      isServerWwwAuthenticateEnabled(gatedEnv, '/zones/zone123/dns_records', [OPTED_IN_ACCOUNT])
    ).toBe(true)
    expect(
      isServerWwwAuthenticateEnabled(gatedEnv, '/zones/zone123/dns_records', [
        OPTED_IN_ACCOUNT,
        OTHER_ACCOUNT
      ])
    ).toBe(false)
    expect(isServerWwwAuthenticateEnabled(gatedEnv, '/zones/zone123/dns_records', [])).toBe(false)

    const wildcardEnv = {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: '*'
    }
    expect(isServerWwwAuthenticateEnabled(wildcardEnv, '/zones/zone123/dns_records', [])).toBe(true)
  })

  it('derives session account IDs safely from AuthProps without trusting truncated lists', () => {
    const accountProps: AuthProps = {
      type: 'account_token',
      accessToken: 'tok',
      account: { id: OPTED_IN_ACCOUNT, name: 'Test' }
    }
    expect(sessionAccountIdsForProps(accountProps)).toEqual([OPTED_IN_ACCOUNT])

    const singleUserProps: AuthProps = {
      type: 'user_token',
      accessToken: 'tok',
      user: { id: 'u1', email: 'test@example.com' },
      accounts: [{ id: OPTED_IN_ACCOUNT, name: 'Test' }],
      accountCount: 1
    }
    expect(sessionAccountIdsForProps(singleUserProps)).toEqual([OPTED_IN_ACCOUNT])

    const truncatedUserProps: AuthProps = {
      type: 'user_token',
      accessToken: 'tok',
      user: { id: 'u1', email: 'test@example.com' },
      accounts: [],
      accountCount: 50
    }
    expect(sessionAccountIdsForProps(truncatedUserProps)).toEqual([])
    expect(sessionAccountIdsForProps(truncatedUserProps, OPTED_IN_ACCOUNT)).toEqual([
      OPTED_IN_ACCOUNT
    ])
  })
})

describe('refusalFor and tool surfaces with server WWW-Authenticate challenges', () => {
  it('prefers authoritative server insufficient_scope over unlisted/ambiguous OpenAPI inference', () => {
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'unlisted', connection: 'oauth' },
      undefined,
      { wwwAuthenticate: DNS_CHALLENGE, connection: OAUTH_MINIMAL }
    )

    expect(refusal).toEqual({
      status: 403,
      scope: 'dns.read',
      hint: 'This connection is missing the `dns.read` (DNS Read) scope required by Cloudflare for this endpoint. Reconnect and grant `dns.read` (DNS Read).',
      filtered: false
    })
  })

  it('does not loop when the connection already holds the challenged scope', () => {
    const heldConnection: Connection = {
      kind: 'oauth',
      scopes: ['user:read', 'account:read', 'dns.read']
    }
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'granted', held: ['dns.read'] },
      ['DNS Read'],
      { wwwAuthenticate: DNS_CHALLENGE, connection: heldConnection }
    )

    expect(refusal?.scope).toBeUndefined()
    expect(refusal?.hint).toContain('reconnecting will not help')
  })

  it('ignores unknown non-catalog scopes and falls back to static inference', () => {
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'missing', options: ['dns.read'], scope: 'dns.read' },
      ['DNS Read'],
      {
        wwwAuthenticate:
          'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="nonexistent.scope"',
        connection: OAUTH_MINIMAL
      }
    )

    expect(refusal?.scope).toBe('dns.read')
    expect(refusal?.hint).toContain('was not granted a scope this endpoint accepts')
  })

  it('suppresses step-up on 401 invalid_token even when OpenAPI thinks a scope is missing', () => {
    const refusal = refusalFor(
      401,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'missing', options: ['dns.read'], scope: 'dns.read' },
      ['DNS Read'],
      {
        wwwAuthenticate: 'Bearer realm="api.cloudflare.com", error="invalid_token"',
        connection: OAUTH_MINIMAL
      }
    )

    expect(refusal).toEqual({
      status: 401,
      scope: undefined,
      hint: 'Cloudflare rejected this connection’s access token (`invalid_token`). Reconnect to sign in again.',
      filtered: false
    })
  })

  it('does not emit the OAuth reconnect hint on 401 invalid_token for direct API token connections', () => {
    const directRefusal = refusalFor(
      401,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'direct', permissions: ['DNS Read'] },
      ['DNS Read'],
      {
        wwwAuthenticate: 'Bearer realm="api.cloudflare.com", error="invalid_token"',
        connection: { kind: 'direct' }
      }
    )

    expect(directRefusal?.status).toBe(401)
    expect(directRefusal?.scope).toBeUndefined()
    expect(directRefusal?.hint).not.toContain('Reconnect to sign in again')
    expect(directRefusal?.hint).toContain('Add one to the token')

    const unlistedDirectRefusal = refusalFor(
      401,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'unlisted', connection: 'direct' },
      undefined,
      {
        wwwAuthenticate: 'Bearer realm="api.cloudflare.com", error="invalid_token"',
        connection: { kind: 'direct' }
      }
    )

    expect(unlistedDirectRefusal?.status).toBe(401)
    expect(unlistedDirectRefusal?.scope).toBeUndefined()
    expect(unlistedDirectRefusal?.hint).not.toContain('Reconnect to sign in again')
    expect(unlistedDirectRefusal?.hint).toContain('API token')
  })

  it('wires server challenges into reviewResponse when enabled and ignores them when disabled', async () => {
    const make403 = () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }]
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'WWW-Authenticate': DNS_CHALLENGE
          }
        }
      )

    const disabled = await reviewResponse(
      make403(),
      OAUTH_MINIMAL,
      'GET',
      '/zones/z1/unlisted_endpoint_for_test',
      { useServerChallenge: false }
    )
    expect(disabled.headers.get(MISSING_SCOPE_HEADER)).toBeNull()

    const enabled = await reviewResponse(
      make403(),
      OAUTH_MINIMAL,
      'GET',
      '/zones/z1/unlisted_endpoint_for_test',
      { useServerChallenge: true }
    )
    expect(enabled.headers.get(MISSING_SCOPE_HEADER)).toBe('dns.read')
    expect(decodeURIComponent(enabled.headers.get(REFUSAL_HINT_HEADER) ?? '')).toContain(
      '`dns.read` (DNS Read)'
    )
  })

  it('wires server challenges into direct-tool apiCallResult for step-up', () => {
    const scopeChallenge = new ScopeChallenge({
      token: 'test-token',
      audience: 'https://mcp.cloudflare.com/mcp',
      clientId: 'client-1',
      scope: ['user:read', 'account:read']
    })

    const result = apiCallResult(
      {
        method: 'GET',
        path: '/zones/z1/unlisted_endpoint_for_test',
        template: '/zones/{zone_id}/unlisted_endpoint_for_test',
        permissions: undefined,
        status: 403,
        body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
        wwwAuthenticate: DNS_CHALLENGE
      },
      [],
      {
        connection: OAUTH_MINIMAL,
        scopeChallenge,
        formatResult: (value) => JSON.stringify(value)
      }
    )

    expect(result.isError).toBe(true)
    expect(result._meta?.[WWW_AUTHENTICATE_META_KEY]).toBeDefined()
    expect(scopeChallenge.response?.status).toBe(403)
    expect(scopeChallenge.response?.headers.get('WWW-Authenticate')).toContain('dns.read')
  })
})
