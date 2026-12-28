import { describe, expect, it } from 'vitest'
import {
  describeAutoRenewDetails,
  describeRegistrationPrice,
  describeTransferPrice,
  registrationQuoteFromCheck,
  transferQuoteFromCheck,
  unregistrableHint,
  untransferableHint
} from '../src/registrar-price'
import type { DomainRegistrationCreate, DomainTransferCreate } from '../src/policy-guards'

const ACCOUNT_ID = '00000000000000000000000000000001'
const DIGEST = 'a'.repeat(64)

function registrationCharge(
  overrides: Partial<DomainRegistrationCreate> = {}
): DomainRegistrationCreate {
  return {
    kind: 'domain_registration',
    accountId: ACCOUNT_ID,
    domainName: 'example.com',
    autoRenew: false,
    privacyMode: 'redaction',
    digest: DIGEST,
    ...overrides
  }
}

function transferCharge(overrides: Partial<DomainTransferCreate> = {}): DomainTransferCreate {
  return {
    kind: 'domain_transfer',
    accountId: ACCOUNT_ID,
    domainName: 'example.com',
    autoRenew: false,
    digest: DIGEST,
    ...overrides
  }
}

describe('registrationQuoteFromCheck', () => {
  it('reads pricing for a standard registrable domain case-insensitively', () => {
    const quote = registrationQuoteFromCheck('example.com', {
      success: true,
      result: {
        domains: [
          {
            name: 'EXAMPLE.COM',
            registrable: true,
            tier: 'standard',
            pricing: { currency: 'USD', registration_cost: '10.44', renewal_cost: '10.44' }
          }
        ]
      }
    })
    expect(quote).toEqual({
      kind: 'priced',
      currency: 'USD',
      registrationCost: 10.44,
      renewalCost: 10.44
    })
  })

  it('marks non-registrable domains with their reason', () => {
    const quote = registrationQuoteFromCheck('taken.com', {
      success: true,
      result: {
        domains: [{ name: 'taken.com', registrable: false, reason: 'domain_unavailable' }]
      }
    })
    expect(quote).toEqual({ kind: 'unregistrable', reason: 'domain_unavailable' })
  })

  it('rejects premium domains even if registrable is true', () => {
    const quote = registrationQuoteFromCheck('ai.com', {
      success: true,
      result: {
        domains: [
          {
            name: 'ai.com',
            registrable: true,
            tier: 'premium',
            pricing: { currency: 'USD', registration_cost: '5000.00', renewal_cost: '10.44' }
          }
        ]
      }
    })
    expect(quote).toEqual({ kind: 'unregistrable', reason: 'domain_premium' })
  })

  it('returns unknown when payload is unreadable or omits the domain', () => {
    expect(registrationQuoteFromCheck('example.com', { result: { domains: [] } })).toEqual({
      kind: 'unknown'
    })
    expect(registrationQuoteFromCheck('example.com', null)).toEqual({ kind: 'unknown' })
  })
})

describe('transferQuoteFromCheck', () => {
  it('reads transfer pricing including zero-fee extensions', () => {
    const quote = transferQuoteFromCheck('example.co.uk', {
      success: true,
      result: {
        domains: {
          'example.co.uk': {
            name: 'example.co.uk',
            transferable: true,
            reasons: [],
            pricing: { currency: 'USD', transfer_cost: '0.00', renewal_cost: '5.50' }
          }
        }
      }
    })
    expect(quote).toEqual({
      kind: 'priced',
      currency: 'USD',
      transferCost: 0,
      renewalCost: 5.5
    })
  })

  it('returns untransferable with all reason codes', () => {
    const quote = transferQuoteFromCheck('locked.com', {
      success: true,
      result: {
        domains: {
          'locked.com': {
            name: 'locked.com',
            transferable: false,
            reasons: [{ code: 'domain_locked' }, { code: 'dnssec_enabled' }]
          }
        }
      }
    })
    expect(quote).toEqual({
      kind: 'untransferable',
      reasons: ['domain_locked', 'dnssec_enabled']
    })
  })
})

describe('price descriptions and hints', () => {
  it('formats 1-year and multi-year registration prices clearly', () => {
    const oneYear = describeRegistrationPrice(registrationCharge(), {
      kind: 'priced',
      currency: 'USD',
      registrationCost: 10.44,
      renewalCost: 10.44
    })
    expect(oneYear).toContain('Term: extension minimum')
    expect(oneYear).toContain('Auto-renew: disabled.')
    expect(oneYear).toContain('Registration price: $10.44 (1st year).')
    expect(oneYear).toContain('Renewal price: $10.44/year.')

    const threeYears = describeRegistrationPrice(
      registrationCharge({ years: 3, autoRenew: true, privacyMode: 'off' }),
      {
        kind: 'priced',
        currency: 'USD',
        registrationCost: 10,
        renewalCost: 12.5
      }
    )
    expect(threeYears).toContain('Term: 3 years.')
    expect(threeYears).toContain('Auto-renew: enabled')
    expect(threeYears).toContain('WHOIS privacy: off.')
    expect(threeYears).toContain(
      'Registration price: $10.00 first year + 2 additional years at $12.50/year = $35.00 estimated total.'
    )
  })

  it('formats zero-fee and paid transfer prices without exposing auth codes', () => {
    const free = describeTransferPrice(
      transferCharge({ authCode: 'c2VjcmV0LWVwcA==', autoRenew: true }),
      { kind: 'priced', currency: 'USD', transferCost: 0, renewalCost: 5.5 }
    )
    expect(free).toContain('Transfer price: $0.00 (no transfer fee for this extension).')
    expect(free).toContain('Renewal price: $5.50/year.')
    expect(free).not.toContain('c2VjcmV0LWVwcA==')
  })

  it('includes dashboard link for dashboard-only registration reasons', () => {
    const hint = unregistrableHint(registrationCharge(), 'extension_not_supported_via_api')
    expect(hint).toContain('extension_not_supported_via_api')
    expect(hint).toContain(`https://dash.cloudflare.com/${ACCOUNT_ID}/domains/registrations`)

    const transferHint = untransferableHint(transferCharge(), ['domain_locked', 'zone_not_found'])
    expect(transferHint).toContain('domain_locked, zone_not_found')
  })

  it('formats auto-renew expiration date when known', () => {
    expect(
      describeAutoRenewDetails({ kind: 'found', expiresAt: '2028-05-12T00:00:00Z' })
    ).toContain('Current expiration: 2028-05-12.')
    expect(describeAutoRenewDetails({ kind: 'unknown' })).not.toContain('Current expiration')
  })
})
