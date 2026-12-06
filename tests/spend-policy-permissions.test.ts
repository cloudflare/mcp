import { describe, expect, it } from 'vitest'
import { authorize, explainRefusal, isCatalogScope } from '../src/api-permissions'
import { spendPolicyPermissions } from '../src/spend-policy-permissions'

const oauth = (...scopes: string[]) => ({ kind: 'oauth' as const, scopes })

const POLICIES = '/accounts/00000000000000000000000000000001/billing/spend-policies'
const POLICY = `${POLICIES}/3fa85f64-5717-4562-b3fc-2c963f66afa6`

describe('spendPolicyPermissions', () => {
  it('accepts Billing Read or Billing Write for reads', () => {
    for (const path of [POLICIES, `${POLICIES}/activity`, POLICY, `${POLICY}/audit`]) {
      expect(spendPolicyPermissions('GET', path)).toEqual(['Billing Read', 'Billing Write'])
    }
    expect(spendPolicyPermissions('head', `${POLICIES}/`)).toEqual([
      'Billing Read',
      'Billing Write'
    ])
  })

  it('accepts only Billing Write for writes', () => {
    expect(spendPolicyPermissions('POST', POLICIES)).toEqual(['Billing Write'])
    expect(spendPolicyPermissions('PUT', POLICY)).toEqual(['Billing Write'])
    expect(spendPolicyPermissions('delete', POLICY)).toEqual(['Billing Write'])
  })

  it('leaves other paths alone', () => {
    expect(spendPolicyPermissions('GET', '/accounts/abc/billing/profile')).toBeUndefined()
    expect(spendPolicyPermissions('GET', '/accounts/abc/billing/spend-policies-x')).toBeUndefined()
    expect(spendPolicyPermissions('GET', `${POLICY}/audit/more`)).toBeUndefined()
    expect(spendPolicyPermissions('GET', '/user/billing/spend-policies')).toBeUndefined()
  })

  it('names only permissions that have an OAuth scope', () => {
    expect(isCatalogScope('billing:read')).toBe(true)
    expect(isCatalogScope('billing:write')).toBe(true)
  })
})

describe('authorize for a Spend Policies request', () => {
  const decide = (method: string, path: string, connection: ReturnType<typeof oauth>) =>
    authorize(connection, { method, path }, spendPolicyPermissions(method, path))

  it('asks an OAuth connection for billing:write to create a policy', () => {
    expect(decide('POST', POLICIES, oauth('user:read', 'account:read'))).toEqual({
      kind: 'missing',
      options: ['billing:write'],
      scope: 'billing:write'
    })
  })

  it('asks for billing:read to list policies', () => {
    expect(decide('GET', POLICIES, oauth('user:read', 'account:read'))).toEqual({
      kind: 'missing',
      options: ['billing:read', 'billing:write'],
      scope: 'billing:read'
    })
  })

  it('asks for billing:write to delete with only billing:read', () => {
    expect(decide('DELETE', POLICY, oauth('billing:read'))).toMatchObject({
      kind: 'missing',
      scope: 'billing:write'
    })
  })

  it('counts billing:write as granted for reads and writes, so it never asks again', () => {
    expect(decide('POST', POLICIES, oauth('billing:write'))).toEqual({
      kind: 'granted',
      held: ['billing:write']
    })
    expect(decide('GET', POLICY, oauth('billing:write'))).toEqual({
      kind: 'granted',
      held: ['billing:write']
    })
  })

  it('tells a direct credential which permission to add', () => {
    const decision = authorize(
      { kind: 'direct' },
      { method: 'POST', path: POLICIES },
      spendPolicyPermissions('POST', POLICIES)
    )
    expect(explainRefusal(403, decision)).toBe(
      'This endpoint needs one of these permissions: Billing Write (`billing:write`). Add one to the token.'
    )
  })
})
