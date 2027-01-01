import { z } from 'zod'
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  inputRequired,
  inputResponse
} from '@modelcontextprotocol/server'
import type { InputRequiredResult, ServerContext } from '@modelcontextprotocol/server'
import { env } from 'cloudflare:workers'
import {
  domainAutoRenewFromBody,
  domainRegistrationFromBody,
  domainTransferFromBody,
  subscriptionFromBody
} from './policy-guards'
import type { ConfirmableCharge, ConfirmedChargeKey } from './policy-guards'
import {
  describeAutoRenewDetails,
  describeRegistrationPrice,
  describeTransferMessage,
  domainNotFoundHint,
  fetchDomainAutoRenewDetails,
  fetchRegistrationAcknowledgementDescriptions,
  priceDomainRegistration,
  priceDomainTransfer,
  unregistrableHint,
  untransferableHint
} from './registrar-price'
import { describePrice, priceSubscription } from './subscription-price'

const SUBSCRIPTION_PREFIX = 'subscription:'
const DOMAIN_REGISTRATION_PREFIX = 'domain-registration:'
const DOMAIN_TRANSFER_PREFIX = 'domain-transfer:'
const DOMAIN_AUTO_RENEW_PREFIX = 'domain-auto-renew:'

const MAX_REPORTED_BODY = 16_384

const AccountIdShape = z.string().regex(/^[0-9a-f]{32}$/)
const DigestShape = z.string().regex(/^[0-9a-f]{64}$/)
const RatePlanShape = z.string().regex(/^[\w.-]{1,64}$/)
const DomainNameShape = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/)

const SubscriptionAnswer = z.object({ confirm: z.boolean().describe('Create this subscription') })
const DomainRegistrationAnswer = z.object({
  confirm: z.boolean().describe('Register this domain')
})
const DomainTransferAnswer = z.object({
  confirm: z.boolean().describe('Transfer this domain')
})
const DomainAutoRenewAnswer = z.object({
  confirm: z.boolean().describe('Enable automatic renewal')
})

const ConfirmAnswer = z.object({ confirm: z.boolean() })

const SubscriptionKeyShape = z.object({
  kind: z.literal('subscription'),
  accountId: AccountIdShape,
  ratePlan: RatePlanShape,
  digest: DigestShape
})

const DomainKeyShape = z.object({
  kind: z.enum(['domain_registration', 'domain_transfer', 'domain_auto_renew']),
  accountId: AccountIdShape,
  domainName: DomainNameShape,
  digest: DigestShape
})

const ElicitationCapability = z.object({
  elicitation: z.object({ form: z.unknown().optional(), url: z.unknown().optional() })
})

export const NEEDS_CONFIRMATION_HEADER = 'X-Cloudflare-MCP-Needs-Confirmation'

export type Confirmation = 'confirmed' | 'declined' | 'unasked'

export const DECLINED_HINT =
  'The user declined to create this subscription, so the request was not sent. Do not ask again unless they change their mind.'

export const UNSAFE_TO_CONFIRM =
  'Creating a subscription needs the user to confirm it, which reruns this program. Earlier requests in it may already have changed resources, so it was not rerun. Send the subscription request in a call of its own.'

export function declinedHint(kind: ConfirmableCharge['kind']): string {
  switch (kind) {
    case 'subscription':
      return DECLINED_HINT
    case 'domain_registration':
      return 'The user declined to register this domain, so the request was not sent. Do not ask again unless they change their mind.'
    case 'domain_transfer':
      return 'The user declined to transfer this domain, so the request was not sent. Do not ask again unless they change their mind.'
    case 'domain_auto_renew':
      return 'The user declined to enable automatic renewal for this domain, so the request was not sent. Do not ask again unless they change their mind.'
  }
}

export function unsafeToConfirmHint(kind: ConfirmableCharge['kind']): string {
  switch (kind) {
    case 'subscription':
      return UNSAFE_TO_CONFIRM
    case 'domain_registration':
      return 'Registering a domain needs the user to confirm it, which reruns this program. Earlier requests in it may already have changed resources, so it was not rerun. Send the domain registration request in a call of its own.'
    case 'domain_transfer':
      return 'Transferring a domain needs the user to confirm it, which reruns this program. Earlier requests in it may already have changed resources, so it was not rerun. Send the domain transfer request in a call of its own.'
    case 'domain_auto_renew':
      return 'Enabling automatic renewal needs the user to confirm it, which reruns this program. Earlier requests in it may already have changed resources, so it was not rerun. Send the renewal update request in a call of its own.'
  }
}

export function confirmationKey(charge: ConfirmedChargeKey): string {
  switch (charge.kind) {
    case 'subscription':
      return `${SUBSCRIPTION_PREFIX}${charge.accountId}:${charge.ratePlan}:${charge.digest}`
    case 'domain_registration':
      return `${DOMAIN_REGISTRATION_PREFIX}${charge.accountId}:${charge.domainName}:${charge.digest}`
    case 'domain_transfer':
      return `${DOMAIN_TRANSFER_PREFIX}${charge.accountId}:${charge.domainName}:${charge.digest}`
    case 'domain_auto_renew':
      return `${DOMAIN_AUTO_RENEW_PREFIX}${charge.accountId}:${charge.domainName}:${charge.digest}`
  }
}

export function canConfirm(ctx: ServerContext): boolean {
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The SDK envelope type omits the extension keys checked below.
  const envelope: Record<string, unknown> | undefined = ctx.mcpReq.envelope
  if (typeof envelope?.[PROTOCOL_VERSION_META_KEY] !== 'string') {
    return false
  }
  const capabilities = ElicitationCapability.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY])
  if (!capabilities.success) {
    return false
  }
  const { form, url } = capabilities.data.elicitation
  return form !== undefined || url === undefined
}

export function confirmationOf(ctx: ServerContext, charge: ConfirmedChargeKey): Confirmation {
  const answer = inputResponse(ctx.mcpReq.inputResponses, confirmationKey(charge))
  if (answer.kind !== 'elicit') {
    return 'unasked'
  }
  if (answer.action !== 'accept') {
    return 'declined'
  }
  return ConfirmAnswer.safeParse(answer.content).data?.confirm === true ? 'confirmed' : 'declined'
}

function parseConfirmationKey(name: string): ConfirmedChargeKey | undefined {
  if (name.startsWith(SUBSCRIPTION_PREFIX)) {
    const [accountId, ratePlan, digest, extra] = name.slice(SUBSCRIPTION_PREFIX.length).split(':')
    if (extra !== undefined) {
      return undefined
    }
    const parsed = SubscriptionKeyShape.safeParse({
      kind: 'subscription',
      accountId,
      ratePlan,
      digest
    })
    return parsed.success ? parsed.data : undefined
  }

  const domainPrefixes: ReadonlyArray<
    readonly [string, 'domain_registration' | 'domain_transfer' | 'domain_auto_renew']
  > = [
    [DOMAIN_REGISTRATION_PREFIX, 'domain_registration'],
    [DOMAIN_TRANSFER_PREFIX, 'domain_transfer'],
    [DOMAIN_AUTO_RENEW_PREFIX, 'domain_auto_renew']
  ]
  for (const [prefix, kind] of domainPrefixes) {
    if (!name.startsWith(prefix)) {
      continue
    }
    const [accountId, domainName, digest, extra] = name.slice(prefix.length).split(':')
    if (extra !== undefined) {
      return undefined
    }
    const parsed = DomainKeyShape.safeParse({ kind, accountId, domainName, digest })
    return parsed.success ? parsed.data : undefined
  }
  return undefined
}

export function answeredCharge(
  ctx: ServerContext
): { charge: ConfirmedChargeKey; confirmation: Confirmation } | undefined {
  for (const name of Object.keys(ctx.mcpReq.inputResponses ?? {})) {
    const charge = parseConfirmationKey(name)
    if (!charge) {
      continue
    }
    return {
      charge,
      confirmation: confirmationOf(ctx, charge)
    }
  }
  return undefined
}

const ReportedCharge = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('subscription'),
    accountId: AccountIdShape,
    body: z.string().max(MAX_REPORTED_BODY)
  }),
  z.object({
    kind: z.literal('domain_registration'),
    accountId: AccountIdShape,
    body: z.string().max(MAX_REPORTED_BODY)
  }),
  z.object({
    kind: z.literal('domain_transfer'),
    accountId: AccountIdShape,
    domainName: DomainNameShape,
    body: z.string().max(MAX_REPORTED_BODY)
  }),
  z.object({
    kind: z.literal('domain_auto_renew'),
    accountId: AccountIdShape,
    domainName: DomainNameShape,
    body: z.string().max(MAX_REPORTED_BODY)
  })
])

export function reportCharge(charge: ConfirmableCharge, body: string): string {
  if (charge.kind === 'domain_transfer' || charge.kind === 'domain_auto_renew') {
    return encodeURIComponent(
      JSON.stringify({
        kind: charge.kind,
        accountId: charge.accountId,
        domainName: charge.domainName,
        body
      })
    )
  }
  return encodeURIComponent(
    JSON.stringify({ kind: charge.kind, accountId: charge.accountId, body })
  )
}

export async function reportedCharge(
  header: string | undefined
): Promise<ConfirmableCharge | undefined> {
  if (!header) {
    return undefined
  }
  try {
    const reported = ReportedCharge.safeParse(JSON.parse(decodeURIComponent(header)))
    if (!reported.success) {
      return undefined
    }
    switch (reported.data.kind) {
      case 'subscription':
        return await subscriptionFromBody(reported.data.accountId, reported.data.body)
      case 'domain_registration':
        return await domainRegistrationFromBody(reported.data.accountId, reported.data.body)
      case 'domain_transfer':
        return await domainTransferFromBody(
          reported.data.accountId,
          reported.data.domainName,
          reported.data.body
        )
      case 'domain_auto_renew':
        return await domainAutoRenewFromBody(
          reported.data.accountId,
          reported.data.domainName,
          reported.data.body
        )
    }
  } catch {
    return undefined
  }
}

export type ConfirmationPreparation =
  | { readonly kind: 'ask'; readonly result: InputRequiredResult }
  | { readonly kind: 'ineligible'; readonly message: string }
  | { readonly kind: 'rate_limited'; readonly message: string }
  | {
      readonly kind: 'auth_failed'
      readonly status: 401 | 403
      readonly body: unknown
      readonly method: 'GET' | 'POST'
      readonly path: string
      readonly template: string
    }

export async function prepareConfirmation(
  charge: ConfirmableCharge,
  accessToken: string
): Promise<ConfirmationPreparation> {
  switch (charge.kind) {
    case 'subscription': {
      const price = await priceSubscription(charge, env.CLOUDFLARE_API_BASE)
      return {
        kind: 'ask',
        result: inputRequired({
          inputRequests: {
            [confirmationKey(charge)]: inputRequired.elicit({
              message: `Create the "${charge.ratePlan}" subscription on Cloudflare account ${charge.accountId}? This is a purchase: it can add charges to the account, billed to its default payment method.\n\n${describePrice(charge, price)}`,
              requestedSchema: SubscriptionAnswer
            })
          }
        })
      }
    }
    case 'domain_registration': {
      const quote = await priceDomainRegistration(charge, env.CLOUDFLARE_API_BASE, accessToken)
      if (quote.kind === 'auth_failed') {
        return {
          kind: 'auth_failed',
          status: quote.status,
          body: quote.body,
          method: 'POST',
          path: `/accounts/${charge.accountId}/registrar/domain-check`,
          template: '/accounts/{account_id}/registrar/domain-check'
        }
      }
      if (quote.kind === 'rate_limited') {
        return { kind: 'rate_limited', message: quote.message }
      }
      if (quote.kind === 'unregistrable') {
        return { kind: 'ineligible', message: unregistrableHint(charge, quote.reason) }
      }
      const acknowledgementDescriptions =
        charge.acknowledgementKeys.length > 0
          ? await fetchRegistrationAcknowledgementDescriptions(
              charge.accountId,
              charge.domainName,
              env.CLOUDFLARE_API_BASE,
              accessToken
            )
          : new Map()
      return {
        kind: 'ask',
        result: inputRequired({
          inputRequests: {
            [confirmationKey(charge)]: inputRequired.elicit({
              message: `Register domain "${charge.domainName}" on Cloudflare account ${charge.accountId}? This is a non-refundable purchase billed to the account's default payment method.\n\n${describeRegistrationPrice(charge, quote, acknowledgementDescriptions)}`,
              requestedSchema: DomainRegistrationAnswer
            })
          }
        })
      }
    }
    case 'domain_transfer': {
      const quote = await priceDomainTransfer(charge, env.CLOUDFLARE_API_BASE, accessToken)
      if (quote.kind === 'auth_failed') {
        return {
          kind: 'auth_failed',
          status: quote.status,
          body: quote.body,
          method: 'POST',
          path: `/accounts/${charge.accountId}/registrar/domain-transfer-check`,
          template: '/accounts/{account_id}/registrar/domain-transfer-check'
        }
      }
      if (quote.kind === 'rate_limited') {
        return { kind: 'rate_limited', message: quote.message }
      }
      if (quote.kind === 'untransferable') {
        return { kind: 'ineligible', message: untransferableHint(charge, quote.reasons) }
      }
      return {
        kind: 'ask',
        result: inputRequired({
          inputRequests: {
            [confirmationKey(charge)]: inputRequired.elicit({
              message: describeTransferMessage(charge, quote),
              requestedSchema: DomainTransferAnswer
            })
          }
        })
      }
    }
    case 'domain_auto_renew': {
      const quote = await fetchDomainAutoRenewDetails(charge, env.CLOUDFLARE_API_BASE, accessToken)
      if (quote.kind === 'auth_failed') {
        return {
          kind: 'auth_failed',
          status: quote.status,
          body: quote.body,
          method: 'GET',
          path: `/accounts/${charge.accountId}/registrar/registrations/${charge.domainName}`,
          template: '/accounts/{account_id}/registrar/registrations/{domain_name}'
        }
      }
      if (quote.kind === 'not_found') {
        return { kind: 'ineligible', message: domainNotFoundHint(charge) }
      }
      if (quote.kind === 'rate_limited') {
        return { kind: 'rate_limited', message: quote.message }
      }
      return {
        kind: 'ask',
        result: inputRequired({
          inputRequests: {
            [confirmationKey(charge)]: inputRequired.elicit({
              message: `Enable automatic renewal for "${charge.domainName}" on Cloudflare account ${charge.accountId}? This authorizes Cloudflare to charge the account's default payment method up to 30 days before expiry.\n\n${describeAutoRenewDetails(quote)}`,
              requestedSchema: DomainAutoRenewAnswer
            })
          }
        })
      }
    }
  }
}
