import { describe, expect, it } from 'vitest'
import {
  acceptedOAuthScopes,
  acceptedPermissions,
  connectionFromAuth,
  authorize,
  DIRECT_CONNECTION,
  emptyListProvesNothing,
  endpointAccess,
  explainRefusal,
  findOperation,
  type Connection,
  type EndpointAccess
} from '../src/api-permissions'

const oauth = (...scopes: string[]) => ({ kind: 'oauth' as const, scopes })

describe('connectionFromAuth', () => {
  it('reads the scopes of a token the provider issued', () => {
    expect(
      connectionFromAuth({ token: 't', audience: 'a', scope: ['dns.read'], clientId: 'c' })
    ).toEqual(oauth('dns.read'))
  })

  it('treats an externally resolved credential as direct', () => {
    expect(connectionFromAuth({ token: 't', audience: 'a', scope: [] })).toBe(DIRECT_CONNECTION)
    expect(connectionFromAuth(undefined)).toBe(DIRECT_CONNECTION)
  })
})

describe('acceptedPermissions', () => {
  it('returns the distinct permission names from x-api-token-group', () => {
    expect(acceptedPermissions({ 'x-api-token-group': ['Logs Read', 'Logs Read'] })).toEqual([
      'Logs Read'
    ])
  })

  it('returns undefined when the spec lists none', () => {
    expect(acceptedPermissions({})).toBeUndefined()
    expect(acceptedPermissions({ 'x-api-token-group': [] })).toBeUndefined()
    expect(acceptedPermissions(undefined)).toBeUndefined()
  })
})

describe('acceptedOAuthScopes and endpointAccess', () => {
  it('returns the distinct OAuth scopes from x-forge-oauth-scopes in order', () => {
    expect(
      acceptedOAuthScopes({ 'x-forge-oauth-scopes': ['dns.read', 'dns.write', 'dns.read'] })
    ).toEqual(['dns.read', 'dns.write'])
    expect(acceptedOAuthScopes({})).toBeUndefined()
    expect(acceptedOAuthScopes({ 'x-forge-oauth-scopes': [] })).toBeUndefined()
  })

  it('reads both extensions into EndpointAccess', () => {
    expect(
      endpointAccess({
        'x-api-token-group': ['DNS Read'],
        'x-forge-oauth-scopes': ['dns.read', 'dns.write']
      })
    ).toEqual({ permissions: ['DNS Read'], scopes: ['dns.read', 'dns.write'] })
    expect(endpointAccess({ 'x-forge-oauth-scopes': ['dns.read'] })).toEqual({
      scopes: ['dns.read']
    })
    expect(endpointAccess({})).toBeUndefined()
  })
})

describe('findOperation', () => {
  const paths = {
    '/zones/{zone_id}/rulesets/{ruleset_id}': { get: { summary: 'by id' } },
    '/zones/{zone_id}/rulesets/phases': { get: { summary: 'phases' } },
    '/zones/{zone_id}/dns_records': { get: { summary: 'list' } }
  }

  it('matches a concrete path to its template', () => {
    expect(findOperation(paths, 'GET', '/zones/abc/dns_records')?.operation.summary).toBe('list')
  })

  it('prefers the template with more literal segments', () => {
    expect(findOperation(paths, 'get', '/zones/abc/rulesets/phases')?.operation.summary).toBe(
      'phases'
    )
    expect(findOperation(paths, 'get', '/zones/abc/rulesets/r1')?.operation.summary).toBe('by id')
  })

  it('ignores a trailing slash and requires the method', () => {
    expect(findOperation(paths, 'GET', '/zones/abc/dns_records/')?.operation.summary).toBe('list')
    expect(findOperation(paths, 'POST', '/zones/abc/dns_records')).toBeUndefined()
  })

  it('rejects an empty parameter segment and a different segment count', () => {
    expect(findOperation(paths, 'GET', '/zones//dns_records')).toBeUndefined()
    expect(findOperation(paths, 'GET', '/zones/abc/dns_records/r1')).toBeUndefined()
  })

  it('keeps the first of equally specific templates, as listed', () => {
    const tied = {
      '/a/{x}/c': { get: { summary: 'first' } },
      '/a/b/{y}': { get: { summary: 'second' } }
    }

    expect(findOperation(tied, 'GET', '/a/b/c')?.operation.summary).toBe('first')
  })

  it('looks up a new paths object afresh', () => {
    const updated = { ...paths, '/zones/{zone_id}/dns_records': { get: { summary: 'renamed' } } }

    expect(findOperation(paths, 'GET', '/zones/abc/dns_records')?.operation.summary).toBe('list')
    expect(findOperation(updated, 'GET', '/zones/abc/dns_records')?.operation.summary).toBe(
      'renamed'
    )
  })
})

const DNS: EndpointAccess = {
  permissions: ['DNS Read', 'DNS Write'],
  scopes: ['dns.read', 'dns.write']
}
const DNS_PATH = '/zones/{zone_id}/dns_records'
const BASELINE = oauth('user:read', 'account:read')

/** Explain a refusal of `GET /zones/{zone_id}/dns_records` or another endpoint. */
function explain(
  status: 401 | 403,
  connection: Connection,
  access: EndpointAccess | undefined,
  path = DNS_PATH
): string {
  return explainRefusal(status, authorize(connection, { method: 'GET', path }, access))
}

describe('authorize', () => {
  it('grants a connection that holds a scope the endpoint accepts', () => {
    expect(authorize(oauth('dns.write'), { method: 'GET', path: DNS_PATH }, DNS)).toEqual({
      kind: 'granted',
      held: ['dns.write']
    })
  })

  it('uses x-forge-oauth-scopes directly, even when x-api-token-group drifted', () => {
    // Rules Lists uses "Account Filter Lists Read/Edit" in x-api-token-group, which doesn't match the catalog name.
    const rulesLists: EndpointAccess = {
      permissions: ['Account Filter Lists Read', 'Account Filter Lists Edit'],
      scopes: ['account-rule-lists.read', 'account-rule-lists.write']
    }
    expect(
      authorize(BASELINE, { method: 'GET', path: '/accounts/{account_id}/rules/lists' }, rulesLists)
    ).toEqual({
      kind: 'missing',
      options: ['account-rule-lists.read', 'account-rule-lists.write'],
      scope: 'account-rule-lists.read'
    })
    expect(
      authorize(
        BASELINE,
        { method: 'GET', path: '/accounts/{account_id}/reporting/industry' },
        {
          permissions: ['#reports:read'],
          scopes: ['reports-application-security-report.read']
        }
      )
    ).toEqual({
      kind: 'missing',
      options: ['reports-application-security-report.read'],
      scope: 'reports-application-security-report.read'
    })
  })

  it('preserves least-to-most-privileged order from x-forge-oauth-scopes', () => {
    const access: EndpointAccess = {
      scopes: ['browser-rendering.write', 'ai-search.index', 'rag.run']
    }
    expect(
      authorize(
        BASELINE,
        { method: 'POST', path: '/accounts/{account_id}/browser-rendering/content' },
        access
      )
    ).toEqual({
      kind: 'missing',
      options: ['browser-rendering.write', 'ai-search.index', 'rag.run'],
      scope: 'browser-rendering.write'
    })
  })

  it('filters scopes outside this server’s catalog from options while still recognizing them as held', () => {
    const auditLogs: EndpointAccess = {
      permissions: ['Audit Logs Read', 'Account Settings Write', 'Account Settings Read'],
      scopes: ['audit-logs.read', 'account-settings.read', 'account-settings.write']
    }
    expect(
      authorize(BASELINE, { method: 'GET', path: '/accounts/{account_id}/logs/audit' }, auditLogs)
    ).toEqual({
      kind: 'missing',
      options: ['account-settings.read', 'account-settings.write'],
      scope: 'account-settings.read'
    })
    expect(
      authorize(
        oauth('audit-logs.read'),
        { method: 'GET', path: '/accounts/{account_id}/logs/audit' },
        auditLogs
      )
    ).toEqual({ kind: 'granted', held: ['audit-logs.read'] })
  })

  it('treats an endpoint as unreachable when every x-forge-oauth-scopes entry is outside the catalog', () => {
    const userTokens: EndpointAccess = {
      permissions: ['API Tokens Write', 'API Tokens Read'],
      scopes: ['user-api-tokens.write']
    }
    expect(authorize(BASELINE, { method: 'GET', path: '/user/tokens' }, userTokens)).toEqual({
      kind: 'unreachable',
      permissions: ['API Tokens Write', 'API Tokens Read']
    })
  })

  it('keeps internal billing scopes alongside x-forge-oauth-scopes', () => {
    const accountGet: EndpointAccess = {
      permissions: ['Account Settings Read', 'Billing Read', 'Billing Write'],
      scopes: ['account-settings.read']
    }
    expect(
      authorize(
        oauth('billing:read'),
        { method: 'GET', path: '/accounts/{account_id}' },
        accountGet
      )
    ).toEqual({ kind: 'granted', held: ['billing:read'] })
    expect(
      authorize(BASELINE, { method: 'GET', path: '/accounts/{account_id}' }, accountGet)
    ).toMatchObject({
      kind: 'missing',
      options: ['account-settings.read', 'billing:read', 'billing:write']
    })
  })

  it('accepts account-level access scopes listed on zone Access routes', () => {
    const zoneApps: EndpointAccess = {
      permissions: ['Access: Apps and Policies Read', 'Access: Apps and Policies Write'],
      scopes: ['zone-access.read', 'access.read', 'zone-access.write', 'access.write']
    }
    expect(
      authorize(
        oauth('access.read'),
        { method: 'GET', path: '/zones/{zone_id}/access/apps' },
        zoneApps
      )
    ).toEqual({ kind: 'granted', held: ['access.read'] })
  })

  it('names the read scope for a read and the write scope for a write', () => {
    expect(authorize(BASELINE, { method: 'GET', path: DNS_PATH }, DNS)).toEqual({
      kind: 'missing',
      options: ['dns.read', 'dns.write'],
      scope: 'dns.read'
    })
    expect(authorize(BASELINE, { method: 'POST', path: DNS_PATH }, DNS)).toMatchObject({
      scope: 'dns.write'
    })
  })

  it('falls back to x-api-token-group and picks the account or zone variant from the path', () => {
    const access: EndpointAccess = { permissions: ['Access: Apps and Policies Read'] }
    expect(
      authorize(BASELINE, { method: 'GET', path: '/accounts/{account_id}/access/apps' }, access)
    ).toMatchObject({
      options: ['access.read'],
      scope: 'access.read'
    })
    expect(
      authorize(BASELINE, { method: 'GET', path: '/zones/{zone_id}/access/apps' }, access)
    ).toMatchObject({
      options: ['zone-access.read'],
      scope: 'zone-access.read'
    })
    const logs: EndpointAccess = { permissions: ['Logs Read'] }
    expect(
      authorize(BASELINE, { method: 'GET', path: '/accounts/{account_id}/logs/x' }, logs)
    ).toMatchObject({
      scope: 'account-logs.read'
    })
    expect(
      authorize(BASELINE, { method: 'GET', path: '/zones/{zone_id}/logs/x' }, logs)
    ).toMatchObject({
      scope: 'logs.read'
    })
  })

  it('does not count the other variant as held in the fallback mapping', () => {
    const access: EndpointAccess = { permissions: ['Access: Apps and Policies Read'] }
    expect(
      authorize(
        oauth('zone-access.read'),
        { method: 'GET', path: '/accounts/{account_id}/access/apps' },
        access
      )
    ).toMatchObject({ kind: 'missing', scope: 'access.read' })
  })

  it('takes the variant from the request path when forge merges account and zone templates', () => {
    const access: EndpointAccess = { permissions: ['Access: Apps and Policies Read'] }
    const template = '/{account_or_zone}/{account_or_zone_id}/access/apps'
    const zone = { method: 'GET', path: '/zones/z1/access/apps', template }
    const account = { method: 'GET', path: '/accounts/a1/access/apps', template }

    expect(authorize(oauth('zone-access.read'), zone, access)).toEqual({
      kind: 'granted',
      held: ['zone-access.read']
    })
    expect(authorize(BASELINE, zone, access)).toMatchObject({ scope: 'zone-access.read' })
    expect(authorize(oauth('zone-access.read'), account, access)).toMatchObject({
      kind: 'missing',
      scope: 'access.read'
    })
  })

  it('picks the alternative whose name matches the path', () => {
    const scripts: EndpointAccess = {
      scopes: ['workers-tail.read', 'workers-scripts.read', 'workers-scripts.write']
    }
    expect(
      authorize(
        BASELINE,
        { method: 'GET', path: '/accounts/{account_id}/workers/scripts' },
        scripts
      )
    ).toMatchObject({ scope: 'workers-scripts.read' })
  })

  it('lists every option but names none when alternatives tie', () => {
    expect(
      authorize(
        BASELINE,
        { method: 'GET', path: '/accounts/{account_id}/thing' },
        { scopes: ['dns.read', 'zone.read'] }
      )
    ).toEqual({ kind: 'missing', options: ['dns.read', 'zone.read'], scope: undefined })
  })

  it('matches spec permission names that drifted from the catalog when x-forge-oauth-scopes is absent', () => {
    expect(
      authorize(BASELINE, { method: 'GET', path: '/zones' }, { permissions: ['Zone Zone Read'] })
    ).toMatchObject({
      kind: 'missing',
      scope: 'zone.read'
    })
    expect(
      authorize(
        BASELINE,
        { method: 'GET', path: '/accounts/{account_id}/browser-rendering/x' },
        { permissions: ['Browser Rendering Read'] }
      )
    ).toMatchObject({ kind: 'missing', scope: 'browser-rendering.read' })
  })

  it('matches the dashboard-style names POST /zones lists', () => {
    expect(
      authorize(
        BASELINE,
        { method: 'POST', path: '/zones' },
        { permissions: ['Zone Zone Edit', 'Zone DNS Edit'] }
      )
    ).toMatchObject({ kind: 'missing', options: ['dns.write', 'zone.write'] })
  })

  it('cannot decide for a direct credential, an unlisted endpoint, or one OAuth cannot reach', () => {
    expect(authorize(DIRECT_CONNECTION, { method: 'GET', path: DNS_PATH }, DNS)).toEqual({
      kind: 'direct',
      permissions: ['DNS Read', 'DNS Write'],
      scopes: ['dns.read', 'dns.write']
    })
    expect(authorize(BASELINE, { method: 'GET', path: DNS_PATH }, undefined)).toEqual({
      kind: 'unlisted',
      connection: 'oauth'
    })
    expect(
      authorize(BASELINE, { method: 'GET', path: DNS_PATH }, { permissions: ['API Tokens Read'] })
    ).toEqual({
      kind: 'unreachable',
      permissions: ['API Tokens Read']
    })
  })

  it('asks for the internal billing scope that matches the request', () => {
    const SUBSCRIPTIONS = '/accounts/{account_id}/subscriptions'
    expect(
      authorize(
        BASELINE,
        { method: 'POST', path: SUBSCRIPTIONS },
        { permissions: ['Billing Write'] }
      )
    ).toEqual({ kind: 'missing', options: ['billing:write'], scope: 'billing:write' })
    expect(
      authorize(
        BASELINE,
        { method: 'GET', path: SUBSCRIPTIONS },
        { permissions: ['Billing Write', 'Billing Read'] }
      )
    ).toEqual({
      kind: 'missing',
      options: ['billing:read', 'billing:write'],
      scope: 'billing:read'
    })
    expect(
      authorize(
        oauth('billing:write'),
        { method: 'POST', path: SUBSCRIPTIONS },
        { permissions: ['Billing Write'] }
      )
    ).toEqual({ kind: 'granted', held: ['billing:write'] })
  })
})

describe('explainRefusal', () => {
  it('says which scope to grant when the connection has none the endpoint accepts', () => {
    const text = explain(403, BASELINE, DNS)
    expect(text).toContain('was not granted a scope this endpoint accepts')
    expect(text).toContain('`dns.read` (DNS Read)')
    expect(text).toContain('`dns.write` (DNS Write)')
  })

  it('says reconnecting will not help when the connection already has an accepted scope', () => {
    const text = explain(403, oauth('dns.read'), DNS)
    expect(text).toContain('already has `dns.read` (DNS Read)')
    expect(text).toContain('reconnecting will not help')
    expect(text).toContain('a permission the endpoint needs that the API spec does not list')
    expect(text).not.toContain('dns.write')
  })

  it('points OAuth connections to an API token when no OAuth scope covers the endpoint', () => {
    const text = explain(403, oauth('user:read'), {
      permissions: ['API Tokens Read', 'API Tokens Write']
    })
    expect(text).toContain('No OAuth scope covers this endpoint')
    expect(text).toContain('API Tokens Read, API Tokens Write')
  })

  it('lists the permissions, with their OAuth scope IDs, for a direct credential', () => {
    expect(explain(403, DIRECT_CONNECTION, { permissions: ['DNS Read', 'API Tokens Read'] })).toBe(
      'This endpoint needs one of these permissions: DNS Read (`dns.read`), API Tokens Read. Add one to the token.'
    )
    expect(explain(403, DIRECT_CONNECTION, { scopes: ['dns.read'] })).toBe(
      'This endpoint needs one of these OAuth scopes: `dns.read` (DNS Read).'
    )
  })

  it('says a 403 is not a sign-in problem when the spec lists no permissions', () => {
    expect(explain(403, oauth('dns.read'), undefined)).toContain(
      'reconnecting with the same permissions will not help'
    )
  })

  it('decides a 401 by the scopes, like a 403, when the connection holds none the endpoint accepts', () => {
    expect(explain(401, oauth('user:read'), DNS)).toContain(
      'was not granted a scope this endpoint accepts'
    )
  })

  it('uses the status only where the scopes cannot decide', () => {
    // Holds an accepted scope: a 401 may be a rejected credential or, from the
    // edge gateway, any refusal; a 403 is something other than the credential.
    expect(explain(401, oauth('dns.read'), DNS)).toContain(
      'Reconnect only if other requests fail with 401 too.'
    )
    expect(explain(403, oauth('dns.read'), DNS)).toContain('reconnecting will not help')
    // No permissions in the spec.
    expect(explain(401, oauth(), undefined)).toContain('Reconnect to sign in again')
    expect(explain(401, DIRECT_CONNECTION, undefined)).toContain('API token is valid')
    // A direct token's permissions are unknown, so a 401 lists what it needs too.
    expect(explain(401, DIRECT_CONNECTION, DNS)).toBe(
      'This endpoint needs one of these permissions: DNS Read (`dns.read`), DNS Write (`dns.write`). Add one to the token. If the token already has one, check that it is valid and has not expired.'
    )
  })

  it('shortens long lists', () => {
    const many = Array.from({ length: 12 }, (_, index) => `Permission ${index}`)
    expect(explain(403, DIRECT_CONNECTION, { permissions: many })).toContain('and 4 more')
  })
})

describe('emptyListProvesNothing', () => {
  const doubts = (connection: Connection, access: EndpointAccess | undefined, method = 'GET') =>
    emptyListProvesNothing(method, authorize(connection, { method, path: DNS_PATH }, access))

  it('doubts a read the connection holds no accepted scope for', () => {
    expect(doubts(BASELINE, DNS)).toBe(true)
  })

  it('trusts the list when the connection holds an accepted scope', () => {
    expect(doubts(oauth('dns.read'), DNS)).toBe(false)
  })

  it('trusts writes, direct credentials, and endpoints the decision cannot cover', () => {
    expect(doubts(BASELINE, DNS, 'POST')).toBe(false)
    expect(doubts(DIRECT_CONNECTION, DNS)).toBe(false)
    expect(doubts(BASELINE, undefined)).toBe(false)
    expect(doubts(BASELINE, { permissions: ['API Tokens Read'] })).toBe(false)
  })

  it('trusts endpoints the baseline scopes may grant', () => {
    // Measured: /accounts/{account_id}/members, /memberships and /user answer the baseline scopes.
    expect(
      doubts(BASELINE, {
        scopes: ['scim-provisioning.write', 'account-settings.read', 'account-settings.write']
      })
    ).toBe(false)
    expect(doubts(BASELINE, { scopes: ['memberships.read', 'memberships.write'] })).toBe(false)
    expect(doubts(BASELINE, { scopes: ['user-details.read', 'user-details.write'] })).toBe(false)
    expect(doubts(BASELINE, { permissions: ['Account Settings Read'] })).toBe(false)
  })
})
