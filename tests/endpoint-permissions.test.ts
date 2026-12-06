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

  it('leaves an endpoint without permissions unlisted', () => {
    expect(endpointPermissions('GET', `${ACCOUNT}/billing/bad-debt`, undefined)).toEqual({
      permissions: undefined,
      askFor: undefined
    })
    expect(endpointPermissions('GET', CACHE_RULES, undefined).permissions).toBeUndefined()
  })
})
