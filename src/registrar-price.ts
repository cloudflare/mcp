import { z } from 'zod'
import type {
  DomainAutoRenewEnable,
  DomainRegistrationCreate,
  DomainTransferCreate
} from './policy-guards'

const NumericCost = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num < 0) {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-negative finite number' })
    return z.NEVER
  }
  return num
})

const RegistrationPricing = z.object({
  currency: z.string().min(1),
  registration_cost: NumericCost,
  renewal_cost: NumericCost
})

const DomainCheckItem = z.object({
  name: z.string(),
  registrable: z.boolean(),
  tier: z.enum(['standard', 'premium']).optional(),
  reason: z.string().optional(),
  pricing: RegistrationPricing.optional()
})

const DomainCheckResponse = z.object({
  result: z.object({
    domains: z.array(DomainCheckItem)
  })
})

const TransferPricing = z.object({
  currency: z.string().min(1),
  transfer_cost: NumericCost,
  renewal_cost: NumericCost
})

const TransferCheckItem = z.object({
  name: z.string().optional(),
  transferable: z.boolean(),
  reasons: z.array(z.object({ code: z.string() })).default([]),
  pricing: TransferPricing.optional()
})

const TransferCheckResponse = z.object({
  result: z.object({
    domains: z.record(z.string(), TransferCheckItem)
  })
})

const RegistrationDetailResponse = z.object({
  result: z.object({
    domain_name: z.string().optional(),
    auto_renew: z.boolean().optional(),
    expires_at: z.string().nullable().optional(),
    status: z.string().optional()
  })
})

export type DomainRegistrationQuote =
  | {
      readonly kind: 'priced'
      readonly currency: string
      readonly registrationCost: number
      readonly renewalCost: number
    }
  | {
      readonly kind: 'unregistrable'
      readonly reason: string
    }
  | {
      readonly kind: 'auth_failed'
      readonly status: 401 | 403
      readonly body: unknown
    }
  | { readonly kind: 'unknown' }

export type DomainTransferQuote =
  | {
      readonly kind: 'priced'
      readonly currency: string
      readonly transferCost: number
      readonly renewalCost: number
    }
  | {
      readonly kind: 'untransferable'
      readonly reasons: ReadonlyArray<string>
    }
  | {
      readonly kind: 'auth_failed'
      readonly status: 401 | 403
      readonly body: unknown
    }
  | { readonly kind: 'unknown' }

export type DomainAutoRenewQuote =
  | {
      readonly kind: 'found'
      readonly expiresAt: string | null
      readonly status?: string
    }
  | {
      readonly kind: 'auth_failed'
      readonly status: 401 | 403
      readonly body: unknown
    }
  | { readonly kind: 'unknown' }

function registrationReasonDetail(reason: string): string {
  switch (reason) {
    case 'domain_unavailable':
      return 'already registered, reserved, or unavailable for registration'
    case 'domain_premium':
      return 'premium priced, and premium registration is not supported via the API'
    case 'extension_not_supported_via_api':
      return 'on an extension not supported for programmatic API registration'
    case 'extension_not_supported':
      return 'on an extension not supported by Cloudflare Registrar'
    case 'extension_disallows_registration':
      return 'on an extension whose registry has paused new registrations'
    default:
      return reason
  }
}

const DASHBOARD_ONLY_REASONS = new Set(['domain_premium', 'extension_not_supported_via_api'])

function formatMoney(amount: number, currency: string): string {
  return currency === 'USD' ? `$${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`
}

const CloudflareErrorBody = z
  .object({
    success: z.boolean().optional(),
    errors: z.array(z.object({ code: z.number().optional(), message: z.string().optional() }))
  })
  .passthrough()

type AuthFailureBody = z.infer<typeof CloudflareErrorBody> | undefined

async function readAuthFailureBody(response: Response): Promise<AuthFailureBody> {
  try {
    const parsed = CloudflareErrorBody.safeParse(await response.json())
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function registrationQuoteFromCheck(
  domainName: string,
  payload: unknown
): Exclude<DomainRegistrationQuote, { readonly kind: 'auth_failed' }> {
  const parsed = DomainCheckResponse.safeParse(payload)
  if (!parsed.success) {
    return { kind: 'unknown' }
  }
  const target = domainName.toLowerCase()
  const item = parsed.data.result.domains.find((entry) => entry.name.toLowerCase() === target)
  if (!item) {
    return { kind: 'unknown' }
  }
  if (!item.registrable) {
    return { kind: 'unregistrable', reason: item.reason ?? 'domain_unavailable' }
  }
  if (item.tier === 'premium') {
    return { kind: 'unregistrable', reason: 'domain_premium' }
  }
  if (!item.pricing) {
    return { kind: 'unknown' }
  }
  return {
    kind: 'priced',
    currency: item.pricing.currency,
    registrationCost: item.pricing.registration_cost,
    renewalCost: item.pricing.renewal_cost
  }
}

export function transferQuoteFromCheck(
  domainName: string,
  payload: unknown
): Exclude<DomainTransferQuote, { readonly kind: 'auth_failed' }> {
  const parsed = TransferCheckResponse.safeParse(payload)
  if (!parsed.success) {
    return { kind: 'unknown' }
  }
  const target = domainName.toLowerCase()
  const entry = Object.entries(parsed.data.result.domains).find(
    ([key, item]) => key.toLowerCase() === target || item.name?.toLowerCase() === target
  )?.[1]
  if (!entry) {
    return { kind: 'unknown' }
  }
  if (!entry.transferable) {
    return {
      kind: 'untransferable',
      reasons: entry.reasons.map((reason) => reason.code)
    }
  }
  if (!entry.pricing) {
    return { kind: 'unknown' }
  }
  return {
    kind: 'priced',
    currency: entry.pricing.currency,
    transferCost: entry.pricing.transfer_cost,
    renewalCost: entry.pricing.renewal_cost
  }
}

export async function priceDomainRegistration(
  charge: DomainRegistrationCreate,
  apiBase: string,
  accessToken: string
): Promise<DomainRegistrationQuote> {
  try {
    const url = `${apiBase.replace(/\/$/, '')}/accounts/${charge.accountId}/registrar/domain-check`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ domains: [charge.domainName] })
    })
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'auth_failed',
        status: response.status,
        body: await readAuthFailureBody(response)
      }
    }
    if (!response.ok) {
      return { kind: 'unknown' }
    }
    return registrationQuoteFromCheck(charge.domainName, await response.json())
  } catch {
    return { kind: 'unknown' }
  }
}

export async function priceDomainTransfer(
  charge: DomainTransferCreate,
  apiBase: string,
  accessToken: string
): Promise<DomainTransferQuote> {
  try {
    const url = `${apiBase.replace(/\/$/, '')}/accounts/${charge.accountId}/registrar/domain-transfer-check`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        domains: [
          {
            domain_name: charge.domainName,
            ...(charge.authCode !== undefined && { auth_code: charge.authCode })
          }
        ]
      })
    })
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'auth_failed',
        status: response.status,
        body: await readAuthFailureBody(response)
      }
    }
    if (!response.ok) {
      return { kind: 'unknown' }
    }
    return transferQuoteFromCheck(charge.domainName, await response.json())
  } catch {
    return { kind: 'unknown' }
  }
}

export async function fetchDomainAutoRenewDetails(
  charge: DomainAutoRenewEnable,
  apiBase: string,
  accessToken: string
): Promise<DomainAutoRenewQuote> {
  try {
    const url = `${apiBase.replace(/\/$/, '')}/accounts/${charge.accountId}/registrar/registrations/${encodeURIComponent(charge.domainName)}`
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json'
      }
    })
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'auth_failed',
        status: response.status,
        body: await readAuthFailureBody(response)
      }
    }
    if (!response.ok) {
      return { kind: 'unknown' }
    }
    const parsed = RegistrationDetailResponse.safeParse(await response.json())
    if (!parsed.success) {
      return { kind: 'unknown' }
    }
    return {
      kind: 'found',
      expiresAt: parsed.data.result.expires_at ?? null,
      ...(parsed.data.result.status !== undefined && { status: parsed.data.result.status })
    }
  } catch {
    return { kind: 'unknown' }
  }
}

export function describeRegistrationPrice(
  charge: DomainRegistrationCreate,
  quote: Extract<DomainRegistrationQuote, { readonly kind: 'priced' | 'unknown' }>
): string {
  const termLine =
    charge.years === undefined
      ? 'Term: extension minimum (typically 1 year; some extensions such as .ai require 2 years).'
      : `Term: ${charge.years} ${charge.years === 1 ? 'year' : 'years'}.`
  const autoRenewLine = charge.autoRenew
    ? 'Auto-renew: enabled (authorizes Cloudflare to charge the default payment method up to 30 days before expiry).'
    : 'Auto-renew: disabled.'
  const privacyLine = `WHOIS privacy: ${charge.privacyMode}.`

  if (quote.kind === 'unknown') {
    return [
      termLine,
      autoRenewLine,
      privacyLine,
      'Price: Cloudflare did not return a price for this domain, so it is unknown. Check the price in the dashboard before you confirm.'
    ].join('\n')
  }

  const priceLines: Array<string> = []
  if (charge.years !== undefined && charge.years > 1) {
    const additionalYears = charge.years - 1
    const estimatedTotal = quote.registrationCost + additionalYears * quote.renewalCost
    priceLines.push(
      `Registration price: ${formatMoney(quote.registrationCost, quote.currency)} first year + ${additionalYears} additional ${additionalYears === 1 ? 'year' : 'years'} at ${formatMoney(quote.renewalCost, quote.currency)}/year = ${formatMoney(estimatedTotal, quote.currency)} estimated total.`
    )
  } else {
    priceLines.push(
      `Registration price: ${formatMoney(quote.registrationCost, quote.currency)} (1st year).`
    )
  }
  priceLines.push(`Renewal price: ${formatMoney(quote.renewalCost, quote.currency)}/year.`)

  return [termLine, autoRenewLine, privacyLine, ...priceLines].join('\n')
}

export function describeTransferPrice(
  charge: DomainTransferCreate,
  quote: Extract<DomainTransferQuote, { readonly kind: 'priced' | 'unknown' }>
): string {
  const autoRenewLine = charge.autoRenew
    ? 'Auto-renew: enabled (authorizes Cloudflare to charge the default payment method up to 30 days before expiry).'
    : 'Auto-renew: disabled.'
  const lines = [autoRenewLine]
  if (charge.privacyMode !== undefined) {
    lines.push(`WHOIS privacy: ${charge.privacyMode}.`)
  }
  if (quote.kind === 'unknown') {
    lines.push(
      'Price: Cloudflare did not return a transfer price for this domain, so it is unknown. Check the price in the dashboard before you confirm.'
    )
    return lines.join('\n')
  }
  if (quote.transferCost === 0) {
    lines.push(
      `Transfer price: ${formatMoney(0, quote.currency)} (no transfer fee for this extension).`
    )
  } else {
    lines.push(`Transfer price: ${formatMoney(quote.transferCost, quote.currency)}.`)
  }
  lines.push(`Renewal price: ${formatMoney(quote.renewalCost, quote.currency)}/year.`)
  return lines.join('\n')
}

export function describeAutoRenewDetails(
  quote: Extract<DomainAutoRenewQuote, { readonly kind: 'found' | 'unknown' }>
): string {
  if (quote.kind === 'found' && quote.expiresAt) {
    const date = quote.expiresAt.slice(0, 10)
    return `Current expiration: ${date}. Renewal pricing may change over time based on registry pricing.`
  }
  return 'Renewal pricing may change over time based on registry pricing.'
}

export function unregistrableHint(charge: DomainRegistrationCreate, reason: string): string {
  const detail = registrationReasonDetail(reason)
  const dashboardSuffix = DASHBOARD_ONLY_REASONS.has(reason)
    ? ` Register via https://dash.cloudflare.com/${charge.accountId}/domains/registrations instead.`
    : ''
  return `Domain "${charge.domainName}" cannot be registered via the API (${reason}: ${detail}), so the request was not sent.${dashboardSuffix}`
}

export function untransferableHint(
  charge: DomainTransferCreate,
  reasons: ReadonlyArray<string>
): string {
  const reasonText = reasons.length > 0 ? reasons.join(', ') : 'not eligible for transfer'
  return `Domain "${charge.domainName}" is not eligible for transfer (${reasonText}), so the request was not sent.`
}
