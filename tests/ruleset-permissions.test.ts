import { describe, expect, it } from 'vitest'
import { authorize, isCatalogScope } from '../src/api-permissions'
import {
  ZONE_PHASE_PERMISSIONS,
  ZONE_RULESET_PERMISSIONS,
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
    ).toEqual(['Zone WAF Read', 'Zone WAF Write'])
  })

  it('replaces the spec’s permissions with the zone ones for other zone ruleset endpoints', () => {
    const permissions = requestPermissions('PUT', `${ZONE}/rulesets/abc`, SPEC_WRITE)

    expect(permissions).toEqual(expect.arrayContaining(['Cache Settings Write', 'Zone WAF Write']))
    expect(permissions).not.toContain('Account Rulesets Write')
    expect(permissions).not.toContain('Cache Settings Read')
  })

  it('includes the zone permissions no phase takes', () => {
    const permissions = requestPermissions('GET', `${ZONE}/rulesets`, SPEC_READ)

    expect(permissions).toEqual(
      expect.arrayContaining(['Custom Pages Read', 'Managed headers Read', 'Logs Read'])
    )
  })

  it('counts a zone scope no phase takes as granted on a zone ruleset list', () => {
    const path = `${ZONE}/rulesets`
    expect(
      authorize(
        oauth('custom-pages.read'),
        { method: 'GET', path, template: '/zones/{zone_id}/rulesets' },
        requestPermissions('GET', path, SPEC_READ)
      )
    ).toEqual({ kind: 'granted', held: ['custom-pages.read'] })
  })

  it('uses the zone permissions for a zone phase it has no permission for', () => {
    const permissions = requestPermissions(
      'GET',
      `${ZONE}/rulesets/phases/http_request_snippets/entrypoint`,
      SPEC_READ
    )

    expect(permissions).toEqual(expect.arrayContaining(['Cache Settings Read', 'Zone WAF Read']))
    expect(permissions).not.toContain('Account Rulesets Read')
  })

  it('asks for no account scope on a zone ruleset endpoint without a phase', () => {
    for (const [method, path, template, spec] of [
      ['GET', `${ZONE}/rulesets`, '/zones/{zone_id}/rulesets', SPEC_READ],
      ['PUT', `${ZONE}/rulesets/abc`, '/zones/{zone_id}/rulesets/{ruleset_id}', SPEC_WRITE]
    ] as const) {
      const authorization = authorize(
        oauth(),
        { method, path, template },
        requestPermissions(method, path, spec)
      )

      expect(authorization).toMatchObject({ kind: 'missing', scope: undefined })
      if (authorization.kind === 'missing') {
        expect(authorization.options).toContain(
          method === 'GET' ? 'cache-settings.read' : 'cache-settings.write'
        )
        expect(
          authorization.options.some((scope) => scope.startsWith('account-')),
          path
        ).toBe(false)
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

  it('does not count account scopes as granted on a zone ruleset list', () => {
    // So an empty list from such a connection is refused as unproven, with no step-up.
    const path = `${ZONE}/rulesets`
    expect(
      authorize(
        oauth('account-rulesets.read', 'account-waf.read'),
        { method: 'GET', path, template: '/zones/{zone_id}/rulesets' },
        requestPermissions('GET', path, SPEC_READ)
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
    for (const product of ZONE_RULESET_PERMISSIONS) {
      const options = authorize(
        oauth(),
        { method: 'GET', path: `${ZONE}/rulesets`, template: '/zones/{zone_id}/rulesets' },
        [`${product} Read`]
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
      authorize(oauth(), request('GET'), requestPermissions('GET', CACHE_RULES, SPEC_READ))
    ).toEqual({
      kind: 'missing',
      options: ['cache-settings.read', 'cache-settings.write'],
      scope: 'cache-settings.read'
    })
    expect(
      authorize(oauth(), request('PUT'), requestPermissions('PUT', CACHE_RULES, SPEC_WRITE))
    ).toMatchObject({ kind: 'missing', scope: 'cache-settings.write' })
  })

  it('does not count Account Rulesets as granted', () => {
    const connection = oauth('account-rulesets.read', 'account-rulesets.write')

    expect(
      authorize(connection, request('GET'), requestPermissions('GET', CACHE_RULES, SPEC_READ))
    ).toMatchObject({ kind: 'missing', scope: 'cache-settings.read' })
  })

  it('counts the Cache Settings scope as granted', () => {
    expect(
      authorize(
        oauth('cache-settings.read'),
        request('GET'),
        requestPermissions('GET', CACHE_RULES, SPEC_READ)
      )
    ).toEqual({ kind: 'granted', held: ['cache-settings.read'] })
  })
})
