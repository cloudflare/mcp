import { describe, expect, it } from 'vitest'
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

  it('corrects only the stale write-only list for telemetry queries', () => {
    const base = `${ACCOUNT}/workers/observability/telemetry`
    const listed = ['Observability Write', 'Workers Observability Write']
    const query = `${base}/query`
    const corrected = endpointPermissions('POST', query, listed)
    expect(corrected.permissions).toHaveLength(5)
    expect(corrected.permissions).toEqual(
      expect.arrayContaining([
        ...listed,
        'Observability Read',
        'Workers Metadata Read-Only',
        'Workers Observability Read'
      ])
    )
    expect(corrected.askFor).toBeUndefined()
    expect(endpointPermissions('POST', `${base}/keys`, listed).permissions).toEqual(listed)
    expect(endpointPermissions('GET', query, listed).permissions).toEqual(listed)
    expect(endpointPermissions('POST', query, undefined).permissions).toBeUndefined()
    const updated = ['Workers Observability Read', 'Workers Observability Write']
    expect(endpointPermissions('POST', query, updated).permissions).toEqual(updated)
  })

  it('leaves an endpoint without permissions unlisted', () => {
    expect(endpointPermissions('GET', `${ACCOUNT}/billing/bad-debt`, undefined)).toEqual({
      permissions: undefined,
      askFor: undefined
    })
    expect(endpointPermissions('GET', CACHE_RULES, undefined).permissions).toBeUndefined()
  })
})
