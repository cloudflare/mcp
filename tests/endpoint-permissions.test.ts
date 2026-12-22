import { describe, expect, it } from 'vitest'
import { authorize } from '../src/api-permissions'
import { endpointPermissions } from '../src/endpoint-permissions'

const ACCOUNT = '/accounts/00000000000000000000000000000001'
const ZONE = '/zones/023e105f4ecef8ad9ca31a8372d0c353'
const POLICIES = `${ACCOUNT}/billing/spend-policies`
const CACHE_RULES = `${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`

describe('endpointPermissions', () => {
  it('keeps what the spec lists', () => {
    expect(endpointPermissions('GET', `${ZONE}/dns_records`, ['DNS Read', 'DNS Write'])).toEqual({
      permissions: ['DNS Read', 'DNS Write'],
      askFor: undefined
    })
  })

  it('fills in the Spend Policies permissions where the spec lists none', () => {
    expect(endpointPermissions('POST', POLICIES, undefined)).toEqual({
      permissions: ['Billing Write'],
      askFor: undefined
    })
    expect(endpointPermissions('GET', `${POLICIES}/activity`, undefined).permissions).toEqual([
      'Billing Read',
      'Billing Write'
    ])
  })

  it('prefers the spec’s permissions for Spend Policies once it lists them', () => {
    expect(endpointPermissions('GET', POLICIES, ['Billing Read']).permissions).toEqual([
      'Billing Read'
    ])
  })

  it('applies the zone Rulesets correction', () => {
    expect(endpointPermissions('GET', CACHE_RULES, ['Account Rulesets Read'])).toEqual({
      permissions: ['Cache Settings Read', 'Cache Settings Write'],
      askFor: ['Cache Settings Read', 'Cache Settings Write']
    })
  })

  it('drops D1 Metadata Read from D1’s SQL endpoints, which refuse it with 7403', () => {
    const listed = ['D1 Metadata Read', 'AI Search Index Engine', 'D1 Read', 'D1 Write']
    const database = `${ACCOUNT}/d1/database/f4b2c1d0-0000-4000-8000-000000000001`
    for (const endpoint of ['raw', 'query']) {
      expect(endpointPermissions('POST', `${database}/${endpoint}`, listed).permissions).toEqual([
        'AI Search Index Engine',
        'D1 Read',
        'D1 Write'
      ])
    }
    // Metadata Read still reads the database itself.
    expect(endpointPermissions('GET', database, listed).permissions).toEqual(listed)
    expect(endpointPermissions('POST', `${database}/raw`, undefined).permissions).toBeUndefined()
  })

  it('fills in D1 Write for D1 database export and import where the spec lists none', () => {
    const database = `${ACCOUNT}/d1/database/f4b2c1d0-0000-4000-8000-000000000001`

    for (const endpoint of ['export', 'import']) {
      const permissions = endpointPermissions('POST', `${database}/${endpoint}`, undefined)
      expect(permissions).toEqual({
        permissions: ['D1 Write'],
        askFor: undefined
      })

      // An OAuth connection without D1 Write is challenged for that scope.
      expect(
        authorize(
          { kind: 'oauth', scopes: ['user:read', 'account:read'] },
          { method: 'POST', path: `${database}/${endpoint}` },
          permissions.permissions
        )
      ).toMatchObject({ kind: 'missing', scope: 'd1.write' })
    }

    // A GET, a longer path and a lookalike name stay unlisted.
    for (const [method, endpoint] of [
      ['GET', 'export'],
      ['POST', 'export/more'],
      ['POST', 'exports']
    ]) {
      expect(
        endpointPermissions(method, `${database}/${endpoint}`, undefined).permissions
      ).toBeUndefined()
    }

    // The spec's permissions win once it lists them.
    expect(endpointPermissions('POST', `${database}/export`, ['D1 Read']).permissions).toEqual([
      'D1 Read'
    ])
  })

  it('leaves an endpoint without permissions unlisted', () => {
    expect(endpointPermissions('GET', `${ACCOUNT}/billing/bad-debt`, undefined)).toEqual({
      permissions: undefined,
      askFor: undefined
    })
    expect(endpointPermissions('GET', CACHE_RULES, undefined).permissions).toBeUndefined()
  })
})
