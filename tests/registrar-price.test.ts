import { describe, expect, it } from 'vitest'
import {
  describeAutoRenewDetails,
  describeRegistrationPrice,
  describeTransferMessage,
  domainNotFoundHint,
  registrationAcknowledgementDescriptions,
  registrationQuoteFromCheck,
  transferQuoteFromCheck,
  unregistrableHint,
  untransferableHint
} from '../src/registrar-price'
import type {
  DomainAutoRenewEnable,
  DomainRegistrationCreate,
  DomainTransferCreate
} from '../src/policy-guards'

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
    acknowledgementKeys: [],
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

function autoRenewCharge(overrides: Partial<DomainAutoRenewEnable> = {}): DomainAutoRenewEnable {
  return {
    kind: 'domain_auto_renew',
    accountId: ACCOUNT_ID,
    domainName: 'example.com',
    autoRenew: true,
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

  it('rejects empty or whitespace cost strings instead of treating them as zero', () => {
    expect(
      registrationQuoteFromCheck('example.com', {
        success: true,
        result: {
          domains: [
            {
              name: 'example.com',
              registrable: true,
              tier: 'standard',
              pricing: { currency: 'USD', registration_cost: '', renewal_cost: '10.44' }
            }
          ]
        }
      })
    ).toEqual({ kind: 'unknown' })
    expect(
      registrationQuoteFromCheck('example.com', {
        success: true,
        result: {
          domains: [
            {
              name: 'example.com',
              registrable: true,
              tier: 'standard',
              pricing: { currency: 'USD', registration_cost: '   ', renewal_cost: '10.44' }
            }
          ]
        }
      })
    ).toEqual({ kind: 'unknown' })
  })

  it('rejects envelopes where success is false', () => {
    expect(
      registrationQuoteFromCheck('example.com', {
        success: false,
        errors: [{ message: 'failed' }],
        result: {
          domains: [
            {
              name: 'example.com',
              registrable: true,
              pricing: { currency: 'USD', registration_cost: '10.44', renewal_cost: '10.44' }
            }
          ]
        }
      })
    ).toEqual({ kind: 'unknown' })
  })

  it('keeps unregistrable domains ineligible even if pricing is malformed', () => {
    const quote = registrationQuoteFromCheck('taken.com', {
      success: true,
      result: {
        domains: [
          {
            name: 'taken.com',
            registrable: false,
            reason: 'domain_unavailable',
            pricing: {}
          }
        ]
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
    expect(
      registrationQuoteFromCheck('example.com', { success: true, result: { domains: [] } })
    ).toEqual({ kind: 'unknown' })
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

  it('rejects empty transfer_cost strings and mismatched key/name pairs', () => {
    expect(
      transferQuoteFromCheck('example.com', {
        success: true,
        result: {
          domains: {
            'example.com': {
              name: 'example.com',
              transferable: true,
              reasons: [],
              pricing: { currency: 'USD', transfer_cost: '', renewal_cost: '10.44' }
            }
          }
        }
      })
    ).toEqual({ kind: 'unknown' })

    expect(
      transferQuoteFromCheck('example.com', {
        success: true,
        result: {
          domains: {
            'example.com': {
              name: 'other.com',
              transferable: true,
              reasons: [],
              pricing: { currency: 'USD', transfer_cost: '10.44', renewal_cost: '10.44' }
            }
          }
        }
      })
    ).toEqual({ kind: 'unknown' })
  })

  it('keeps untransferable domains ineligible even if pricing is malformed', () => {
    const quote = transferQuoteFromCheck('locked.com', {
      success: true,
      result: {
        domains: {
          'locked.com': {
            name: 'locked.com',
            transferable: false,
            reasons: [{ code: 'domain_locked' }, { code: 'dnssec_enabled' }],
            pricing: { currency: '' }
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
  it('formats omitted-year, 1-year, and exact multi-year registration totals and keeps default fields concise', () => {
    const omittedYears = describeRegistrationPrice(registrationCharge(), {
      kind: 'priced',
      currency: 'USD',
      registrationCost: 10.44,
      renewalCost: 10.44
    })
    expect(omittedYears).toContain('Term: extension minimum')
    expect(omittedYears).toContain('1st-year registration rate: $10.44.')
    expect(omittedYears).toContain(
      "Total charged depends on the extension's minimum registration term."
    )
    expect(omittedYears).toContain('Renewal price: $10.44/year.')
    expect(omittedYears).not.toContain('WHOIS privacy:')
    expect(omittedYears).not.toContain('Auto-renew:')
    expect(omittedYears).not.toContain('Registrant contact:')

    const oneYear = describeRegistrationPrice(registrationCharge({ years: 1 }), {
      kind: 'priced',
      currency: 'USD',
      registrationCost: 10.44,
      renewalCost: 10.44
    })
    expect(oneYear).toContain('Term: 1 year.')
    expect(oneYear).toContain('Total price: $10.44.')
    expect(oneYear).toContain('Renewal price: $10.44/year.')

    const threeYears = describeRegistrationPrice(
      registrationCharge({
        years: 3,
        autoRenew: true,
        privacyMode: 'off'
      }),
      {
        kind: 'priced',
        currency: 'USD',
        registrationCost: 10,
        renewalCost: 12.5
      }
    )
    expect(threeYears).toContain('Term: 3 years.')
    expect(threeYears).toContain('Total price: $35.00 ($10.00 1st year + 2 × $12.50/year).')
    expect(threeYears).toContain('Renewal price: $12.50/year.')
    expect(threeYears).toContain('Auto-renew: enabled')
    expect(threeYears).toContain('WHOIS privacy: off (registrant details may be publicly exposed')
  })

  it('uses distinct wording for zero-fee vs paid transfers and never leaks auth codes', () => {
    const free = describeTransferMessage(
      transferCharge({ authCode: 'c2VjcmV0LWVwcA==', autoRenew: true, privacyMode: 'off' }),
      { kind: 'priced', currency: 'USD', transferCost: 0, renewalCost: 5.5 }
    )
    expect(free).toContain('non-reversible once completed')
    expect(free).not.toContain('non-refundable purchase')
    expect(free).toContain('Transfer price: $0.00 (no transfer fee for this extension).')
    expect(free).toContain('Renewal price: $5.50/year.')
    expect(free).toContain('Auto-renew: enabled')
    expect(free).toContain('WHOIS privacy: off')
    expect(free).not.toContain('c2VjcmV0LWVwcA==')

    const paid = describeTransferMessage(transferCharge({ autoRenew: undefined }), {
      kind: 'priced',
      currency: 'USD',
      transferCost: 10.44,
      renewalCost: 10.44
    })
    expect(paid).toContain('non-refundable purchase')
    expect(paid).toContain('Transfer price: $10.44.')
    expect(paid).not.toContain('Auto-renew:')
    expect(paid).not.toContain('WHOIS privacy:')
  })

  it('includes dashboard link for dashboard-only registration reasons and formats not-found hint', () => {
    const hint = unregistrableHint(registrationCharge(), 'extension_not_supported_via_api')
    expect(hint).toContain('extension_not_supported_via_api')
    expect(hint).toContain(`https://dash.cloudflare.com/${ACCOUNT_ID}/domains/registrations`)

    const transferHint = untransferableHint(transferCharge(), ['domain_locked', 'zone_not_found'])
    expect(transferHint).toContain('domain_locked, zone_not_found')

    expect(domainNotFoundHint(autoRenewCharge())).toContain('was not found')
  })

  it('discloses missing expiration, near-term expiry warning, and already-enabled auto-renew', () => {
    const nowMs = Date.parse('2026-05-01T00:00:00Z')
    const nearExpiry = describeAutoRenewDetails(
      { kind: 'found', expiresAt: '2026-05-12T00:00:00Z', currentAutoRenew: true },
      nowMs
    )
    expect(nearExpiry).toContain('Current expiration: 2026-05-12.')
    expect(nearExpiry).toContain('expires within 30 days')
    expect(nearExpiry).toContain('already enabled')
    expect(nearExpiry).toContain('Renewal price is not shown here')

    const unknown = describeAutoRenewDetails({ kind: 'unknown' }, nowMs)
    expect(unknown).toContain('Current expiration date could not be retrieved.')
    expect(unknown).toContain('Renewal price is not shown here')
  })

  it('renders extension schema acknowledgement descriptions with key fallback', () => {
    const descriptions = registrationAcknowledgementDescriptions({
      success: true,
      result: {
        registration_schema: {
          properties: {
            acknowledgements: {
              properties: {
                https_only: {
                  description: 'I acknowledge that .new domains require HTTPS.'
                }
              }
            }
          }
        }
      }
    })
    expect(descriptions.get('https_only')).toBe('I acknowledge that .new domains require HTTPS.')

    const reg = describeRegistrationPrice(
      registrationCharge({
        domainName: 'launch.new',
        acknowledgementKeys: ['https_only', 'custom_ack']
      }),
      { kind: 'unknown' },
      descriptions
    )
    expect(reg).toContain(
      'Acknowledgement (https_only): I acknowledge that .new domains require HTTPS.'
    )
    expect(reg).toContain('Acknowledgement: custom_ack.')
  })
})
