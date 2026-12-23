import { decodeBase64, encodeBase64 } from '../../../openapi/bytes.js'
import { CONTROL_CHARS, encodeBase64Url, toArrayBufferView } from '../shared.js'
export { DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES } from '../shared.js'

/**
 * Standard Webhooks v1.0.0 message identifier header (`webhook-id`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const STANDARD_WEBHOOK_ID_HEADER = 'webhook-id'

/**
 * Standard Webhooks v1.0.0 Unix epoch seconds timestamp header (`webhook-timestamp`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const STANDARD_WEBHOOK_TIMESTAMP_HEADER = 'webhook-timestamp'

/**
 * Standard Webhooks v1.0.0 signature header (`webhook-signature`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const STANDARD_WEBHOOK_SIGNATURE_HEADER = 'webhook-signature'

/**
 * MCP Events subscription routing header (`X-MCP-Subscription-Id`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const MCP_SUBSCRIPTION_ID_HEADER = 'X-MCP-Subscription-Id'

const utf8Encoder = new TextEncoder()

/**
 * Mints a high-entropy, header-safe `webhook-id` value containing only ASCII
 * letters, digits, `_`, and `-` (never `.` and never derived from `eventId`).
 *
 * Control envelopes use the spec-mandated form `msg_<type>_<random>`; event
 * deliveries use `msg_<random>`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function mintWebhookId(controlType?: 'verification' | 'gap' | 'terminated'): string {
  const random = new Uint8Array(18)
  crypto.getRandomValues(random)
  const token = encodeBase64Url(random)
  return controlType ? `msg_${controlType}_${token}` : `msg_${token}`
}

/**
 * Constant-time equality comparison for two byte arrays.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.byteLength ^ b.byteLength
  const len = Math.max(a.byteLength, b.byteLength)
  for (let i = 0; i < len; i += 1) {
    const byteA = a[i] ?? 0
    const byteB = b[i] ?? 0
    diff |= byteA ^ byteB
  }
  return diff === 0
}

/**
 * Constant-time equality comparison for two UTF-8 strings (used to verify
 * echoed webhook challenge nonces and HMAC signatures).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function constantTimeEqualString(a: string, b: string): boolean {
  return constantTimeEqual(utf8Encoder.encode(a), utf8Encoder.encode(b))
}

function isValidWebhookId(webhookId: string): boolean {
  return (
    typeof webhookId === 'string' &&
    webhookId.length > 0 &&
    !webhookId.includes('.') &&
    webhookId.trim() === webhookId &&
    !CONTROL_CHARS.test(webhookId)
  )
}

function assertValidWebhookId(webhookId: string): void {
  if (!isValidWebhookId(webhookId)) {
    throw new RangeError(
      'webhookId must be a non-empty string without ".", leading/trailing whitespace, or control characters'
    )
  }
}

function buildSignedContentBytes(
  webhookId: string,
  timestampSec: string | number,
  rawBody: string | Uint8Array
): Uint8Array<ArrayBuffer> {
  const prefix = utf8Encoder.encode(`${webhookId}.${String(timestampSec)}.`)
  const bodyBytes = typeof rawBody === 'string' ? utf8Encoder.encode(rawBody) : rawBody
  const combined = new Uint8Array(prefix.byteLength + bodyBytes.byteLength)
  combined.set(prefix, 0)
  combined.set(bodyBytes, prefix.byteLength)
  return combined
}

async function computeHmacSha256(
  secret: Uint8Array,
  data: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, data)
  return new Uint8Array(sig)
}

function assertValidTimestampSec(timestampSec: number): void {
  if (typeof timestampSec !== 'number' || !Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    throw new RangeError('timestampSec must be a non-negative integer Unix epoch second')
  }
}

/**
 * Computes a Standard Webhooks v1.0.0 symmetric `v1,<base64>` HMAC-SHA256
 * signature over `${webhookId}.${timestampSec}.${rawBody}`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function signStandardWebhook(input: {
  readonly secret: Uint8Array
  readonly webhookId: string
  readonly timestampSec: number
  readonly rawBody: string | Uint8Array
}): Promise<string> {
  assertValidWebhookId(input.webhookId)
  assertValidTimestampSec(input.timestampSec)
  const signedBytes = buildSignedContentBytes(input.webhookId, input.timestampSec, input.rawBody)
  const mac = await computeHmacSha256(input.secret, signedBytes)
  return `v1,${encodeBase64(mac)}`
}

/**
 * Verifies a Standard Webhooks v1.0.0 `webhook-signature` header against one
 * secret using constant-time byte comparison across all space-delimited `v1,`
 * entries.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function verifyStandardWebhookSignature(input: {
  readonly secret: Uint8Array
  readonly webhookId: string
  readonly timestampSec: string | number
  readonly rawBody: string | Uint8Array
  readonly signatureHeader: string
}): Promise<boolean> {
  if (!isValidWebhookId(input.webhookId)) {
    return false
  }
  if (typeof input.timestampSec === 'string') {
    if (!/^\d+$/.test(input.timestampSec)) {
      return false
    }
  } else if (
    typeof input.timestampSec !== 'number' ||
    !Number.isSafeInteger(input.timestampSec) ||
    input.timestampSec < 0
  ) {
    return false
  }
  const signedBytes = buildSignedContentBytes(input.webhookId, input.timestampSec, input.rawBody)
  const expected = await computeHmacSha256(input.secret, signedBytes)
  const candidates = input.signatureHeader.trim().split(/\s+/)
  let matched = false
  for (const candidate of candidates) {
    if (!candidate.startsWith('v1,')) {
      continue
    }
    try {
      const provided = decodeBase64(candidate.slice(3))
      if (constantTimeEqual(expected, provided)) {
        matched = true
      }
    } catch {
      // Ignore malformed signature entries and keep checking remaining signatures.
    }
  }
  return matched
}

/**
 * Constructs a signed Standard Webhooks v1.0.0 `POST` {@link Request} with
 * `redirect: 'manual'`, `Content-Type: application/json`, Standard Webhooks
 * headers, and `X-MCP-Subscription-Id`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function buildSignedWebhookRequest(input: {
  readonly url: string
  readonly subscriptionId: string
  readonly webhookId: string
  readonly timestampSec: number
  readonly secret: Uint8Array
  readonly rawBody: string
  readonly signal?: AbortSignal
}): Promise<Request> {
  const signature = await signStandardWebhook({
    secret: input.secret,
    webhookId: input.webhookId,
    timestampSec: input.timestampSec,
    rawBody: input.rawBody
  })

  const headers = new Headers({
    'Content-Type': 'application/json',
    [STANDARD_WEBHOOK_ID_HEADER]: input.webhookId,
    [STANDARD_WEBHOOK_TIMESTAMP_HEADER]: String(input.timestampSec),
    [STANDARD_WEBHOOK_SIGNATURE_HEADER]: signature,
    [MCP_SUBSCRIPTION_ID_HEADER]: input.subscriptionId
  })

  return new Request(input.url, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: input.rawBody,
    ...(input.signal !== undefined && { signal: input.signal })
  })
}
