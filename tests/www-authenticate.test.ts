import { env, exports } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import type { Connection } from '../src/api-permissions'
import {
  MISSING_SCOPE_HEADER,
  REFUSAL_HINT_HEADER,
  refusalFor,
  reviewResponse
} from '../src/api-refusals'
import {
  SCOPE_CATALOG_KV_KEY,
  STATIC_SCOPE_CATALOG,
  ensureScopesKnown,
  getCachedScopeCatalog,
  parseGaussOAuthScopes,
  refreshScopeCatalogFromCloudflare,
  resetScopeCatalogCacheForTesting
} from '../src/auth/scope-catalog'
import {
  AUTH_PROPS_VERSION,
  LEGACY_ACCOUNTS_PAGE_SIZE,
  MAX_STORED_ACCOUNTS
} from '../src/auth/types'
import type { AuthProps } from '../src/auth/types'
import { ScopeChallenge, WWW_AUTHENTICATE_META_KEY } from '../src/scope-challenge'
import { apiCallResult } from '../src/tools/api-call-result'
import {
  isServerWwwAuthenticateEnabled,
  isValidExternalOAuthScope,
  parseBearerChallenge,
  sessionAccountIdsForProps
} from '../src/www-authenticate'
import { API_BASE, cfError } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { connectWithOAuth } from './helpers/oauth'
import { server } from './setup/msw'

const OPTED_IN_ACCOUNT = '11111111111111111111111111111111'
const OTHER_ACCOUNT = '22222222222222222222222222222222'

const OAUTH_MINIMAL: Connection = { kind: 'oauth', scopes: ['user:read', 'account:read'] }

const DNS_CHALLENGE =
  'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read", error_description="The access token is missing the required scope: dns.read"'

describe('parseBearerChallenge', () => {
  it('parses canonical Cloudflare insufficient_scope (single and multi-scope) and invalid_token challenges without exposing error_description', () => {
    expect(parseBearerChallenge(DNS_CHALLENGE)).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })

    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read workers-scripts.write dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read workers-scripts.write',
      scopes: ['dns.read', 'workers-scripts.write']
    })

    expect(
      parseBearerChallenge('Bearer realm="api.cloudflare.com", error="invalid_token"')
    ).toEqual({
      kind: 'invalid_token'
    })

    expect(
      parseBearerChallenge(
        'Basic realm="other", Bearer realm="API.CLOUDFLARE.COM", error="insufficient_scope", scope="workers-scripts.write"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'workers-scripts.write',
      scopes: ['workers-scripts.write']
    })
  })

  it('scans all Bearer challenges and selects the explicit api.cloudflare.com realm', () => {
    expect(
      parseBearerChallenge(
        'Bearer realm="upstream.example", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })

    expect(
      parseBearerChallenge(
        'Bearer realm="upstream.example", error="invalid_token", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })

    // Duplicate identical Cloudflare challenges are accepted.
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })
  })

  it('ignores Bearer-like text inside quoted parameters of preceding schemes (RFC 9110 §11.6.1)', () => {
    expect(
      parseBearerChallenge(
        'Basic realm="foo, Bearer realm=\\"api.cloudflare.com\\", error=\\"insufficient_scope\\", scope=\\"dns.read\\""'
      )
    ).toBeUndefined()

    expect(
      parseBearerChallenge(
        'Basic realm="foo", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })

    expect(
      parseBearerChallenge(
        'Basic realm="a\\"b, Bearer realm=\\"api.cloudflare.com\\", error=\\"invalid_token\\"", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="workers.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'workers.read',
      scopes: ['workers.read']
    })

    // Escaped backslash immediately before closing quote must still terminate the string.
    expect(
      parseBearerChallenge(
        'Basic realm="foo\\\\", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })

    // Preceding token68 and bare schemes before a real Bearer challenge.
    expect(
      parseBearerChallenge(
        'Negotiate, Custom dG9rZW4==, Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toEqual({
      kind: 'insufficient_scope',
      scope: 'dns.read',
      scopes: ['dns.read']
    })
  })

  it('requires explicit realm="api.cloudflare.com" and fails closed on conflicting Cloudflare challenges', () => {
    // Omitted realm must be rejected.
    expect(
      parseBearerChallenge('Bearer error="insufficient_scope", scope="dns.read"')
    ).toBeUndefined()
    expect(parseBearerChallenge('Bearer error="invalid_token"')).toBeUndefined()

    // Foreign realm only.
    expect(
      parseBearerChallenge(
        'Bearer realm="evil.example", error="insufficient_scope", scope="dns.read"'
      )
    ).toBeUndefined()

    // Conflicting Cloudflare challenges (different scopes).
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="workers.read"'
      )
    ).toBeUndefined()

    // Conflicting Cloudflare challenges (different errors).
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="invalid_token", Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read"'
      )
    ).toBeUndefined()

    // Ambiguous Cloudflare challenges (one valid, one incomplete/unknown).
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read", Bearer realm="api.cloudflare.com"'
      )
    ).toBeUndefined()
  })

  it('rejects dotless scopes, invalid scope syntax, mixed valid/invalid multi-scope values, and malformed headers', () => {
    expect(isValidExternalOAuthScope('dns.read')).toBe(true)
    expect(isValidExternalOAuthScope('workers-scripts.write')).toBe(true)
    expect(isValidExternalOAuthScope('workers_ai.metadata_read')).toBe(true)
    expect(isValidExternalOAuthScope('workers')).toBe(false)
    expect(isValidExternalOAuthScope('.dns.read')).toBe(false)
    expect(isValidExternalOAuthScope('dns.read.')).toBe(false)
    expect(isValidExternalOAuthScope('dns..read')).toBe(false)
    expect(isValidExternalOAuthScope('-dns.read')).toBe(false)
    expect(isValidExternalOAuthScope('dns.read-')).toBe(false)
    expect(isValidExternalOAuthScope('DNS.read')).toBe(false)

    // Dotless scope in challenge.
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="workers"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns..read"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope=".dns.read"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read."'
      )
    ).toBeUndefined()
    // Mixed valid + invalid multi-scope fails closed.
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read billing:write"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read dotless"'
      )
    ).toBeUndefined()
    expect(
      parseBearerChallenge(
        'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="   "'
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
  const gatedEnv = {
    OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
    OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: ` ${OPTED_IN_ACCOUNT} `
  }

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

  it('derives session account IDs safely from AuthProps and fails closed on omitted or legacy 20-account truncated grants', () => {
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
      accountCount: 1,
      version: AUTH_PROPS_VERSION
    }
    expect(sessionAccountIdsForProps(singleUserProps)).toEqual([OPTED_IN_ACCOUNT])

    const truncatedUserProps: AuthProps = {
      type: 'user_token',
      accessToken: 'tok',
      user: { id: 'u1', email: 'test@example.com' },
      accounts: [],
      accountCount: 50,
      version: AUTH_PROPS_VERSION
    }
    expect(sessionAccountIdsForProps(truncatedUserProps)).toEqual([])
    expect(
      isServerWwwAuthenticateEnabled(
        gatedEnv,
        '/zones/zone123/dns_records',
        sessionAccountIdsForProps(truncatedUserProps)
      )
    ).toBe(false)

    // Pre-versioning legacy grant with exactly LEGACY_ACCOUNTS_PAGE_SIZE (20) accounts
    // must fail closed on /zones/... even if every listed account is allowlisted.
    const legacyAccounts = Array.from({ length: LEGACY_ACCOUNTS_PAGE_SIZE }, (_, index) => ({
      id: `acct-legacy-${index + 1}`,
      name: `Legacy ${index + 1}`
    }))
    const legacyTruncatedProps: AuthProps = {
      type: 'user_token',
      accessToken: 'tok',
      user: { id: 'u1', email: 'test@example.com' },
      accounts: legacyAccounts
    }
    const allLegacyAllowedEnv = {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: legacyAccounts.map((a) => a.id).join(',')
    }
    expect(sessionAccountIdsForProps(legacyTruncatedProps)).toEqual([])
    expect(
      isServerWwwAuthenticateEnabled(
        allLegacyAllowedEnv,
        '/zones/zone123/dns_records',
        sessionAccountIdsForProps(legacyTruncatedProps)
      )
    ).toBe(false)

    // Versioned 20-account grant is known to be complete and is not treated as truncated.
    const versionedTwentyProps: AuthProps = {
      ...legacyTruncatedProps,
      version: AUTH_PROPS_VERSION
    }
    expect(sessionAccountIdsForProps(versionedTwentyProps)).toHaveLength(LEGACY_ACCOUNTS_PAGE_SIZE)
    expect(
      isServerWwwAuthenticateEnabled(
        allLegacyAllowedEnv,
        '/zones/zone123/dns_records',
        sessionAccountIdsForProps(versionedTwentyProps)
      )
    ).toBe(true)
  })
})

describe('execute canary gate ignores untrusted account_id tool arguments on /zones/...', () => {
  afterEach(async () => {
    Object.assign(env, {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: undefined,
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: undefined
    })
    await clearKv(env.OAUTH_KV)
  })

  async function callExecute(
    token: string,
    path: string,
    accountId?: string
  ): Promise<{ text: string; meta: Record<string, unknown> | undefined }> {
    const body = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          {
            name: 'execute',
            arguments: {
              code: `async () => cloudflare.request({ method: "GET", path: ${JSON.stringify(path)} })`,
              ...(accountId !== undefined && { account_id: accountId })
            }
          },
          { url: `${MCP_URL}?scopeChallenge=tool` }
        )
      )
    )
    return { text: body.result?.content?.[0]?.text ?? '', meta: body.result?._meta }
  }

  it('does not enable WWW-Authenticate on /zones/... when a multi-account or truncated session passes an allowlisted account_id', async () => {
    Object.assign(env, {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: OPTED_IN_ACCOUNT
    })

    const zonePath = '/zones/z1/unlisted_endpoint_for_test'
    const accountPath = `/accounts/${OPTED_IN_ACCOUNT}/unlisted_endpoint_for_test`
    server.use(
      http.get(`${API_BASE}${zonePath}`, () =>
        HttpResponse.json(cfError([{ code: 10_000, message: 'Authentication error' }]), {
          status: 403,
          headers: { 'WWW-Authenticate': DNS_CHALLENGE }
        })
      ),
      http.get(`${API_BASE}${accountPath}`, () =>
        HttpResponse.json(cfError([{ code: 10_000, message: 'Authentication error' }]), {
          status: 403,
          headers: { 'WWW-Authenticate': DNS_CHALLENGE }
        })
      )
    )

    // Multi-account session passing allowlisted account_id must still fail closed on /zones/...
    const multiToken = await connectWithOAuth(
      ['user:read', 'account:read'],
      [
        { id: OPTED_IN_ACCOUNT, name: 'Canary' },
        { id: OTHER_ACCOUNT, name: 'Other' }
      ]
    )
    const multiZone = await callExecute(multiToken, zonePath, OPTED_IN_ACCOUNT)
    expect(multiZone.meta).not.toHaveProperty(WWW_AUTHENTICATE_META_KEY)
    expect(multiZone.text).not.toContain('`dns.read` (DNS Read)')

    // Truncated (> MAX_STORED_ACCOUNTS) session passing allowlisted account_id must also fail closed on /zones/...
    const manyAccounts = [
      { id: OPTED_IN_ACCOUNT, name: 'Canary' },
      ...Array.from({ length: MAX_STORED_ACCOUNTS }, (_, index) => ({
        id: `3333333333333333333333333333${String(index).padStart(4, '0')}`,
        name: `Account ${index + 1}`
      }))
    ]
    const truncatedToken = await connectWithOAuth(['user:read', 'account:read'], manyAccounts)
    const truncatedZone = await callExecute(truncatedToken, zonePath, OPTED_IN_ACCOUNT)
    expect(truncatedZone.meta).not.toHaveProperty(WWW_AUTHENTICATE_META_KEY)
    expect(truncatedZone.text).not.toContain('`dns.read` (DNS Read)')

    // The same multi-account session DOES opt in when the request path itself names the canary account.
    const multiAccountPath = await callExecute(multiToken, accountPath)
    expect(multiAccountPath.meta?.[WWW_AUTHENTICATE_META_KEY]).toBeDefined()
    expect(multiAccountPath.text).toContain('`dns.read` (DNS Read)')
  })
})

describe('refusalFor and tool surfaces with server WWW-Authenticate challenges', () => {
  it('prefers authoritative server insufficient_scope over unlisted/ambiguous OpenAPI inference without reflecting error_description', () => {
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'unlisted', connection: 'oauth' },
      undefined,
      {
        wwwAuthenticate:
          'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read", error_description="INJECTED_PROMPT_TEXT"',
        connection: OAUTH_MINIMAL
      }
    )

    expect(refusal).toEqual({
      status: 403,
      scope: 'dns.read',
      hint: 'This connection is missing the `dns.read` (DNS Read) scope required by Cloudflare for this endpoint. Reconnect and grant `dns.read` (DNS Read).',
      filtered: false
    })
    expect(refusal?.hint).not.toContain('INJECTED_PROMPT_TEXT')
  })

  it('treats already-held server insufficient_scope as terminal even when OpenAPI claims another scope is missing', () => {
    const heldConnection: Connection = {
      kind: 'oauth',
      scopes: ['user:read', 'account:read', 'dns.read']
    }
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'missing', options: ['workers-scripts.read'], scope: 'workers-scripts.read' },
      ['Workers Scripts Read'],
      { wwwAuthenticate: DNS_CHALLENGE, connection: heldConnection }
    )

    expect(refusal?.status).toBe(403)
    expect(refusal?.scope).toBeUndefined()
    expect(refusal?.filtered).toBe(false)
    expect(refusal?.hint).toContain('`dns.read` (DNS Read)')
    expect(refusal?.hint).toContain('reconnecting will not help')
    expect(refusal?.hint).not.toContain('workers-scripts.read')
  })

  it('treats uncataloged server insufficient_scope as terminal instead of falling back to stale OpenAPI guesses', () => {
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'GET',
      { kind: 'missing', options: ['other.read'], scope: 'other.read' },
      ['DNS Read'],
      {
        wwwAuthenticate:
          'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="nonexistent.scope"',
        connection: OAUTH_MINIMAL
      }
    )

    expect(refusal?.status).toBe(403)
    expect(refusal?.scope).toBeUndefined()
    expect(refusal?.filtered).toBe(false)
    expect(refusal?.hint).toContain('`nonexistent.scope`')
    expect(refusal?.hint).toContain('cannot request yet')
    expect(refusal?.hint).not.toContain('other.read')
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

  it('wires server challenges into reviewResponse when enabled, ignores them when disabled, and strips spoofed refusal headers', async () => {
    const make403 = (extraHeaders: Record<string, string> = {}) =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }]
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'WWW-Authenticate': DNS_CHALLENGE,
            ...extraHeaders
          }
        }
      )

    const disabled = await reviewResponse(
      make403({ [MISSING_SCOPE_HEADER]: 'spoofed.scope' }),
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

    // Non-credential 403 (withBody path) must strip any spoofed internal refusal headers.
    const nonCredential403 = new Response(
      JSON.stringify({
        success: false,
        errors: [{ code: 5403, message: 'Not entitled' }]
      }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          [MISSING_SCOPE_HEADER]: 'spoofed.scope',
          [REFUSAL_HINT_HEADER]: 'spoofed-hint'
        }
      }
    )
    const stripped = await reviewResponse(
      nonCredential403,
      OAUTH_MINIMAL,
      'GET',
      '/zones/z1/unlisted_endpoint_for_test',
      { useServerChallenge: true }
    )
    expect(stripped.headers.get(MISSING_SCOPE_HEADER)).toBeNull()
    expect(stripped.headers.get(REFUSAL_HINT_HEADER)).toBeNull()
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

  it('handles multi-scope server challenges by requesting only the missing scopes and splitting them in ScopeChallenge', () => {
    const partialConnection: Connection = {
      kind: 'oauth',
      scopes: ['user:read', 'account:read', 'dns.read']
    }
    const refusal = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'POST',
      { kind: 'unlisted', connection: 'oauth' },
      undefined,
      {
        wwwAuthenticate:
          'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read zone.read"',
        connection: partialConnection
      }
    )
    expect(refusal?.status).toBe(403)
    expect(refusal?.scope).toBe('zone.read')

    const multiMissing = refusalFor(
      403,
      { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
      'POST',
      { kind: 'unlisted', connection: 'oauth' },
      undefined,
      {
        wwwAuthenticate:
          'Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="dns.read zone.read"',
        connection: OAUTH_MINIMAL
      }
    )
    expect(multiMissing?.scope).toBe('dns.read zone.read')

    const scopeChallenge = new ScopeChallenge({
      token: 'test-token',
      audience: 'https://mcp.cloudflare.com/mcp',
      clientId: 'client-1',
      scope: ['user:read', 'account:read']
    })
    const header = scopeChallenge.require('dns.read zone.read')
    expect(header).toContain('dns.read')
    expect(header).toContain('zone.read')
    expect(scopeChallenge.response?.status).toBe(403)
  })
})

describe('dynamic Gauss OAuth scope catalog (/oauth/scopes) with static fallback', () => {
  afterEach(async () => {
    resetScopeCatalogCacheForTesting()
    Object.assign(env, {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: undefined,
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: undefined
    })
    await clearKv(env.OAUTH_KV)
  })

  it('parses valid external non-deprecated Gauss scopes and rejects malformed, internal, or empty payloads', () => {
    expect(
      parseGaussOAuthScopes({
        success: true,
        result: [
          { id: 'future-product.read', name: 'Future Product Read', category: 'Compute' },
          {
            id: 'deprecated.scope',
            name: 'Deprecated Scope',
            category: 'Legacy',
            attributes: { deprecated: 'true' }
          },
          { id: 'internal:scope', name: 'Internal Scope', category: 'Internal' },
          { id: 'dotless', name: 'Dotless', category: 'Bad' },
          { id: 'blank-name.read', name: '   ', category: 'Bad' }
        ]
      })
    ).toEqual({
      'future-product.read': { name: 'Future Product Read', category: 'Compute' }
    })

    expect(parseGaussOAuthScopes({ success: false, result: [] })).toBeUndefined()
    expect(parseGaussOAuthScopes({ success: true, result: [] })).toBeUndefined()
    expect(parseGaussOAuthScopes('not-json')).toBeUndefined()
  })

  it('falls back to static catalog on Gauss outage and honors cooldown against unknown-scope fetch storms', async () => {
    let fetchCount = 0
    server.use(
      http.get(`${API_BASE}/oauth/scopes`, () => {
        fetchCount++
        return HttpResponse.json({ success: false }, { status: 503 })
      })
    )

    // Known static scope never touches Gauss or KV.
    const staticFast = await ensureScopesKnown(['dns.read'], {
      apiBase: API_BASE,
      apiToken: 'tok',
      kv: env.OAUTH_KV,
      nowMs: 1_000_000
    })
    expect(staticFast.hasCatalogScope('dns.read')).toBe(true)
    expect(fetchCount).toBe(0)

    // Unknown scope triggers one Gauss refresh, fails gracefully to static fallback, and enforces 60s cooldown.
    const firstUnknown = await ensureScopesKnown(['brand-new.read'], {
      apiBase: API_BASE,
      apiToken: 'tok',
      kv: env.OAUTH_KV,
      nowMs: 1_000_000
    })
    expect(firstUnknown.hasCatalogScope('dns.read')).toBe(true)
    expect(firstUnknown.hasCatalogScope('brand-new.read')).toBe(false)
    expect(fetchCount).toBe(1)

    const withinCooldown = await ensureScopesKnown(['another-unknown.read'], {
      apiBase: API_BASE,
      apiToken: 'tok',
      kv: env.OAUTH_KV,
      nowMs: 1_030_000
    })
    expect(withinCooldown.hasCatalogScope('another-unknown.read')).toBe(false)
    expect(fetchCount).toBe(1)
  })

  it('refreshes new scopes from Gauss into OAUTH_KV and accepts them across step-up, discovery metadata, and /authorize', async () => {
    const newScope = 'brand-new-product.read'
    expect(STATIC_SCOPE_CATALOG.hasCatalogScope(newScope)).toBe(false)

    Object.assign(env, {
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ENABLED: 'true',
      OAUTH_WWW_AUTHENTICATE_CHALLENGE_ACCOUNT_TAGS: OPTED_IN_ACCOUNT
    })

    let scopesFetchCount = 0
    const accountPath = `/accounts/${OPTED_IN_ACCOUNT}/brand_new_product`
    server.use(
      http.get(`${API_BASE}/oauth/scopes`, ({ request }) => {
        scopesFetchCount++
        expect(request.headers.get('authorization')).toBe('Bearer upstream-access-token')
        return HttpResponse.json({
          success: true,
          result: [
            { id: 'dns.read', name: 'DNS Read', category: 'DNS' },
            { id: newScope, name: 'Brand New Product Read', category: 'Compute' }
          ]
        })
      }),
      http.get(`${API_BASE}${accountPath}`, () =>
        HttpResponse.json(cfError([{ code: 10_000, message: 'Authentication error' }]), {
          status: 403,
          headers: {
            'WWW-Authenticate': `Bearer realm="api.cloudflare.com", error="insufficient_scope", scope="${newScope}"`
          }
        })
      )
    )

    // 1) Execute hits a 403 insufficient_scope for a brand-new scope not in derived-oauth-scopes.json:
    //    GlobalOutbound refreshes from Gauss /oauth/scopes, persists to OAUTH_KV, and emits step-up!
    const token = await connectWithOAuth(['user:read', 'account:read'], {
      id: OPTED_IN_ACCOUNT,
      name: 'Canary'
    })
    const executeBody = await parseMcpResult(
      await exports.default.fetch(
        modernMcpRequest(
          token,
          'tools/call',
          {
            name: 'execute',
            arguments: {
              code: `async () => cloudflare.request({ method: "GET", path: ${JSON.stringify(accountPath)} })`
            }
          },
          { url: `${MCP_URL}?scopeChallenge=tool` }
        )
      )
    )

    expect(scopesFetchCount).toBe(1)
    expect(executeBody.result?.content?.[0]?.text).toContain(
      `\`${newScope}\` (Brand New Product Read)`
    )
    const challengeHeaders = executeBody.result?._meta?.[WWW_AUTHENTICATE_META_KEY] as
      | Array<string>
      | undefined
    expect(challengeHeaders?.[0]).toContain(newScope)
    expect(await env.OAUTH_KV.get(SCOPE_CATALOG_KV_KEY)).not.toBeNull()

    // 2) Clear isolate memory cache so the next request must hydrate from OAUTH_KV,
    //    then verify /.well-known/oauth-authorization-server AND /authorize (GET + POST)
    //    accept the newly discovered scope end-to-end!
    resetScopeCatalogCacheForTesting()
    const hydrated = await getCachedScopeCatalog(env.OAUTH_KV)
    expect(hydrated.hasCatalogScope(newScope)).toBe(true)

    const metadataResp = await exports.default.fetch(
      new Request('https://mcp.cloudflare.com/.well-known/oauth-authorization-server')
    )
    const metadata = (await metadataResp.json()) as { scopes_supported: Array<string> }
    expect(metadata.scopes_supported).toContain(newScope)

    const stepUpToken = await connectWithOAuth(['user:read', 'account:read', newScope], {
      id: OPTED_IN_ACCOUNT,
      name: 'Canary'
    })
    expect(stepUpToken).toBeTruthy()
    expect(scopesFetchCount).toBe(1)
  })

  it('force-refreshes from Gauss via refreshScopeCatalogFromCloudflare', async () => {
    server.use(
      http.get(`${API_BASE}/oauth/scopes`, () =>
        HttpResponse.json({
          success: true,
          result: [{ id: 'forced-refresh.write', name: 'Forced Refresh Write', category: 'Other' }]
        })
      )
    )

    const refreshed = await refreshScopeCatalogFromCloudflare({
      apiBase: API_BASE,
      apiToken: 'tok',
      kv: env.OAUTH_KV,
      force: true
    })
    expect(refreshed.hasCatalogScope('forced-refresh.write')).toBe(true)
    expect(refreshed.scopeLabel('forced-refresh.write')).toBe(
      '`forced-refresh.write` (Forced Refresh Write)'
    )
  })
})
