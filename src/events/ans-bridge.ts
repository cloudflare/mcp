import { z } from 'zod'
import { AccountId, PolicyArguments, compilePolicyFilters } from './filters'
import type { CallbackResult, MismatchField, TransportFailureReason } from './callback-outcome'

export const MAX_EVENT_BYTES = 256 * 1024
export const ISSUE_TYPE = 'workers_observability_real_time_issue'
export const ISSUE_EVENT = `cloudflare.alert.${ISSUE_TYPE}`
/**
 * Catalog types never offered. ANS's test types, types ANS says aren't
 * production ready, and monitors: their filters configure thresholds and
 * windows rather than select events, and Switchboard gives monitors their own API.
 * `npm run report:events-catalog -- --registry` lists the monitors (`monitor_review`).
 */
const WITHHELD_ALERT_TYPES: ReadonlySet<string> = new Set([
  'test',
  'test_internal',
  'workers_alert',
  'weekly_account_overview',
  'advanced_http_alert_error',
  'billing_budget_alert',
  'billing_usage_alert',
  'bot_traffic_basic_alert',
  'clickhouse_alert_fw_anomaly',
  'clickhouse_alert_fw_ent_anomaly',
  'custom_analytics',
  'custom_bot_detection_alert',
  'dex_device_connectivity_alert',
  'dex_synthetic_test_availability_alert',
  'dex_synthetic_test_latency_alert',
  'http_alert_origin_error',
  'log_explorer_ingest_rate_limit',
  'real_origin_monitoring',
  'traffic_anomalies_alert',
  'workers_observability_alert'
])

/** Every type in the account's Notifications catalog is offered, except the withheld ones. */
export function isOfferedAlertType(type: string): boolean {
  return !WITHHELD_ALERT_TYPES.has(type)
}

export const CallbackUrl = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (!url.port || url.port === '443') &&
      url.hostname.includes('.') &&
      !/^[\d.]+$/.test(url.hostname) &&
      !url.hostname.includes(':') &&
      !/(^|\.)(localhost|local|internal|test|invalid|onion)\.?$/.test(url.hostname)
    )
  }, 'Callback must use HTTPS on port 443 with a public hostname, without credentials or a fragment')

export const AlertArguments = z
  .object({
    account_id: AccountId,
    service: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Worker name; omit to monitor the account'),
    afterOccurrences: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe(
        'Notify when an issue reaches this occurrence count. Defaults to 1 (new issues). Do not combine with afterInactivitySeconds.'
      ),
    afterInactivitySeconds: z
      .number()
      .int()
      .min(3600)
      .max(365 * 86_400)
      .optional()
      .describe(
        'Instead of afterOccurrences: notify when an issue recurs after this many inactive seconds'
      )
  })
  .strict()
  .refine(
    (args) => args.afterOccurrences === undefined || args.afterInactivitySeconds === undefined,
    'Provide at most one of afterOccurrences or afterInactivitySeconds'
  )

/**
 * Event names this server offers. Unknown names are not invalid parameters;
 * the methods answer them with NotFound (`data.kind: "event"`).
 */
const EventName = z.string().regex(/^cloudflare\.alert\.[a-z][a-z0-9_]*$/)

/** `true` unless the event names a withheld type. Whether the account offers it is the catalog's call. */
export function isSupportedEventName(name: string): boolean {
  return isOfferedAlertType(name.slice('cloudflare.alert.'.length))
}

const WebhookMode = z.literal('webhook')
const EventArguments = z.union([AlertArguments, PolicyArguments])

/**
 * `events/subscribe` params. Follows the MCP Events draft: `cursor` and
 * `maxAgeMs` are accepted and ignored because these events have no replay
 * (`cursor: null`), and any `ttlMs` is clamped rather than rejected.
 */
export const SubscribeParams = z
  .object({
    name: EventName,
    arguments: EventArguments,
    delivery: z
      .object({
        mode: WebhookMode,
        url: CallbackUrl,
        secret: z.string().refine((value) => {
          try {
            const key = decodeSecret(value)
            return key.length >= 24 && key.length <= 64
          } catch {
            return false
          }
        }, 'Expected whsec_ with a base64-encoded 24–64 byte key')
      })
      .strict(),
    cursor: z.string().nullable().optional(),
    maxAgeMs: z.number().int().nonnegative().optional(),
    ttlMs: z.number().nullable().optional()
  })
  .strict()

/**
 * `events/unsubscribe` params. The subscription key is `(principal, url, name,
 * arguments)`; the draft's example sends `delivery` as `{ url }` alone, so
 * `mode` is optional here.
 */
export const UnsubscribeParams = z
  .object({
    name: EventName,
    arguments: EventArguments,
    delivery: z.object({ mode: WebhookMode.optional(), url: CallbackUrl }).strict()
  })
  .strict()

export const AvailableAlert = z.object({
  type: z.string().regex(/^[a-z][a-z0-9_]*$/),
  display_name: z.string(),
  description: z.string(),
  filter_options: z
    .array(
      z.object({
        Key: z.string().min(1),
        Range: z.string().optional(),
        ComparisonOperator: z.string().optional(),
        AvailableValues: z
          .array(z.object({ ID: z.string(), Description: z.string() }))
          .nullable()
          .optional()
      })
    )
    .nullish()
    .transform((options) => options ?? []),
  // Checked on its own by `advertisedPayloadSchema()`, so a bad one doesn't skip the entry.
  payload_schema: z.unknown().optional(),
  filters_schema: z.unknown().optional()
})

/**
 * The catalog's JSON Schema for the ANS webhook body, which deliveries carry
 * as the event's `data`. Used only when its root is a plain object schema;
 * nested `$ref`s and combinators pass through as the account's catalog sent them.
 */
export const CatalogPayloadSchema = z
  .looseObject({
    type: z.literal('object'),
    $ref: z.never().optional(),
    oneOf: z.never().optional(),
    anyOf: z.never().optional(),
    allOf: z.never().optional(),
    not: z.never().optional()
  })
  .transform(({ $schema: _dialect, ...schema }) => schema)

export const AlertPayload = z.object({
  name: z.string(),
  text: z.string(),
  // ANS's payload schemas don't require it; Workers issue alerts omit it. See mismatchedField.
  account_id: z.string().optional(),
  account_name: z.string().optional(),
  policy_id: z.string(),
  policy_name: z.string().optional(),
  alert_type: z.string(),
  alert_correlation_id: z.string().optional(),
  alert_event: z.string().optional(),
  // A null event_id is dropped like a missing one, but deliveries never carry
  // it, so the advertised schema keeps event_id a string.
  event_id: z.preprocess((value) => value ?? undefined, z.string().optional()),
  severity: z.string().optional(),
  ts: z.number().int().nonnegative(),
  data: z.record(z.string(), z.unknown()).optional()
})

export type NotificationPayload = z.infer<typeof AlertPayload>

const IssueNotificationPayload = AlertPayload.extend({
  data: z
    .object({
      issue: z
        .object({
          id: z.string().min(1),
          services: z.array(z.object({ name: z.string().min(1) }).passthrough()).min(1)
        })
        .passthrough()
    })
    .passthrough()
})

// oxlint-disable-next-line quality/no-known-value-widening -- The notification type comes from the alert catalog at runtime.
const EventPayloadSchemas: Readonly<Record<string, z.ZodType<NotificationPayload>>> = {
  [ISSUE_TYPE]: IssueNotificationPayload
}

/**
 * JSON Schema for an event descriptor, in the subset ChatGPT accepts for tool
 * parameters: a plain object schema with no `$schema` and no top-level
 * `oneOf`/`anyOf`/`not`. ChatGPT drops events whose schema it cannot use.
 * The "at most one trigger" rule is enforced by `AlertArguments` instead.
 */
function descriptorSchema(schema: z.ZodType) {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema)
  return rest
}

/** Where and how a value failed to parse, without the value: catalog and alert values can hold customer data. */
function issueLocations(error: z.ZodError) {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code }))
}

function availableAlerts(catalog: unknown) {
  const products = z.record(z.string(), z.array(z.unknown())).parse(catalog)
  return Object.entries(products).flatMap(([product, entries]) =>
    entries.flatMap((entry) => {
      const alert = AvailableAlert.safeParse(entry)
      if (alert.success) {
        return [alert.data]
      }
      console.warn(
        JSON.stringify({
          event: 'mcp_events_catalog_entry_skipped',
          product,
          issues: issueLocations(alert.error)
        })
      )
      return []
    })
  )
}

/**
 * The payload schema `events/list` advertises for an alert type: ours when
 * `EventPayloadSchemas` has one, since deliveries are checked against it;
 * else the catalog's when it is usable; else the generic `AlertPayload`.
 *
 * Deliveries of a type without our own schema are checked only against
 * `AlertPayload`, so their data matches the catalog's schema only as long as
 * ANS sends what its catalog says.
 */
export function advertisedPayloadSchema(alert: z.infer<typeof AvailableAlert>) {
  const ours = EventPayloadSchemas[alert.type]
  if (ours) {
    return descriptorSchema(ours)
  }
  if (alert.payload_schema === undefined || alert.payload_schema === null) {
    return descriptorSchema(AlertPayload)
  }
  const catalog = CatalogPayloadSchema.safeParse(alert.payload_schema)
  if (catalog.success) {
    return catalog.data
  }
  console.warn(
    JSON.stringify({
      event: 'mcp_events_catalog_payload_schema_ignored',
      type: alert.type,
      issues: issueLocations(catalog.error)
    })
  )
  return descriptorSchema(AlertPayload)
}

export function catalogEvents(catalog: unknown) {
  return availableAlerts(catalog).flatMap((alert) => {
    if (!isOfferedAlertType(alert.type)) {
      return []
    }
    const argumentsSchema =
      alert.type === ISSUE_TYPE
        ? AlertArguments
        : compilePolicyFilters(alert.type, alert.filters_schema)?.argumentsSchema
    if (!argumentsSchema) {
      return []
    }
    return [{ alert, argumentsSchema }]
  })
}

export function alertEventDefinitions(catalog: unknown) {
  return catalogEvents(catalog).map(({ alert, argumentsSchema }) => ({
    name: `cloudflare.alert.${alert.type}`,
    description: `${alert.display_name}: ${alert.description}`,
    delivery: ['webhook'],
    inputSchema: descriptorSchema(argumentsSchema),
    payloadSchema: advertisedPayloadSchema(alert)
  }))
}

/** Everything needed to accept one ANS callback and forward it as an MCP event. */
export interface Subscription {
  id: string
  accountId: string
  policyId: string
  alertType: string
  callbackUrl: string
  signingSecret: string
  previousSigningSecret?: string
  previousSecretExpiresAt?: number
}

/** Why an authenticated alert isn't delivered, decided from the subscription's KV record. */
export interface NotDelivered {
  readonly outcome: 'no_subscription' | 'expired' | 'stale_destination' | 'record_pending'
}

/** What `forwardAnsWebhook` needs from its caller. */
export interface BridgeDependencies {
  /**
   * The subscription an alert goes to, or why it doesn't. Called only for an
   * alert, never for ANS's destination check, so the check never reads a
   * missing record, which KV would cache.
   */
  loadSubscription(id: string): Promise<Subscription | NotDelivered>
  webhookFetch: typeof fetch
  now(): number
}

function decodeSecret(secret: string): Uint8Array<ArrayBuffer> {
  if (!secret.startsWith('whsec_')) {
    throw new Error('Invalid signing key prefix')
  }
  const encoded = secret.slice(6)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Invalid base64 signing key')
  }
  const decoded = atob(encoded)
  if (btoa(decoded).replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw new Error('Noncanonical base64 signing key')
  }
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** Keep the original arguments for catalog validation, but give both unfiltered forms one ID. */
export function canonicalArguments(args: z.infer<typeof EventArguments>) {
  if (!('filters' in args) || Object.keys(args.filters ?? {}).length) {
    return args
  }
  return { account_id: args.account_id }
}

export async function subscriptionId(principal: string, input: unknown): Promise<string> {
  const subscription = SubscribeParams.safeParse(input)
  const params = subscription.success ? subscription.data : UnsubscribeParams.parse(input)
  const args = canonicalArguments(params.arguments)
  return `sub_${await digest(canonicalJson([principal, params.delivery.url, params.name, args]))}`
}

const DEFAULT_TTL_MS = 30 * 60 * 1000
const MIN_TTL_MS = 60 * 1000
const MAX_TTL_MS = 60 * 60 * 1000

/**
 * Grant a subscription lifetime from the client's `ttlMs` suggestion.
 *
 * The draft gives TTLs no rejection path: an omitted suggestion gets the
 * default, `null` (no expiry) and anything too long are clamped to the
 * maximum, and anything too short is clamped up to the floor.
 *
 * @param now - Current time in Unix milliseconds.
 * @param ttlMs - The client's suggested lifetime.
 * @returns The expiry time in Unix milliseconds.
 */
export function subscriptionExpiration(now: number, ttlMs?: number | null): number {
  const suggested = ttlMs === undefined ? DEFAULT_TTL_MS : (ttlMs ?? MAX_TTL_MS)
  const granted = Number.isFinite(suggested) ? suggested : MAX_TTL_MS
  return now + Math.min(Math.max(granted, MIN_TTL_MS), MAX_TTL_MS)
}

export async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const leftHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(left))
  const rightHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(right))
  const leftBytes = new Uint8Array(leftHash)
  const rightBytes = new Uint8Array(rightHash)
  let difference = 0
  for (let index = 0; index < leftBytes.length; index++) {
    difference |= leftBytes[index] ^ rightBytes[index]
  }
  return difference === 0
}

export async function signedHeaders(
  subscription: Subscription,
  eventId: string,
  body: string,
  now: number
): Promise<Headers> {
  const timestamp = String(Math.floor(now / 1000))
  const secrets = [subscription.signingSecret]
  if (subscription.previousSigningSecret && (subscription.previousSecretExpiresAt ?? 0) > now) {
    secrets.push(subscription.previousSigningSecret)
  }
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const bytes = decodeSecret(secret)
      if (bytes.length < 24 || bytes.length > 64) {
        throw new Error('Invalid signing key length')
      }
      const key = await crypto.subtle.importKey(
        'raw',
        bytes.buffer,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      )
      const signature = await crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(`${eventId}.${timestamp}.${body}`)
      )
      return `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`
    })
  )
  return new Headers({
    'Content-Type': 'application/json',
    'webhook-id': eventId,
    'webhook-timestamp': timestamp,
    'webhook-signature': signatures.join(' '),
    'X-MCP-Subscription-Id': subscription.id
  })
}

/**
 * Why a callback endpoint failed verification. These are the draft's
 * `lastError` categories; raw endpoint responses are never surfaced.
 */
export type CallbackFailureReason =
  | 'connection_refused'
  | 'timeout'
  | 'tls_error'
  | 'http_4xx'
  | 'http_5xx'
  | 'challenge_failed'

/** Outcome of the callback verification handshake. */
export type CallbackVerification =
  | { readonly _tag: 'verified' }
  | { readonly _tag: 'failed'; readonly reason: CallbackFailureReason }

/** `undefined` for a throw that isn't fetch's: a bug, or a callback URL that no longer parses. */
export function transportFailureReason(error: unknown): TransportFailureReason | undefined {
  if (
    error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return 'timeout'
  }
  if (!(error instanceof TypeError)) {
    return undefined
  }
  return /tls|ssl|certificate/i.test(error.message) ? 'tls_error' : 'connection_refused'
}

/**
 * Run the draft's endpoint-verification handshake: POST a signed
 * `verification` envelope and require the endpoint to echo the challenge in a
 * 2xx body, compared in constant time.
 *
 * @param subscription - The subscription whose callback URL and secret to use.
 * @param webhookFetch - Fetch restricted to public callback URLs.
 * @param now - Current time in Unix milliseconds, used for the signature.
 * @returns `verified`, or `failed` with the draft's failure category.
 */
export async function verifyCallback(
  subscription: Subscription,
  webhookFetch: typeof fetch,
  now: number
): Promise<CallbackVerification> {
  if (!CallbackUrl.safeParse(subscription.callbackUrl).success) {
    return { _tag: 'failed', reason: 'connection_refused' }
  }
  const challenge = crypto.randomUUID()
  const body = JSON.stringify({ type: 'verification', challenge })
  let response: Response
  try {
    response = await webhookFetch(subscription.callbackUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: await signedHeaders(
        subscription,
        `msg_verification_${crypto.randomUUID()}`,
        body,
        now
      ),
      body
    })
  } catch (error) {
    return { _tag: 'failed', reason: transportFailureReason(error) ?? 'connection_refused' }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status >= 500) {
      return { _tag: 'failed', reason: 'http_5xx' }
    }
    if (response.status >= 400) {
      return { _tag: 'failed', reason: 'http_4xx' }
    }
    // A 3xx under manual redirects: the endpoint did not accept the challenge.
    return { _tag: 'failed', reason: 'challenge_failed' }
  }
  let echoed: unknown
  try {
    echoed = await readJson(response, 4096)
  } catch {
    return { _tag: 'failed', reason: 'challenge_failed' }
  }
  const result = z.object({ challenge: z.string() }).safeParse(echoed)
  if (!result.success || !(await constantTimeEqual(challenge, result.data.challenge))) {
    return { _tag: 'failed', reason: 'challenge_failed' }
  }
  return { _tag: 'verified' }
}

export async function readJson(
  message: Request | Response,
  limit = MAX_EVENT_BYTES
  // oxlint-disable-next-line quality/no-unknown-returns -- Callers validate the parsed body against their own event schemas.
): Promise<unknown> {
  const reader = (message.body as ReadableStream<Uint8Array> | null)?.getReader()
  if (!reader) {
    throw new Error('Missing JSON body')
  }
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) {
        break
      }
      size += part.value.length
      if (size > limit) {
        throw new Error('JSON body too large')
      }
      text += decoder.decode(part.value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/** Key names and value types of a JSON value, without the values themselves. */
// oxlint-disable-next-line quality/no-unknown-returns -- The redacted shape can contain arbitrary nested JSON keys.
function payloadShape(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    // oxlint-disable-next-line quality/no-known-value-widening -- The depth marker is one case of the recursive redacted shape.
    return '…'
  }
  if (Array.isArray(value)) {
    return value.length ? [payloadShape(value[0], depth + 1)] : []
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, payloadShape(entry, depth + 1)])
    )
  }
  return value === null ? 'null' : typeof value
}

const DASHED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COMPACT_UUID = /^[0-9a-f]{32}$/i

/**
 * The alerting API returns account and policy IDs as 32-char compact hex, while
 * ANS webhook payloads deliver the same UUIDs in dashed 8-4-4-4-12 form.
 */
function normalizeUuid(value: string): string {
  if (DASHED_UUID.test(value)) {
    return value.replaceAll('-', '').toLowerCase()
  }
  if (COMPACT_UUID.test(value)) {
    return value.toLowerCase()
  }
  return value
}

function mismatchedField(
  subscription: Subscription,
  alert: { account_id?: string; policy_id: string; alert_type: string }
): MismatchField | undefined {
  // ANS's payload schemas don't require account_id, so only one that is sent must match.
  if (
    alert.account_id !== undefined &&
    normalizeUuid(alert.account_id) !== normalizeUuid(subscription.accountId)
  ) {
    return 'account_id'
  }
  if (normalizeUuid(alert.policy_id) !== normalizeUuid(subscription.policyId)) {
    return 'policy_id'
  }
  if (alert.alert_type !== subscription.alertType) {
    return 'alert_type'
  }
  return undefined
}

/**
 * The message ANS POSTs to a webhook URL before it creates a destination for
 * it, refusing the create unless it gets a 2xx. ANS delivers alerts to a
 * destination only through a policy and names it and the alert type, so the
 * check message is the one body with neither, whatever other keys ANS adds.
 */
function isDestinationCheck(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    !('policy_id' in body) &&
    !('alert_type' in body)
  )
}

export async function forwardAnsWebhook(
  request: Request,
  id: string,
  dependencies: BridgeDependencies
): Promise<CallbackResult> {
  const reader = (request.body as ReadableStream<Uint8Array> | null)?.getReader()
  if (!reader) {
    return { outcome: 'invalid_payload' }
  }
  const chunks: Array<Uint8Array> = []
  let size = 0
  let part = await reader.read()
  while (!part.done) {
    size += part.value.length
    if (size > MAX_EVENT_BYTES) {
      await reader.cancel()
      return { outcome: 'too_large' }
    }
    chunks.push(part.value)
    part = await reader.read()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  const input = new TextDecoder().decode(bytes)
  let raw: unknown
  try {
    raw = JSON.parse(input)
  } catch {
    return { outcome: 'invalid_payload' }
  }
  if (isDestinationCheck(raw)) {
    return { outcome: 'destination_check' }
  }
  const subscription = await dependencies.loadSubscription(id)
  if ('outcome' in subscription) {
    return subscription
  }
  const parsed = (EventPayloadSchemas[subscription.alertType] ?? AlertPayload).safeParse(raw)
  if (!parsed.success) {
    // Shape and failing paths only: alert values can hold customer data.
    console.log(
      JSON.stringify({
        event: 'mcp_events_payload_rejected',
        subscription: subscription.id,
        issues: issueLocations(parsed.error),
        shape: payloadShape(raw)
      })
    )
    return { outcome: 'invalid_payload' }
  }
  const alert = parsed.data
  const mismatch = mismatchedField(subscription, alert)
  if (mismatch) {
    return { outcome: 'mismatch', detail: mismatch }
  }
  const now = dependencies.now()
  const occurrenceTime = new Date(alert.ts * 1000)
  if (!Number.isFinite(occurrenceTime.getTime())) {
    return { outcome: 'invalid_payload' }
  }
  // ANS sets event_id once per alert and keeps it when it retries. A retry
  // won't add a missing one, so such an alert is acknowledged and dropped.
  if (!alert.event_id) {
    // Shape only: alert values can hold customer data.
    console.log(
      JSON.stringify({
        event: 'mcp_events_alert_dropped',
        subscription: subscription.id,
        shape: payloadShape(raw)
      })
    )
    return { outcome: 'missing_event_id' }
  }
  const eventId = `evt_${await digest(JSON.stringify([subscription.id, alert.event_id]))}`
  const body = JSON.stringify({
    eventId,
    name: `cloudflare.alert.${subscription.alertType}`,
    timestamp: occurrenceTime.toISOString(),
    data: alert,
    cursor: null
  })
  if (new TextEncoder().encode(body).length > MAX_EVENT_BYTES) {
    return { outcome: 'too_large' }
  }
  const startedAt = dependencies.now()
  try {
    CallbackUrl.parse(subscription.callbackUrl)
    const response = await dependencies.webhookFetch(subscription.callbackUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: await signedHeaders(subscription, eventId, body, now),
      body
    })
    await response.body?.cancel().catch(() => {})
    const attempt = {
      subscriberStatus: response.status,
      latencyMs: dependencies.now() - startedAt
    }
    if (response.ok) {
      return { outcome: 'delivered', ...attempt }
    }
    // The draft makes 410 and 413 non-retryable for this delivery only; the
    // subscription itself stays active. Acknowledge so ANS does not retry.
    if (response.status === 410 || response.status === 413) {
      return { outcome: 'dropped', ...attempt }
    }
    // Every other non-2xx (including redirects, which are never followed) is
    // retried. ANS owns retries, with backoff and bounded attempts.
    return { outcome: 'subscriber_error', ...attempt }
  } catch (error) {
    return {
      outcome: 'unreachable',
      detail: transportFailureReason(error) ?? 'other',
      latencyMs: dependencies.now() - startedAt
    }
  }
}
