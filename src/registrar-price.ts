import { z } from 'zod'
import type {
  DomainAutoRenewEnable,
  DomainRegistrationCreate,
  DomainTransferCreate
} from './policy-guards'
import { rateLimitHint } from './rate-limit'

const DECIMAL_COST = /^\d+(?:\.\d+)?$/
const PRECHECK_TIMEOUT_MS = 10_000
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

const NumericCost = z
  .union([z.string().regex(DECIMAL_COST), z.number().finite().nonnegative()])
  .transform((value) => (typeof value === 'number' ? value : Number(value)))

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
  pricing: z.unknown().optional()
})

const DomainCheckResponse = z.object({
  success: z.literal(true),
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
  pricing: z.unknown().optional()
})

const TransferCheckResponse = z.object({
  success: z.literal(true),
  result: z.object({
    domains: z.record(z.string(), TransferCheckItem)
  })
})

const RegistrationDetailResponse = z.object({
  success: z.literal(true),
  result: z.object({
    domain_name: z.string().min(1),
    auto_renew: z.boolean().optional(),
    expires_at: z.string().nullable().optional(),
    status: z.string().optional()
  })
})

const CloudflareErrorBody = z
  .object({
    success: z.boolean().optional(),
    errors: z.array(z.object({ code: z.number().optional(), message: z.string().optional() }))
  })
  .passthrough()

type AuthFailureBody = z.infer<typeof CloudflareErrorBody> | undefined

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
      readonly body: AuthFailureBody
    }
  | {
      readonly kind: 'rate_limited'
      readonly message: string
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
      readonly body: AuthFailureBody
    }
  | {
      readonly kind: 'rate_limited'
      readonly message: string
    }
  | { readonly kind: 'unknown' }

export type DomainAutoRenewQuote =
  | {
      readonly kind: 'found'
      readonly expiresAt: string | null
      readonly currentAutoRenew?: boolean
    }
  | { readonly kind: 'not_found' }
  | {
      readonly kind: 'auth_failed'
      readonly status: 401 | 403
      readonly body: AuthFailureBody
    }
  | {
      readonly kind: 'rate_limited'
      readonly message: string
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

async function readAuthFailureBody(response: Response): Promise<AuthFailureBody> {
  try {
    const parsed = CloudflareErrorBody.safeParse(await response.json())
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function precheckRateLimitMessage(endpoint: string, headers: Headers): string {
  const hint = rateLimitHint(429, headers)
  return hint
    ? `Could not verify pricing for this request because ${endpoint} returned HTTP 429. ${hint}`
    : `Could not verify pricing for this request because ${endpoint} returned HTTP 429 (rate limited). Wait before retrying.`
}

export function registrationQuoteFromCheck(
  domainName: string,
  payload: unknown
): Extract<DomainRegistrationQuote, { readonly kind: 'priced' | 'unregistrable' | 'unknown' }> {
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
  const pricing = RegistrationPricing.safeParse(item.pricing)
  if (!pricing.success) {
    return { kind: 'unknown' }
  }
  return {
    kind: 'priced',
    currency: pricing.data.currency,
    registrationCost: pricing.data.registration_cost,
    renewalCost: pricing.data.renewal_cost
  }
}

export function transferQuoteFromCheck(
  domainName: string,
  payload: unknown
): Extract<DomainTransferQuote, { readonly kind: 'priced' | 'untransferable' | 'unknown' }> {
  const parsed = TransferCheckResponse.safeParse(payload)
  if (!parsed.success) {
    return { kind: 'unknown' }
  }
  const target = domainName.toLowerCase()
  const match = Object.entries(parsed.data.result.domains).find(([key, item]) => {
    const keyLower = key.toLowerCase()
    const nameLower = item.name?.toLowerCase()
    if (nameLower !== undefined && nameLower !== keyLower) {
      return false
    }
    return keyLower === target
  })
  if (!match) {
    return { kind: 'unknown' }
  }
  const entry = match[1]
  if (!entry.transferable) {
    return {
      kind: 'untransferable',
      reasons: entry.reasons.map((reason) => reason.code)
    }
  }
  const pricing = TransferPricing.safeParse(entry.pricing)
  if (!pricing.success) {
    return { kind: 'unknown' }
  }
  return {
    kind: 'priced',
    currency: pricing.data.currency,
    transferCost: pricing.data.transfer_cost,
    renewalCost: pricing.data.renewal_cost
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
      body: JSON.stringify({ domains: [charge.domainName] }),
      signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS)
    })
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'auth_failed',
        status: response.status,
        body: await readAuthFailureBody(response)
      }
    }
    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        message: precheckRateLimitMessage('POST /registrar/domain-check', response.headers)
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
      }),
      signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS)
    })
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'auth_failed',
        status: response.status,
        body: await readAuthFailureBody(response)
      }
    }
    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        message: precheckRateLimitMessage('POST /registrar/domain-transfer-check', response.headers)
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
      },
      signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS)
    })
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'auth_failed',
        status: response.status,
        body: await readAuthFailureBody(response)
      }
    }
    if (response.status === 404) {
      return { kind: 'not_found' }
    }
    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        message: precheckRateLimitMessage(
          `GET /registrar/registrations/${charge.domainName}`,
          response.headers
        )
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
      ...(parsed.data.result.auto_renew !== undefined && {
        currentAutoRenew: parsed.data.result.auto_renew
      })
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
      ? 'Term: extension minimum (1 year for most extensions; 2+ years for extensions such as .ai).'
      : `Term: ${charge.years} ${charge.years === 1 ? 'year' : 'years'}.`
  const autoRenewLine = charge.autoRenew
    ? 'Auto-renew: enabled (authorizes Cloudflare to charge the default payment method up to 30 days before expiry).'
    : 'Auto-renew: disabled.'
  const privacyLine = `WHOIS privacy: ${charge.privacyMode}.`
  const contactsLine = charge.hasCustomContacts
    ? 'Registrant contact: custom contact details provided in this request.'
    : 'Registrant contact: account default address book entry.'
  const detailLines = [termLine, autoRenewLine, privacyLine, contactsLine]
  if (charge.hasContactExtensions) {
    detailLines.push('Contact extensions: registry-specific fields provided in this request.')
  }
  if (charge.acknowledgementKeys.length > 0) {
    detailLines.push(`Acknowledgements included: ${charge.acknowledgementKeys.join(', ')}.`)
  }

  if (quote.kind === 'unknown') {
    return [
      ...detailLines,
      'Price: Cloudflare did not return a price for this domain, so it is unknown. Check the price in the dashboard before you confirm.'
    ].join('\n')
  }

  const priceLines: Array<string> = []
  if (charge.years === 1) {
    priceLines.push(
      `Registration price: ${formatMoney(quote.registrationCost, quote.currency)} (1st year).`
    )
  } else if (charge.years !== undefined && charge.years > 1) {
    priceLines.push(
      `1st-year registration rate: ${formatMoney(quote.registrationCost, quote.currency)}. Cloudflare's availability check returns 1-year rates only; verify the exact ${charge.years}-year total in the dashboard before confirming.`
    )
  } else {
    priceLines.push(
      `1st-year registration rate: ${formatMoney(quote.registrationCost, quote.currency)}. Total charged depends on the extension's minimum registration term.`
    )
  }
  priceLines.push(`Renewal price: ${formatMoney(quote.renewalCost, quote.currency)}/year.`)

  return [...detailLines, ...priceLines].join('\n')
}

export function describeTransferMessage(
  charge: DomainTransferCreate,
  quote: Extract<DomainTransferQuote, { readonly kind: 'priced' | 'unknown' }>
): string {
  const isZeroFee = quote.kind === 'priced' && quote.transferCost === 0
  const lead = isZeroFee
    ? `Transfer domain "${charge.domainName}" to Cloudflare account ${charge.accountId}? Transfers typically take 1-10 days and are non-reversible once completed.`
    : `Transfer domain "${charge.domainName}" to Cloudflare account ${charge.accountId}? This is a non-refundable purchase billed to the account's default payment method upon successful transfer completion (transfers typically take 1-10 days and typically extend expiration by 1 year).`
  const autoRenewLine =
    charge.autoRenew === undefined
      ? 'Auto-renew: API default (disabled unless specified).'
      : charge.autoRenew
        ? 'Auto-renew: enabled (authorizes Cloudflare to charge the default payment method up to 30 days before expiry).'
        : 'Auto-renew: disabled.'
  const lines = [autoRenewLine]
  if (charge.privacyMode !== undefined) {
    lines.push(`WHOIS privacy: ${charge.privacyMode}.`)
  }
  if (charge.hasCustomContacts) {
    lines.push('Registrant contact: custom contact details provided in this request.')
  }
  if (charge.hasContactExtensions) {
    lines.push('Contact extensions: registry-specific fields provided in this request.')
  }
  if (quote.kind === 'unknown') {
    lines.push(
      'Price: Cloudflare did not return a transfer price for this domain, so it is unknown. Check the price in the dashboard before you confirm.'
    )
  } else if (quote.transferCost === 0) {
    lines.push(
      `Transfer price: ${formatMoney(0, quote.currency)} (no transfer fee for this extension).`,
      `Renewal price: ${formatMoney(quote.renewalCost, quote.currency)}/year.`
    )
  } else {
    lines.push(
      `Transfer price: ${formatMoney(quote.transferCost, quote.currency)}.`,
      `Renewal price: ${formatMoney(quote.renewalCost, quote.currency)}/year.`
    )
  }
  return `${lead}\n\n${lines.join('\n')}`
}

export function describeAutoRenewDetails(
  quote: Extract<DomainAutoRenewQuote, { readonly kind: 'found' | 'unknown' }>,
  nowMs: number = Date.now()
): string {
  const lines: Array<string> = []
  if (quote.kind === 'unknown') {
    lines.push('Current expiration date could not be retrieved.')
  } else {
    if (quote.expiresAt) {
      const date = quote.expiresAt.slice(0, 10)
      lines.push(`Current expiration: ${date}.`)
      const expiresMs = Date.parse(quote.expiresAt)
      if (Number.isFinite(expiresMs) && expiresMs - nowMs <= THIRTY_DAYS_MS) {
        lines.push(
          'Warning: this domain expires within 30 days, so enabling auto-renew may charge the default payment method promptly.'
        )
      }
    }
    if (quote.currentAutoRenew === true) {
      lines.push('Note: automatic renewal is already enabled on this registration.')
    }
  }
  lines.push('Renewal price is not shown here and may change over time based on registry pricing.')
  return lines.join('\n')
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

export function domainNotFoundHint(charge: DomainAutoRenewEnable): string {
  return `Domain "${charge.domainName}" was not found in Cloudflare account ${charge.accountId}, so the request was not sent.`
}
