import { describe, expect, it } from 'vitest'
import { authorize, isCatalogScope } from '../src/api-permissions'
import {
  ZONE_PHASE_PERMISSIONS,
  ZONE_RULESET_PERMISSIONS,
  permissionsToAskFor,
  requestAccess,
  requestPermissions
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

describe('requestPermissions', () => {
  it('replaces the spec’s permissions with the phase’s for a zone entry point', () => {
    expect(requestPermissions('GET', CACHE_RULES, SPEC_READ)).toEqual([
      'Cache Settings Read',
      'Cache Settings Write'
    ])
    expect(requestPermissions('PUT', CACHE_RULES, SPEC_WRITE)).toEqual(['Cache Settings Write'])
  })

  it('covers the entry point’s versions', () => {
    expect(
      requestPermissions(
        'GET',
        `${ZONE}/rulesets/phases/http_ratelimit/entrypoint/versions/3`,
        SPEC_READ
      )
    ).toEqual(['Zone WAF Read', 'Zone WAF Write', 'Account WAF Read', 'Account WAF Write'])
  })

  it('accepts every permission that grants the phase', () => {
    const path = (phase: string) => `${ZONE}/rulesets/phases/${phase}/entrypoint`
    expect(requestPermissions('PUT', path('http_custom_errors'), SPEC_WRITE)).toEqual([
      'Custom Errors Write',
      'Custom Pages Write'
    ])
    expect(requestPermissions('PUT', path('http_request_transform'), SPEC_WRITE)).toEqual([
      'Zone Transform Rules Write',
      'Transform Rules Write'
    ])
    expect(requestPermissions('GET', path('http_request_snippets'), SPEC_READ)).toEqual([
      'Snippets Read',
      'Snippets Write'
    ])
  })

  it('replaces the spec’s permissions with the zone ones for other zone ruleset endpoints', () => {
    const permissions = requestPermissions('PUT', `${ZONE}/rulesets/abc`, SPEC_WRITE)

    expect(permissions).toEqual(expect.arrayContaining(['Cache Settings Write', 'Zone WAF Write']))
    expect(permissions).not.toContain('Account Rulesets Write')
    expect(permissions).not.toContain('Cache Settings Read')
  })

  it('accepts only permissions that grant the zone ruleset itself off a phase entry point', () => {
    const permissions = requestPermissions('GET', `${ZONE}/rulesets`, SPEC_READ)

    expect(permissions).toEqual(
      expect.arrayContaining(['Custom Pages Read', 'Managed headers Read', 'Account WAF Read'])
    )
    expect(permissions).not.toContain('Snippets Read')
    expect(permissions).not.toContain('Account Rulesets Read')
  })

  it('counts a zone scope no phase takes as granted on a zone ruleset list', () => {
    const path = `${ZONE}/rulesets`
    expect(
      authorize(
        oauth('custom-pages.read'),
        { method: 'GET', path, template: '/zones/{zone_id}/rulesets' },
        { permissions: requestPermissions('GET', path, SPEC_READ) }
      )
    ).toEqual({ kind: 'granted', held: ['custom-pages.read'] })
  })

  it('uses the zone permissions for a zone phase it has no permission for', () => {
    const permissions = requestPermissions(
      'GET',
      `${ZONE}/rulesets/phases/http_request_trust_and_safety/entrypoint`,
      SPEC_READ
    )

    expect(permissions).toEqual(expect.arrayContaining(['Cache Settings Read', 'Zone WAF Read']))
    expect(permissions).not.toContain('Account Rulesets Read')
  })

  it('asks for no scope, and not Account Rulesets, on a zone ruleset endpoint without a phase', () => {
    for (const [method, path, template, spec] of [
      ['GET', `${ZONE}/rulesets`, '/zones/{zone_id}/rulesets', SPEC_READ],
      ['PUT', `${ZONE}/rulesets/abc`, '/zones/{zone_id}/rulesets/{ruleset_id}', SPEC_WRITE]
    ] as const) {
      const authorization = authorize(
        oauth(),
        { method, path, template },
        { permissions: requestPermissions(method, path, spec) }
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
    expect(requestPermissions('head', `${CACHE_RULES}/`, SPEC_READ)).toEqual([
      'Cache Settings Read',
      'Cache Settings Write'
    ])
    expect(requestPermissions('put', CACHE_RULES, SPEC_WRITE)).toEqual(['Cache Settings Write'])
  })

  it('leaves a zone ruleset request the spec lists nothing for unlisted', () => {
    expect(requestPermissions('GET', CACHE_RULES, undefined)).toBeUndefined()
    expect(requestPermissions('GET', `${ZONE}/rulesets`, undefined)).toBeUndefined()
  })

  it('does not count Account Rulesets as granted on a zone ruleset list', () => {
    // So an empty list from such a connection is refused as unproven, with no step-up.
    const path = `${ZONE}/rulesets`
    expect(
      authorize(
        oauth('account-rulesets.read'),
        { method: 'GET', path, template: '/zones/{zone_id}/rulesets' },
        { permissions: requestPermissions('GET', path, SPEC_READ) }
      )
    ).toMatchObject({ kind: 'missing', scope: undefined })
  })

  it('keeps the spec’s permissions for account and other requests', () => {
    const account = `${ACCOUNT}/rulesets/phases/http_request_firewall_custom/entrypoint`
    expect(requestPermissions('GET', account, SPEC_READ)).toBe(SPEC_READ)
    expect(requestPermissions('GET', `${ZONE}/dns_records`, ['DNS Read'])).toEqual(['DNS Read'])
    expect(requestPermissions('GET', `${ZONE}/dns_records`, undefined)).toBeUndefined()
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

describe('requestAccess', () => {
  const SPEC_ACCESS = {
    permissions: SPEC_READ,
    scopes: ['cache-settings.read', 'account-rulesets.read', 'zone-waf.read']
  }

  it('replaces polluted x-forge-oauth-scopes on zone ruleset paths', () => {
    const overridden = requestAccess('GET', CACHE_RULES, SPEC_ACCESS)
    expect(overridden).toEqual({ permissions: ['Cache Settings Read', 'Cache Settings Write'] })
    expect(
      authorize(
        oauth('account-rulesets.read'),
        { method: 'GET', path: CACHE_RULES, template: ENTRYPOINT_TEMPLATE },
        overridden
      )
    ).toMatchObject({ kind: 'missing', scope: 'cache-settings.read' })
  })

  it('keeps x-forge-oauth-scopes for account rulesets and other endpoints', () => {
    const account = `${ACCOUNT}/rulesets/phases/http_request_firewall_custom/entrypoint`
    expect(requestAccess('GET', account, SPEC_ACCESS)).toBe(SPEC_ACCESS)
    const dns = { permissions: ['DNS Read'], scopes: ['dns.read'] }
    expect(requestAccess('GET', `${ZONE}/dns_records`, dns)).toBe(dns)
    expect(requestAccess('GET', CACHE_RULES, undefined)).toBeUndefined()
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
