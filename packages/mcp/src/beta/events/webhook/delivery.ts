import type { EventFields } from '../event.js'
import type { CallbackErrorReason, WebhookEgress } from '../runtime.js'
import { DEFAULT_DELIVERY_TIMEOUT_MS, encodeBase64Url } from '../shared.js'
import {
  DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES,
  buildSignedWebhookRequest,
  constantTimeEqualString,
  mintWebhookId
} from './signing.js'
import { validateAndCanonicalizeWebhookUrl } from './url.js'

const MAX_VERIFICATION_RESPONSE_BYTES = 4096
/** Minimum retry delay floor (60s) applied on HTTP 429 or delivery timeout. */
export const MIN_RATE_LIMIT_RETRY_DELAY_MS = 60_000
const TIMEOUT_ERROR_RE = /TIMEOUT|TIMEDOUT|ABORT/i
const TLS_ERROR_RE = /TLS|SSL|CERT|DEPTH_ZERO_SELF_SIGNED|UNABLE_TO_VERIFY_LEAF|ERR_TLS/i
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

/**
 * Webhook challenge handshake control envelope.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookVerificationEnvelope {
  readonly type: 'verification'
  readonly challenge: string
}

/**
 * Webhook cursor-gap control envelope.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookGapEnvelope {
  readonly type: 'gap'
  readonly cursor: string | null
}

/**
 * Webhook subscription-termination control envelope.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookTerminatedEnvelope {
  readonly type: 'terminated'
  readonly error: {
    readonly code: number
    readonly message: string
    readonly data?: Readonly<EventFields>
  }
}

/**
 * Union of non-event webhook control envelopes defined by `modelcontextprotocol/ext-events`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookControlEnvelope =
  | WebhookVerificationEnvelope
  | WebhookGapEnvelope
  | WebhookTerminatedEnvelope

/**
 * Webhook event delivery body (`EventOccurrence` with safe-watermark `cursor`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookEventBody {
  readonly eventId: string
  readonly name: string
  readonly timestamp: string
  readonly data: object
  readonly cursor: string | null
  readonly _meta?: Readonly<EventFields>
}

/**
 * Classification of a single webhook delivery attempt.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookDeliveryAttemptResult =
  | { readonly outcome: 'ok'; readonly status?: number }
  | {
      readonly outcome: 'retry'
      readonly reason: CallbackErrorReason
      readonly status?: number
      readonly retryAfterMs?: number
    }
  | { readonly outcome: 'fail'; readonly reason: CallbackErrorReason; readonly status?: number }

/**
 * Parses an HTTP `Retry-After` header value (integer seconds or HTTP-date)
 * into a non-negative delay in milliseconds relative to `nowMs`.
 *
 * @internal
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs = Date.now()
): number | undefined {
  if (typeof header !== 'string') {
    return undefined
  }
  const trimmed = header.trim()
  if (trimmed.length === 0) {
    return undefined
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    const ms = seconds * 1000
    return Number.isSafeInteger(ms) ? ms : Number.isFinite(ms) ? Number.MAX_SAFE_INTEGER : undefined
  }
  if (!/[a-zA-Z]/.test(trimmed)) {
    return undefined
  }
  const parsedMs = Date.parse(trimmed)
  if (Number.isNaN(parsedMs)) {
    return undefined
  }
  return Math.max(0, parsedMs - nowMs)
}

/**
 * Input to {@link computeWebhookRetryDelayMs}.
 *
 * @internal
 */
export interface ComputeWebhookRetryDelayInput {
  readonly baseDelayMs: number
  /** 1-based retry attempt number (`1` = first retry after initial failure). */
  readonly attempt: number
  readonly status?: number
  readonly reason?: CallbackErrorReason
  readonly retryAfterMs?: number
  /** Symmetric jitter ratio (e.g. `0.2` for `±20%`, `0` for deterministic). Defaults to `0`. */
  readonly jitterFactor?: number
  /** Optional RNG returning `[0, 1)` for deterministic jitter tests. Defaults to `Math.random`. */
  readonly random?: () => number
}

/**
 * Computes the next webhook retry delay in milliseconds:
 * - Exponential backoff: `baseDelayMs * 2 ** (attempt - 1)`
 * - Minimum 60s floor on HTTP `429` or `timeout`
 * - `Retry-After` clamped to `[computedBase, computedBase * 2]`
 * - Optional symmetric jitter (`±jitterFactor`, e.g. `0.2` for `±20%`)
 *
 * @internal
 */
export function computeWebhookRetryDelayMs(input: ComputeWebhookRetryDelayInput): number {
  const exp = Math.min(Math.max(0, input.attempt - 1), 30)
  const expDelayMs = input.baseDelayMs * 2 ** exp
  const needsFloor = input.status === 429 || input.reason === 'timeout'
  const computedBase = needsFloor ? Math.max(expDelayMs, MIN_RATE_LIMIT_RETRY_DELAY_MS) : expDelayMs

  let delayMs = computedBase
  if (
    input.retryAfterMs !== undefined &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs >= 0
  ) {
    delayMs = Math.min(Math.max(input.retryAfterMs, computedBase), computedBase * 2)
  }

  const jitterFactor = input.jitterFactor ?? 0
  if (jitterFactor > 0) {
    const r = (input.random ?? Math.random)()
    const clampedR = Math.min(Math.max(r, 0), 1)
    const multiplier = 1 + (clampedR * 2 - 1) * jitterFactor
    delayMs = Math.round(delayMs * multiplier)
  }

  const minDelayMs = needsFloor ? MIN_RATE_LIMIT_RETRY_DELAY_MS : 0
  return Math.max(minDelayMs, delayMs)
}

function readErrorCode(value: unknown): string {
  if (typeof value !== 'object' || value === null) {
    return ''
  }
  const code = (value as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : ''
}

/**
 * Maps a thrown transport/fetch error onto a fixed {@link CallbackErrorReason}
 * without leaking raw error text or receiver details.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function classifyFetchError(error: unknown, timedOut: boolean): CallbackErrorReason {
  if (timedOut) {
    return 'timeout'
  }
  if (error instanceof Error) {
    const cause = (error as { readonly cause?: unknown }).cause
    const code = readErrorCode(error) || readErrorCode(cause)
    const combined = `${error.name} ${error.message} ${code}`
    if (TIMEOUT_ERROR_RE.test(combined)) {
      return 'timeout'
    }
    if (TLS_ERROR_RE.test(combined)) {
      return 'tls_error'
    }
  }
  return 'connection_refused'
}

/**
 * Classifies an HTTP response to a webhook event or control delivery per
 * `modelcontextprotocol/ext-events` (`c77b84395e`):
 * - `2xx` -> acknowledged (`ok`)
 * - `3xx` -> redirect rejected (`fail`, `http_4xx`)
 * - `408`, `425`, `429` -> transient retryable (`retry`, `http_4xx`)
 * - `410`, `413`, other `4xx` -> non-retryable (`fail`, `http_4xx`, never terminates subscription)
 * - `5xx` -> transient retryable (`retry`, `http_5xx`)
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function classifyDeliveryResponse(
  response: Response,
  nowMs = Date.now()
): WebhookDeliveryAttemptResult {
  const { status } = response
  if (response.redirected) {
    return { outcome: 'fail', reason: 'http_4xx', status }
  }
  if (status >= 200 && status < 300) {
    return { outcome: 'ok', status }
  }
  const isRetryable4xx = status === 408 || status === 425 || status === 429
  if (isRetryable4xx || (status >= 500 && status < 600)) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), nowMs)
    return {
      outcome: 'retry',
      reason: isRetryable4xx ? 'http_4xx' : 'http_5xx',
      status,
      ...(retryAfterMs !== undefined && { retryAfterMs })
    }
  }
  return { outcome: 'fail', reason: 'http_4xx', status }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string | undefined> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {})
    throw signal.reason ?? new Error('Aborted')
  }
  if (!response.body) {
    const text = await response.text()
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Aborted')
    }
    return utf8Encoder.encode(text).byteLength <= maxBytes ? text : undefined
  }
  const reader = response.body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0

  let abortReject: ((reason: unknown) => void) | undefined
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        abortReject = reject
      })
    : undefined
  void abortPromise?.catch(() => {})
  const onAbort = () => {
    void reader.cancel().catch(() => {})
    abortReject?.(signal?.reason ?? new Error('Aborted'))
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>
      if (abortPromise) {
        const readPromise = reader.read()
        void readPromise.catch(() => {})
        readResult = await Promise.race([readPromise, abortPromise])
      } else {
        readResult = await reader.read()
      }
      if (readResult.done) {
        break
      }
      total += readResult.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(readResult.value)
    }
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
    return undefined
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // Ignore releaseLock errors when the stream was cancelled or already released.
    }
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return utf8Decoder.decode(combined)
  } catch {
    return undefined
  }
}

/**
 * Generates a 32-byte CSPRNG challenge nonce encoded as unpadded base64url.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function generateVerificationChallenge(): string {
  const random = new Uint8Array(32)
  crypto.getRandomValues(random)
  return encodeBase64Url(random)
}

interface SignedPostInput {
  readonly egress: WebhookEgress
  readonly url: string
  readonly eventName: string
  readonly subscriptionId: string
  readonly webhookId: string
  readonly timestampSec: number
  readonly secret: Uint8Array
  readonly rawBody: string
  readonly timeoutMs?: number
}

async function executeSignedPost<T, E = T>(
  input: SignedPostInput,
  purpose: 'verification' | 'delivery',
  onResponse: (
    response: Response,
    ctx: { readonly signal: AbortSignal; readonly didTimeout: () => boolean }
  ) => Promise<T>,
  onFetchError: (reason: CallbackErrorReason) => E
): Promise<T | E> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      : undefined

  try {
    const request = await buildSignedWebhookRequest({
      url: input.url,
      subscriptionId: input.subscriptionId,
      webhookId: input.webhookId,
      timestampSec: input.timestampSec,
      secret: input.secret,
      rawBody: input.rawBody,
      signal: controller.signal
    })
    const response = await input.egress.fetch(request, {
      eventName: input.eventName,
      subscriptionId: input.subscriptionId,
      purpose
    })
    return await onResponse(response, { signal: controller.signal, didTimeout: () => timedOut })
  } catch (error) {
    return onFetchError(classifyFetchError(error, timedOut))
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

/**
 * Executes a synchronous challenge handshake verification POST via
 * {@link WebhookEgress}, verifying that the endpoint responds `2xx` with a JSON
 * object echoing the exact `challenge` nonce in constant time.
 *
 * Never leaks receiver response bodies, headers, or status lines.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function verifyWebhookEndpoint(input: {
  readonly egress: WebhookEgress
  readonly url: string
  readonly eventName: string
  readonly subscriptionId: string
  readonly timestampSec: number
  readonly secret: Uint8Array
  readonly timeoutMs?: number
  readonly challenge?: string
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: CallbackErrorReason }> {
  const challenge = input.challenge ?? generateVerificationChallenge()
  const envelope: WebhookVerificationEnvelope = { type: 'verification', challenge }
  return executeSignedPost(
    { ...input, webhookId: mintWebhookId('verification'), rawBody: JSON.stringify(envelope) },
    'verification',
    async (response, { signal, didTimeout }) => {
      if (response.redirected || response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => {})
        return { ok: false, reason: 'challenge_failed' }
      }
      const text = await readBoundedText(response, MAX_VERIFICATION_RESPONSE_BYTES, signal)
      if (didTimeout()) {
        return { ok: false, reason: 'timeout' }
      }
      if (text === undefined) {
        return { ok: false, reason: 'challenge_failed' }
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return { ok: false, reason: 'challenge_failed' }
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: 'challenge_failed' }
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Inspect the object fields after the runtime shape check.
      const record = parsed as EventFields
      // Reject dumb echo servers that reflect `{"type":"verification","challenge":"..."}` verbatim.
      if (
        Object.hasOwn(record, 'type') ||
        typeof record.challenge !== 'string' ||
        !constantTimeEqualString(record.challenge, challenge)
      ) {
        return { ok: false, reason: 'challenge_failed' }
      }
      return { ok: true }
    },
    (reason) => ({ ok: false, reason })
  )
}

/**
 * Signs and sends a single webhook delivery attempt (event or control envelope)
 * through {@link WebhookEgress}, enforcing the payload byte cap, `redirect: 'manual'`,
 * and fixed {@link CallbackErrorReason} classification.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function sendWebhookDelivery(input: {
  readonly egress: WebhookEgress
  readonly url: string
  readonly eventName: string
  readonly subscriptionId: string
  readonly webhookId: string
  readonly timestampSec: number
  readonly secret: Uint8Array
  readonly rawBody: string
  readonly maxPayloadBytes?: number
  readonly timeoutMs?: number
  readonly nowMs?: number
}): Promise<WebhookDeliveryAttemptResult> {
  if (!validateAndCanonicalizeWebhookUrl(input.url).ok) {
    return { outcome: 'fail', reason: 'http_4xx' }
  }
  const maxPayloadBytes = input.maxPayloadBytes ?? DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES
  if (utf8Encoder.encode(input.rawBody).byteLength > maxPayloadBytes) {
    return { outcome: 'fail', reason: 'http_4xx' }
  }
  return executeSignedPost(
    input,
    'delivery',
    async (response) => {
      const result = classifyDeliveryResponse(response, input.nowMs ?? Date.now())
      await response.body?.cancel().catch(() => {})
      return result
    },
    (reason) => ({ outcome: 'retry', reason })
  )
}
