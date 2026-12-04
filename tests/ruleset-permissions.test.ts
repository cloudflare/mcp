import { describe, expect, it } from 'vitest'
import { authorize, isCatalogScope } from '../src/api-permissions'
import {
  ZONE_PHASE_PERMISSIONS,
  ZONE_RULESET_PERMISSIONS,
  permissionsToAskFor,
  requestAccess
} from '../src/ruleset-permissions'

const oauth = (...scopes: string[]) => ({ kind: 'oauth' as const, scopes })

const ZONE = '/zones/023e105f4ecef8ad9ca31a8372d0c353'
const ACCOUNT = '/accounts/00000000000000000000000000000001'
const CACHE_RULES = `${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`
const ENTRYPOINT_TEMPLATE = '/zones/{zone_id}/rulesets/phases/{ruleset_phase}/entrypoint'

// What the pinned spec lists for every ruleset entry point, account and zone: forge kept the account variant's.
const SPEC_READ = [
  'Mass URL Redirects Write',
  'Mass URL Redirects Read',
  'Magic Firewall Write',
  'Magic Firewall Read',
  'L4 DDoS Managed Ruleset Write',
  'L4 DDoS Managed Ruleset Read',
  'Transform Rules Write',
  'Transform Rules Read',
  'Select Configuration Write',
  'Select Configuration Read',
  'Account WAF Write',
  'Account WAF Read',
  'Account Rulesets Read',
  'Account Rulesets Write',
  'Logs Write',
  'Logs Read'
]
const SPEC_WRITE = SPEC_READ.filter((permission) => permission.endsWith(' Write'))

describe('requestAccess', () => {
  const SPEC_ACCESS = {
    permissions: SPEC_READ,
    scopes: ['cache-settings.read', 'account-rulesets.read', 'zone-waf.read']
  }

  it('replaces the spec’s permissions and polluted scopes with the phase’s for a zone entry point', () => {
    expect(requestAccess('GET', CACHE_RULES, SPEC_ACCESS)).toEqual({
      permissions: ['Cache Settings Read', 'Cache Settings Write']
    })
    expect(requestAccess('PUT', CACHE_RULES, { permissions: SPEC_WRITE })).toEqual({
      permissions: ['Cache Settings Write']
    })
    expect(
      authorize(
        oauth('account-rulesets.read'),
        { method: 'GET', path: CACHE_RULES, template: ENTRYPOINT_TEMPLATE },
        requestAccess('GET', CACHE_RULES, SPEC_ACCESS)
      )
    ).toMatchObject({ kind: 'missing', scope: 'cache-settings.read' })
  })

  it('covers the entry point’s versions', () => {
    expect(
      requestAccess('GET', `${ZONE}/rulesets/phases/http_ratelimit/entrypoint/versions/3`, {
        permissions: SPEC_READ
      })
    ).toEqual({
      permissions: ['Zone WAF Read', 'Zone WAF Write', 'Account WAF Read', 'Account WAF Write']
    })
  })

  it('accepts every permission that grants the phase', () => {
    const path = (phase: string) => `${ZONE}/rulesets/phases/${phase}/entrypoint`
    expect(requestAccess('PUT', path('http_custom_errors'), { permissions: SPEC_WRITE })).toEqual({
      permissions: ['Custom Errors Write', 'Custom Pages Write']
    })
    expect(
      requestAccess('PUT', path('http_request_transform'), { permissions: SPEC_WRITE })
    ).toEqual({
      permissions: ['Zone Transform Rules Write', 'Transform Rules Write']
    })
    expect(requestAccess('GET', path('http_request_snippets'), { permissions: SPEC_READ })).toEqual(
      {
        permissions: ['Snippets Read', 'Snippets Write']
      }
    )
  })

  it('replaces the spec’s permissions with the zone ones for other zone ruleset endpoints', () => {
    const access = requestAccess('PUT', `${ZONE}/rulesets/abc`, { permissions: SPEC_WRITE })

    expect(access?.permissions).toEqual(
      expect.arrayContaining(['Cache Settings Write', 'Zone WAF Write'])
    )
    expect(access?.permissions).not.toContain('Account Rulesets Write')
    expect(access?.permissions).not.toContain('Cache Settings Read')
  })

  it('accepts only permissions that grant the zone ruleset itself off a phase entry point', () => {
    const access = requestAccess('GET', `${ZONE}/rulesets`, { permissions: SPEC_READ })

    expect(access?.permissions).toEqual(
      expect.arrayContaining(['Custom Pages Read', 'Managed headers Read', 'Account WAF Read'])
    )
    expect(access?.permissions).not.toContain('Snippets Read')
    expect(access?.permissions).not.toContain('Account Rulesets Read')
  })

  it('counts a zone scope no phase takes as granted on a zone ruleset list', () => {
    const path = `${ZONE}/rulesets`
    expect(
      authorize(
        oauth('custom-pages.read'),
        { method: 'GET', path, template: '/zones/{zone_id}/rulesets' },
        requestAccess('GET', path, { permissions: SPEC_READ })
      )
    ).toEqual({ kind: 'granted', held: ['custom-pages.read'] })
  })

  it('uses the zone permissions for a zone phase it has no permission for', () => {
    const access = requestAccess(
      'GET',
      `${ZONE}/rulesets/phases/http_request_trust_and_safety/entrypoint`,
      { permissions: SPEC_READ }
    )

    expect(access?.permissions).toEqual(
      expect.arrayContaining(['Cache Settings Read', 'Zone WAF Read'])
    )
    expect(access?.permissions).not.toContain('Account Rulesets Read')
  })

  it('asks for no scope, and not Account Rulesets, on a zone ruleset endpoint without a phase', () => {
    for (const [method, path, template, spec] of [
      ['GET', `${ZONE}/rulesets`, '/zones/{zone_id}/rulesets', SPEC_READ],
      ['PUT', `${ZONE}/rulesets/abc`, '/zones/{zone_id}/rulesets/{ruleset_id}', SPEC_WRITE]
    ] as const) {
      const authorization = authorize(
        oauth(),
        { method, path, template },
        requestAccess(method, path, { permissions: spec })
      )

      expect(authorization).toMatchObject({ kind: 'missing', scope: undefined })
      if (authorization.kind === 'missing') {
        expect(authorization.options).toContain(
          method === 'GET' ? 'cache-settings.read' : 'cache-settings.write'
        )
        expect(
          authorization.options.filter((scope) => scope.startsWith('account-')),
          path
        ).toEqual(
          method === 'GET' ? ['account-waf.read', 'account-waf.write'] : ['account-waf.write']
        )
      }
    }
  })

  it('reads HEAD and lower-case methods, and a trailing slash', () => {
    expect(requestAccess('head', `${CACHE_RULES}/`, { permissions: SPEC_READ })).toEqual({
      permissions: ['Cache Settings Read', 'Cache Settings Write']
    })
    expect(requestAccess('put', CACHE_RULES, { permissions: SPEC_WRITE })).toEqual({
      permissions: ['Cache Settings Write']
    })
  })

  it('leaves a zone ruleset request the spec lists nothing for unlisted', () => {
    expect(requestAccess('GET', CACHE_RULES, undefined)).toBeUndefined()
    expect(requestAccess('GET', `${ZONE}/rulesets`, undefined)).toBeUndefined()
    expect(requestAccess('GET', CACHE_RULES, {})).toBeUndefined()
  })

  it('does not count Account Rulesets as granted on a zone ruleset list', () => {
    // So an empty list from such a connection is refused as unproven, with no step-up.
    const path = `${ZONE}/rulesets`
    expect(
      authorize(
        oauth('account-rulesets.read'),
        { method: 'GET', path, template: '/zones/{zone_id}/rulesets' },
        requestAccess('GET', path, { permissions: SPEC_READ })
      )
    ).toMatchObject({ kind: 'missing', scope: undefined })
  })

  it('keeps x-forge-oauth-scopes and permissions for account rulesets and other endpoints', () => {
    const account = `${ACCOUNT}/rulesets/phases/http_request_firewall_custom/entrypoint`
    expect(requestAccess('GET', account, SPEC_ACCESS)).toBe(SPEC_ACCESS)
    const dns = { permissions: ['DNS Read'], scopes: ['dns.read'] }
    expect(requestAccess('GET', `${ZONE}/dns_records`, dns)).toBe(dns)
    expect(requestAccess('GET', `${ZONE}/dns_records`, undefined)).toBeUndefined()
  })

  it('names only permissions that have a catalog scope', () => {
    for (const product of new Set([
      ...ZONE_RULESET_PERMISSIONS,
      ...[...ZONE_PHASE_PERMISSIONS.values()].flat()
    ])) {
      const options = authorize(
        oauth(),
        { method: 'GET', path: `${ZONE}/rulesets`, template: '/zones/{zone_id}/rulesets' },
        { permissions: [`${product} Read`] }
      )
      expect(options.kind, product).toBe('missing')
      if (options.kind === 'missing') {
        expect(options.options.every(isCatalogScope), product).toBe(true)
      }
    }
  })
})

describe('authorize for a Cache Rules request', () => {
  const request = (method: string) => ({
    method,
    path: CACHE_RULES,
    template: ENTRYPOINT_TEMPLATE
  })

  it('asks for the Cache Settings scope, not Account Rulesets', () => {
    expect(
      authorize(
        oauth(),
        request('GET'),
        requestAccess('GET', CACHE_RULES, { permissions: SPEC_READ })
      )
    ).toEqual({
      kind: 'missing',
      options: ['cache-settings.read', 'cache-settings.write'],
      scope: 'cache-settings.read'
    })
    expect(
      authorize(
        oauth(),
        request('PUT'),
        requestAccess('PUT', CACHE_RULES, { permissions: SPEC_WRITE })
      )
    ).toMatchObject({ kind: 'missing', scope: 'cache-settings.write' })
  })

  it('does not count Account Rulesets as granted', () => {
    const connection = oauth('account-rulesets.read', 'account-rulesets.write')

    expect(
      authorize(
        connection,
        request('GET'),
        requestAccess('GET', CACHE_RULES, { permissions: SPEC_READ })
      )
    ).toMatchObject({ kind: 'missing', scope: 'cache-settings.read' })
  })

  it('counts the Cache Settings scope as granted', () => {
    expect(
      authorize(
        oauth('cache-settings.read'),
        request('GET'),
        requestAccess('GET', CACHE_RULES, { permissions: SPEC_READ })
      )
    ).toEqual({ kind: 'granted', held: ['cache-settings.read'] })
  })
})

describe('authorize for a WAF request', () => {
  const path = `${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`
  const request = (method: string) => ({
    method,
    path,
    template: ENTRYPOINT_TEMPLATE,
    askFor: permissionsToAskFor(method, path)
  })

  it('asks for Zone WAF, not Account WAF, though both grant it', () => {
    expect(
      authorize(oauth(), request('GET'), requestAccess('GET', path, { permissions: SPEC_READ }))
    ).toMatchObject({ kind: 'missing', scope: 'zone-waf.read' })
    expect(
      authorize(oauth(), request('PUT'), requestAccess('PUT', path, { permissions: SPEC_WRITE }))
    ).toMatchObject({ kind: 'missing', scope: 'zone-waf.write' })
  })

  it('counts Account WAF as granted', () => {
    expect(
      authorize(
        oauth('account-waf.read'),
        request('GET'),
        requestAccess('GET', path, { permissions: SPEC_READ })
      )
    ).toEqual({ kind: 'granted', held: ['account-waf.read'] })
  })
})

describe('permissionsToAskFor', () => {
  it('names the phase’s own product', () => {
    expect(
      permissionsToAskFor('GET', `${ZONE}/rulesets/phases/http_custom_errors/entrypoint`)
    ).toEqual(['Custom Errors Read', 'Custom Errors Write'])
  })

  it('names nothing off a mapped zone phase entry point', () => {
    expect(permissionsToAskFor('GET', `${ZONE}/rulesets`)).toBeUndefined()
    expect(
      permissionsToAskFor('GET', `${ACCOUNT}/rulesets/phases/http_ratelimit/entrypoint`)
    ).toBeUndefined()
  })
})
