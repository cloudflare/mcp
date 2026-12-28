import { z } from 'zod'

const CHARGEABLE_WRITE =
  /\/(accounts\/[^/]+\/(registrar\/registrations|ai-gateway\/billing\/topup|payment-methods|billing\/profile\/payment-method|subscriptions|bulk\/subscriptions|pay-invoice)|user\/subscriptions|zones\/[^/]+\/subscriptions?)(\/|$)/i

const ACCOUNT_SUBSCRIPTIONS_PATH = /^\/client\/v4\/accounts\/([0-9a-f]{32})\/subscriptions\/?$/i

const REGISTRAR_REGISTRATIONS_PATH =
  /^\/client\/v4\/accounts\/([0-9a-f]{32})\/registrar\/registrations\/?$/i

const REGISTRAR_TRANSFER_PATH =
  /^\/client\/v4\/accounts\/([0-9a-f]{32})\/registrar\/registrations\/([^/]+)\/transfer-in\/?$/i

const REGISTRAR_DOMAIN_PATH =
  /^\/client\/v4\/accounts\/([0-9a-f]{32})\/registrar\/registrations\/([^/]+)\/?$/i

const RATE_PLAN_ID = /^[\w.-]{1,64}$/

const DOMAIN_NAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

const MAX_DOMAIN_LENGTH = 253

const ACCOUNT_AI_PATH = /^\/client\/v4\/accounts\/[^/]+\/ai(\/|$)/i

const MODEL_IN_RUN_PATH = /\/ai\/run\/(.+)$/i

const WORKERS_AI_MODEL_PREFIX = '@cf/'

const MEDIA_MODEL =
  /(black-forest-labs|stabilityai|runwayml|lykon|leonardo|myshell-ai|stable-diffusion|deepgram\/aura)/i

/** Why a request that spends money was not sent (Software Directory Policy §4.A). */
export const CHARGEABLE_HINT =
  'This server does not send requests that spend money (domain registration or transfer, credit top-ups, subscriptions, invoice payments, payment methods). Ask the user to do it in the Cloudflare dashboard.'

/** Why a run of a model that is not a Workers AI model was not sent: it is paid from Unified Billing credits and may generate media. */
export const THIRD_PARTY_MODEL_HINT =
  'This server only runs Workers AI models (`@cf/...`). Third-party models are paid from Unified Billing credits and can generate images, video, or audio, so they are not sent.'

/** Why a request whose path can't be decoded was not sent, since the guard can't read it. */
export const UNREADABLE_PATH_HINT =
  'This server could not read the request path, so it was not sent. Send the path without malformed percent-escapes.'

/** Why a Workers AI run of an image or audio model was not sent (Software Directory Policy §4.B). */
export const MEDIA_GENERATION_HINT =
  'This server does not run Workers AI models that generate images, video, or audio.'

function plainPath(pathname: string): string | undefined {
  try {
    return decodeURIComponent(pathname).replaceAll(/\/{2,}/g, '/')
  } catch {
    return undefined
  }
}

function isModelParameter(value: string): boolean {
  return value !== '' && !value.includes('/')
}

async function modelInBody(request: Request): Promise<string> {
  try {
    const body: unknown = await request.clone().json()
    return body !== null && typeof body === 'object' && 'model' in body ? String(body.model) : ''
  } catch {
    return ''
  }
}

export interface SubscriptionCreate {
  readonly kind: 'subscription'
  readonly accountId: string
  readonly ratePlan: string
  readonly frequency?: string
  readonly quantities: Readonly<Record<string, number>>
  readonly digest: string
}

export interface DomainRegistrationCreate {
  readonly kind: 'domain_registration'
  readonly accountId: string
  readonly domainName: string
  readonly years?: number
  readonly autoRenew: boolean
  readonly privacyMode: 'off' | 'redaction'
  readonly hasCustomContacts: boolean
  readonly hasContactExtensions: boolean
  readonly acknowledgementKeys: ReadonlyArray<string>
  readonly digest: string
}

export interface DomainTransferCreate {
  readonly kind: 'domain_transfer'
  readonly accountId: string
  readonly domainName: string
  readonly authCode?: string
  readonly autoRenew?: boolean
  readonly privacyMode?: 'off' | 'redaction'
  readonly hasCustomContacts: boolean
  readonly hasContactExtensions: boolean
  readonly digest: string
}

export interface DomainAutoRenewEnable {
  readonly kind: 'domain_auto_renew'
  readonly accountId: string
  readonly domainName: string
  readonly autoRenew: true
  readonly digest: string
}

export type ConfirmableCharge =
  | SubscriptionCreate
  | DomainRegistrationCreate
  | DomainTransferCreate
  | DomainAutoRenewEnable

export type SubscriptionKey = Pick<SubscriptionCreate, 'kind' | 'accountId' | 'ratePlan' | 'digest'>

export type DomainChargeKey = {
  readonly kind: 'domain_registration' | 'domain_transfer' | 'domain_auto_renew'
  readonly accountId: string
  readonly domainName: string
  readonly digest: string
}

export type ConfirmedChargeKey = SubscriptionKey | DomainChargeKey

const SubscriptionBody = z.object({
  rate_plan: z.object({ id: z.string().regex(RATE_PLAN_ID) }),
  frequency: z.enum(['weekly', 'monthly', 'quarterly', 'yearly']).optional(),
  component_values: z.array(z.object({ name: z.string(), value: z.number().optional() })).optional()
})

const PrivacyMode = z.enum(['off', 'redaction'])

const ValidDomainName = z.string().max(MAX_DOMAIN_LENGTH).regex(DOMAIN_NAME)

const DomainRegistrationBody = z
  .object({
    domain_name: ValidDomainName,
    years: z.number().int().min(1).max(10).optional(),
    auto_renew: z.boolean().optional(),
    privacy_mode: PrivacyMode.optional(),
    contacts: z.record(z.string(), z.unknown()).optional(),
    contact_extensions: z.record(z.string(), z.unknown()).optional(),
    acknowledgements: z.record(z.string(), z.unknown()).optional()
  })
  .strict()

const DomainTransferBody = z
  .object({
    auth_code: z.string().min(1).optional(),
    auto_renew: z.boolean().optional(),
    privacy_mode: PrivacyMode.optional(),
    contacts: z.record(z.string(), z.unknown()).optional(),
    contact_extensions: z.record(z.string(), z.unknown()).optional()
  })
  .strict()

const DomainAutoRenewEnableBody = z.object({ auto_renew: z.literal(true) }).strict()

const DomainAutoRenewDisableBody = z.object({ auto_renew: z.literal(false) }).strict()

async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function hasDuplicateJsonKeys(text: string): boolean {
  const stack: Array<
    | { readonly kind: 'array' }
    | { readonly kind: 'object'; readonly keys: Set<string>; expectKey: boolean }
  > = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      const start = i
      i++
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === '"') {
          break
        }
        i++
      }
      const top = stack.at(-1)
      if (top?.kind === 'object' && top.expectKey) {
        const key: unknown = JSON.parse(text.slice(start, i + 1))
        if (typeof key !== 'string' || top.keys.has(key)) {
          return true
        }
        top.keys.add(key)
        top.expectKey = false
      }
      continue
    }
    if (ch === '{') {
      stack.push({ kind: 'object', keys: new Set(), expectKey: true })
    } else if (ch === '[') {
      stack.push({ kind: 'array' })
    } else if (ch === '}' || ch === ']') {
      stack.pop()
    } else if (ch === ':') {
      const top = stack.at(-1)
      if (top?.kind === 'object') {
        top.expectKey = false
      }
    } else if (ch === ',') {
      const top = stack.at(-1)
      if (top?.kind === 'object') {
        top.expectKey = true
      }
    }
  }
  return false
}

function parseJsonWithoutDuplicateKeys(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text)
    if (hasDuplicateJsonKeys(text)) {
      return { ok: false }
    }
    return { ok: true, value }
  } catch {
    return { ok: false }
  }
}

function normalizeDomainName(raw: string): string | undefined {
  const parsed = ValidDomainName.safeParse(raw)
  return parsed.success ? parsed.data.toLowerCase() : undefined
}

export async function subscriptionCreate(
  request: Request
): Promise<SubscriptionCreate | undefined> {
  const charge = await confirmableCharge(request)
  return charge?.kind === 'subscription' ? charge : undefined
}

export async function confirmableCharge(request: Request): Promise<ConfirmableCharge | undefined> {
  const path = plainPath(new URL(request.url).pathname)
  if (path === undefined) {
    return undefined
  }
  if (request.method === 'POST') {
    const subscriptionAccount = ACCOUNT_SUBSCRIPTIONS_PATH.exec(path)?.[1]
    if (subscriptionAccount) {
      return readBodyThen(request, (text) => subscriptionFromBody(subscriptionAccount, text))
    }
    const registrarAccount = REGISTRAR_REGISTRATIONS_PATH.exec(path)?.[1]
    if (registrarAccount) {
      return readBodyThen(request, (text) => domainRegistrationFromBody(registrarAccount, text))
    }
    const transferMatch = REGISTRAR_TRANSFER_PATH.exec(path)
    if (transferMatch) {
      return readBodyThen(request, (text) =>
        domainTransferFromBody(transferMatch[1], transferMatch[2], text)
      )
    }
    return undefined
  }
  if (request.method === 'PATCH') {
    const updateMatch = REGISTRAR_DOMAIN_PATH.exec(path)
    if (updateMatch) {
      return readBodyThen(request, (text) =>
        domainAutoRenewFromBody(updateMatch[1], updateMatch[2], text)
      )
    }
  }
  return undefined
}

async function readBodyThen<T>(
  request: Request,
  parse: (text: string) => Promise<T | undefined>
): Promise<T | undefined> {
  try {
    return await parse(await request.clone().text())
  } catch {
    return undefined
  }
}

async function isDomainAutoRenewDisable(request: Request, path: string): Promise<boolean> {
  if (request.method !== 'PATCH') {
    return false
  }
  const match = REGISTRAR_DOMAIN_PATH.exec(path)
  if (!match || !normalizeDomainName(match[2])) {
    return false
  }
  try {
    const text = await request.clone().text()
    const parsed = parseJsonWithoutDuplicateKeys(text)
    if (!parsed.ok) {
      return false
    }
    return DomainAutoRenewDisableBody.safeParse(parsed.value).success
  } catch {
    return false
  }
}

export async function subscriptionFromBody(
  accountId: string,
  text: string
): Promise<SubscriptionCreate | undefined> {
  try {
    const body = SubscriptionBody.safeParse(JSON.parse(text))
    if (!body.success) {
      return undefined
    }
    const quantities = Object.fromEntries(
      (body.data.component_values ?? []).map((component) => [component.name, component.value ?? 0])
    )
    return {
      kind: 'subscription',
      accountId: accountId.toLowerCase(),
      ratePlan: body.data.rate_plan.id,
      ...(body.data.frequency && { frequency: body.data.frequency }),
      quantities,
      digest: await sha256(text)
    }
  } catch {
    return undefined
  }
}

export async function domainRegistrationFromBody(
  accountId: string,
  text: string
): Promise<DomainRegistrationCreate | undefined> {
  const parsed = parseJsonWithoutDuplicateKeys(text)
  if (!parsed.ok) {
    return undefined
  }
  const body = DomainRegistrationBody.safeParse(parsed.value)
  if (!body.success) {
    return undefined
  }
  return {
    kind: 'domain_registration',
    accountId: accountId.toLowerCase(),
    domainName: body.data.domain_name.toLowerCase(),
    ...(body.data.years !== undefined && { years: body.data.years }),
    autoRenew: body.data.auto_renew ?? false,
    privacyMode: body.data.privacy_mode ?? 'redaction',
    hasCustomContacts: body.data.contacts !== undefined,
    hasContactExtensions:
      body.data.contact_extensions !== undefined &&
      Object.keys(body.data.contact_extensions).length > 0,
    acknowledgementKeys: body.data.acknowledgements ? Object.keys(body.data.acknowledgements) : [],
    digest: await sha256(text)
  }
}

export async function domainTransferFromBody(
  accountId: string,
  rawDomainName: string,
  text: string
): Promise<DomainTransferCreate | undefined> {
  const domainName = normalizeDomainName(rawDomainName)
  if (!domainName) {
    return undefined
  }
  const parsed =
    text.trim() === '' ? ({ ok: true, value: {} } as const) : parseJsonWithoutDuplicateKeys(text)
  if (!parsed.ok) {
    return undefined
  }
  const body = DomainTransferBody.safeParse(parsed.value)
  if (!body.success) {
    return undefined
  }
  return {
    kind: 'domain_transfer',
    accountId: accountId.toLowerCase(),
    domainName,
    ...(body.data.auth_code !== undefined && { authCode: body.data.auth_code }),
    ...(body.data.auto_renew !== undefined && { autoRenew: body.data.auto_renew }),
    ...(body.data.privacy_mode !== undefined && { privacyMode: body.data.privacy_mode }),
    hasCustomContacts: body.data.contacts !== undefined,
    hasContactExtensions:
      body.data.contact_extensions !== undefined &&
      Object.keys(body.data.contact_extensions).length > 0,
    digest: await sha256(text)
  }
}

export async function domainAutoRenewFromBody(
  accountId: string,
  rawDomainName: string,
  text: string
): Promise<DomainAutoRenewEnable | undefined> {
  const domainName = normalizeDomainName(rawDomainName)
  if (!domainName) {
    return undefined
  }
  const parsed = parseJsonWithoutDuplicateKeys(text)
  if (!parsed.ok) {
    return undefined
  }
  const body = DomainAutoRenewEnableBody.safeParse(parsed.value)
  if (!body.success) {
    return undefined
  }
  return {
    kind: 'domain_auto_renew',
    accountId: accountId.toLowerCase(),
    domainName,
    autoRenew: true,
    digest: await sha256(text)
  }
}

export function sameCharge(a: ConfirmedChargeKey, b: ConfirmedChargeKey | undefined): boolean {
  if (!b || a.kind !== b.kind || a.accountId !== b.accountId || a.digest !== b.digest) {
    return false
  }
  if (a.kind === 'subscription' && b.kind === 'subscription') {
    return a.ratePlan === b.ratePlan
  }
  if (a.kind !== 'subscription' && b.kind !== 'subscription') {
    return a.domainName === b.domainName
  }
  return false
}

export function sameSubscription(a: SubscriptionKey, b: SubscriptionKey | undefined): boolean {
  return sameCharge(a, b)
}

export async function policyRefusalHint(
  request: Request,
  confirmed?: ConfirmedChargeKey
): Promise<string | undefined> {
  if (request.method === 'GET' || request.method === 'HEAD') {
    return undefined
  }
  const path = plainPath(new URL(request.url).pathname)
  if (path === undefined) {
    return UNREADABLE_PATH_HINT
  }
  if (CHARGEABLE_WRITE.test(path)) {
    if (await isDomainAutoRenewDisable(request, path)) {
      return undefined
    }
    const charge = confirmed && (await confirmableCharge(request))
    return charge && sameCharge(charge, confirmed) ? undefined : CHARGEABLE_HINT
  }
  if (!ACCOUNT_AI_PATH.test(path)) {
    return undefined
  }
  const pathModel = path.match(MODEL_IN_RUN_PATH)?.[1] ?? ''
  const bodyModel = await modelInBody(request)
  const bodyNamesModel = !(
    pathModel.startsWith(WORKERS_AI_MODEL_PREFIX) && isModelParameter(bodyModel)
  )
  const models = [pathModel, bodyNamesModel ? bodyModel : ''].filter((model) => model !== '')
  if (models.some((model) => !model.startsWith(WORKERS_AI_MODEL_PREFIX))) {
    return THIRD_PARTY_MODEL_HINT
  }
  if (models.some((model) => MEDIA_MODEL.test(model))) {
    return MEDIA_GENERATION_HINT
  }
  return undefined
}
