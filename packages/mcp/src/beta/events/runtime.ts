import type { EventFields } from './event.js'
import type { Schema } from '../../schema.js'
import type {
  EventOccurrence,
  EventSpec,
  InferInput,
  PublishEventSpec,
  PublishOccurrence,
  PublishOptions,
  PublishResult,
  WebhookUnsubscribeReason
} from './event.js'

/**
 * Extension identifier for the MCP Events Beta extension (`io.modelcontextprotocol/events`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events' as const

/**
 * JSON-RPC error codes defined by the MCP Events Beta wire specification
 * (`modelcontextprotocol/ext-events` @ `c77b84395e`) and Streamable HTTP
 * routing header validation (SEP-2243).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
/**
 * Machine-readable error kinds for {@link EventError}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type EventErrorKind = 'forbidden' | 'resource_exhausted'

/**
 * Typed domain error thrown by event handlers to signal protocol-level
 * Forbidden (-32024) or ResourceExhausted (-32025) outcomes.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export class EventError extends Error {
  readonly kind: EventErrorKind
  readonly code: number
  readonly data?: Readonly<EventFields>

  constructor(
    kind: EventErrorKind,
    options?: {
      readonly message?: string
      readonly data?: Readonly<EventFields>
    }
  ) {
    const defaultMessage = kind === 'forbidden' ? 'Forbidden' : 'Resource exhausted'
    super(options?.message ?? defaultMessage)
    this.name = 'EventError'
    this.kind = kind
    this.code = kind === 'forbidden' ? EventErrorCode.Forbidden : EventErrorCode.ResourceExhausted
    if (options?.data !== undefined) {
      this.data = options.data
    }
  }
}

export const EventErrorCode = {
  /** HTTP routing header (`Mcp-Method`, `Mcp-Name`, or `Mcp-Param-*`) disagrees with request body. */
  HeaderMismatch: -32_020,
  /** Referenced event type or subscription does not exist. */
  NotFound: -32_023,
  /** Authenticated principal is not permitted or access was revoked. */
  Forbidden: -32_024,
  /** Server-imposed limit or quota was reached. */
  ResourceExhausted: -32_025,
  /** Requested delivery mode or capability is not supported for this event. */
  Unsupported: -32_026,
  /** Webhook callback endpoint failed verification or could not be reached. */
  CallbackEndpointError: -32_027
} as const

/**
 * Input passed to `EventRuntime.publish(...)` after payload validation.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimePublishInput {
  readonly occurrence: EventOccurrence
  /** Optional subscription ID scoping this occurrence to a single subscription. */
  readonly subscriptionId?: string
}

/**
 * Input passed to `EventRuntime.poll(...)` for journal-backed `events/poll`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimePollInput {
  readonly event: string
  readonly cursor: string | null
  readonly maxAgeMs?: number
  readonly maxEvents?: number
  /** Canonical JSON representation of validated filter arguments for hub-side poll filtering. */
  readonly canonicalArgs?: string
  /** Pure routing predicate from the event's `matches` hook. */
  readonly matches?: (occurrence: EventOccurrence) => boolean
  /** Resolved principal identifier for the live request, if authenticated. */
  readonly principal?: string
}

/**
 * Result returned by `EventRuntime.poll(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimePollResult {
  readonly events: ReadonlyArray<EventOccurrence>
  readonly cursor: string | null
  readonly truncated: boolean
  readonly hasMore: boolean
  readonly nextPollMs?: number
}

/**
 * A single event occurrence delivered on an open push stream, paired with the
 * cursor position after this occurrence (or `null` when replay is unsupported).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeStreamEvent {
  readonly occurrence: EventOccurrence
  readonly cursor: string | null
}

/**
 * Recoverable error reported on an open push stream (`notifications/events/error`).
 * The stream remains open after a recoverable error.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeStreamError {
  readonly code: number
  readonly message: string
  readonly data?: Readonly<EventFields>
}

/**
 * Terminal error ending an open push stream (`notifications/events/terminated`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeStreamTermination {
  readonly code: number
  readonly message: string
  readonly data?: Readonly<EventFields>
}

/**
 * Input passed to `EventRuntime.openStream(...)` for live `events/stream` delivery.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeStreamInput {
  readonly event: string
  readonly cursor: string | null
  readonly maxAgeMs?: number
  /** Client-suggested heartbeat interval in milliseconds, if supplied. */
  readonly heartbeatMs?: number
  /** Canonical JSON representation of validated filter arguments for hub-side stream filtering. */
  readonly canonicalArgs?: string
  /** Pure routing predicate from the event's `matches` hook. */
  readonly matches?: (occurrence: EventOccurrence) => boolean
  /** Resolved principal identifier for the live request, if authenticated. */
  readonly principal?: string
  /** Aborts when the client disconnects or cancels the `events/stream` request. */
  readonly signal: AbortSignal
  /** Invoked for each matching live occurrence after the initial replay snapshot. */
  readonly onEvent: (item: RuntimeStreamEvent) => void | Promise<void>
  /** Invoked when a recoverable error occurs while keeping the stream open. */
  readonly onError?: (error: RuntimeStreamError) => void | Promise<void>
  /** Invoked when the runtime terminates the stream (e.g. revocation). */
  readonly onTerminated: (termination: RuntimeStreamTermination) => void | Promise<void>
  /**
   * Optional callback invoked when the underlying runtime stream closes
   * unexpectedly without a terminal error (e.g. Durable Object eviction or EOF),
   * allowing the outer `events/stream` response to close cleanly so clients can
   * reconnect from their last cursor.
   */
  readonly onClose?: () => void | Promise<void>
}

/**
 * Handle returned by `EventRuntime.openStream(...)` once the replay snapshot and
 * live listener are atomically established.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeStreamHandle {
  /** Initial cursor reported in `notifications/events/active`. */
  readonly cursor: string | null
  /** True if delivery started later than the supplied cursor. */
  readonly truncated: boolean
  /** Authoritative heartbeat interval in milliseconds granted for this stream. */
  readonly heartbeatMs: number
  /** Matching retained occurrences to replay immediately after `active`, in order. */
  readonly replay: ReadonlyArray<RuntimeStreamEvent>
  /** Returns the latest safe cursor for periodic `notifications/events/heartbeat` frames. */
  currentCursor(): string | null
  /** Unsubscribes and releases stream resources (idempotent). */
  close(): void | Promise<void>
}

/**
 * Fixed error category strings defined by the MCP Events Beta wire spec for
 * `CallbackEndpointError` (`-32027`) `data.reason` and `deliveryStatus.lastError`.
 * Never echo raw receiver response bodies, headers, or status lines.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type CallbackErrorReason =
  | 'connection_refused'
  | 'timeout'
  | 'tls_error'
  | 'http_4xx'
  | 'http_5xx'
  | 'challenge_failed'

/**
 * Context passed to {@link WebhookEgress.fetch} for outbound verification and
 * event delivery requests.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookEgressContext {
  readonly eventName: string
  readonly subscriptionId?: string
  readonly purpose: 'verification' | 'delivery'
}

/**
 * Outbound HTTP adapter seam used for every webhook verification challenge and
 * delivery POST (never bare global `fetch`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookEgress {
  fetch(request: Request, context: WebhookEgressContext): Promise<Response>
}

/**
 * Additional Authenticated Data (AAD) bound when encrypting/decrypting a
 * subscription's `whsec_` signing secret at rest.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface SecretAad {
  readonly serverName: string
  readonly subscriptionId: string
  readonly kid?: string
}

/**
 * Encrypted webhook signing secret payload produced by {@link SecretCipher.encrypt}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface SealedSecret {
  readonly v: 1
  readonly alg: string
  readonly iv: string
  readonly ciphertext: string
  readonly kid?: string
}

/**
 * Encryption-at-rest adapter seam for webhook `whsec_` signing secrets.
 * Runtimes MUST NEVER store plaintext `whsec_` secrets or user OAuth tokens.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface SecretCipher {
  encrypt(plaintext: Uint8Array, aad: SecretAad): Promise<SealedSecret>
  decrypt(sealed: SealedSecret, aad: SecretAad): Promise<Uint8Array>
}

/**
 * Delivery health summary optionally returned in `events/subscribe` refresh
 * responses per `modelcontextprotocol/ext-events` (`c77b84395e`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookDeliveryStatus {
  readonly active: boolean
  readonly lastDeliveryAt: string | null
  readonly lastError: CallbackErrorReason | null
  readonly failedSince?: string
  readonly throttled?: boolean
  readonly retryAfterMs?: number
}

/**
 * Input passed to `EventRuntime.subscribe(...)` for `events/subscribe`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeSubscribeInput {
  readonly subscriptionId: string
  readonly principal: string
  readonly event: string
  readonly canonicalArgs: string
  /** Canonicalized HTTPS callback URL. */
  readonly url: string
  /** Validated raw secret bytes decoded from `whsec_...` (24-64 bytes). */
  readonly secret: Uint8Array
  readonly cursor: string | null
  readonly maxAgeMs?: number
  /** Authoritative subscription expiry in epoch ms, or `null` for no expiry. */
  readonly expiresAtMs: number | null
  /** Optional server name used for `SecretAad` binding when runtime omits its own. */
  readonly serverName?: string
  /** Pure routing predicate from the event's `matches` hook. */
  readonly matches?: (occurrence: EventOccurrence) => boolean
  /**
   * Optional hook run AFTER callback verification succeeds and BEFORE persisting
   * and activating the subscription. Throwing aborts subscribe cleanly.
   */
  readonly beforeActivate?: () => void | Promise<void>
  /**
   * Optional credentialless cleanup hook invoked by the runtime on background
   * teardowns (activation rollback, TTL expiry, or revocation).
   * Interactive `events/unsubscribe` invokes the event's `onUnsubscribe` hook
   * directly in the extension with the live `HandleContext`.
   */
  readonly onUnsubscribe?: (input: {
    readonly subscriptionId: string
    readonly reason: WebhookUnsubscribeReason
  }) => void | Promise<void>
}

/**
 * Result returned by `EventRuntime.subscribe(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeSubscribeResult {
  readonly id: string
  readonly cursor: string | null
  readonly truncated: boolean
  readonly deliveryStatus?: WebhookDeliveryStatus
}

/**
 * Input passed to `EventRuntime.unsubscribe(...)` for `events/unsubscribe`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeUnsubscribeInput {
  readonly subscriptionId: string
  readonly principal: string
  readonly event: string
  readonly canonicalArgs: string
  readonly url: string
}

/**
 * Result returned by `EventRuntime.unsubscribe(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeUnsubscribeResult {
  readonly removed: boolean
}

/**
 * Filter passed to `server.events.revoke(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type RevokeOptions = (
  | {
      /** Exact principal identifier whose access is being revoked. */
      readonly principal: string
      readonly principalPrefix?: never
    }
  | {
      /** Non-empty principal prefix whose matching principals are revoked (e.g. org-wide disconnect `org-user/<orgId>/`). */
      readonly principalPrefix: string
      readonly principal?: never
    }
) & {
  /** Optional event name or specification; omit to revoke across all events. */
  readonly event?: string | EventSpec
  /** Optional human-readable revocation reason surfaced in termination payloads. */
  readonly reason?: string
}

/**
 * Normalized input passed to `EventRuntime.revoke(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type RuntimeRevokeInput = (
  | { readonly principal: string; readonly principalPrefix?: never }
  | { readonly principalPrefix: string; readonly principal?: never }
) & {
  readonly event?: string
  readonly reason?: string
}

/**
 * Result returned by `EventRuntime.revoke(...)` and `server.events.revoke(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RevokeResult {
  /** Number of active subscriptions or streams terminated by this revocation. */
  readonly revokedCount: number
}

/**
 * Metadata bound from `createServer` into an {@link EventRuntime} so
 * distributed runtimes (such as `workersEventRuntime`) can re-evaluate
 * `matches` from persisted canonical arguments, invoke credentialless
 * `onUnsubscribe` hooks across restarts, and fan out `revoke({ principal })`
 * across all registered event partitions.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface RuntimeBoundEvent {
  readonly name: string
  /**
   * Synchronously re-evaluates the event's `matches` predicate against
   * persisted canonical JSON arguments and a canonical occurrence. Omitted
   * when the event defines no `matches` predicate (broadcast match).
   */
  readonly matchCanonicalArgs?: (canonicalArgs: string, occurrence: EventOccurrence) => boolean
  /**
   * Optional credentialless cleanup hook (`delivery.webhook.onUnsubscribe`)
   * invoked on background teardowns (TTL expiry or revocation) with
   * parsed stored arguments and teardown reason (no `HandleContext`).
   */
  readonly onUnsubscribe?: (input: {
    readonly subscriptionId: string
    readonly event: string
    readonly args: unknown
    readonly reason: WebhookUnsubscribeReason
  }) => void | Promise<void>
}

/**
 * Infrastructure-neutral state and delivery runtime boundary for MCP Events.
 * Defaults to `memoryEventRuntime()` when omitted on `createServer`.
 *
 * Implementations MUST NOT persist user OAuth tokens.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventRuntime {
  /** Optional configured server name (inherited by `createEventsExtension` when `serverName` is omitted). */
  readonly serverName?: string
  /** Optional clock source in epoch milliseconds (defaults to `Date.now()`). */
  now?(): number
  /**
   * Optional lifecycle hook invoked once by `createServer` with all
   * registered publish-fed event definitions so the runtime can rehydrate
   * `matches` / `onUnsubscribe` hooks and discover partitions for `revoke()`.
   */
  bindEvents?(
    events: ReadonlyArray<RuntimeBoundEvent>,
    options?: { readonly serverName?: string }
  ): void
  /** Records a validated occurrence in the event journal. */
  publish(input: RuntimePublishInput): Promise<PublishResult>
  /** Reads occurrences after `cursor` for a journal-backed `events/poll` request. */
  poll(input: RuntimePollInput): Promise<RuntimePollResult>
  /**
   * Optional live push streaming seam for `events/stream`. When omitted,
   * `'push'` is not advertised in `events/list` and `events/stream` returns
   * `-32026 Unsupported`.
   */
  openStream?(input: RuntimeStreamInput): Promise<RuntimeStreamHandle>
  /**
   * Optional dynamic capability check indicating whether webhook delivery is
   * currently configured on this runtime (used by lazy runtimes so
   * `events/list` omits `'webhook'` when webhook bindings are absent).
   */
  supportsWebhook?(): boolean
  /**
   * Optional webhook subscription seam for `events/subscribe`. When omitted,
   * `'webhook'` is not advertised in `events/list` and `events/subscribe`
   * returns `-32026 Unsupported`.
   */
  subscribe?(input: RuntimeSubscribeInput): Promise<RuntimeSubscribeResult>
  /**
   * Optional webhook teardown seam for `events/unsubscribe`.
   */
  unsubscribe?(input: RuntimeUnsubscribeInput): Promise<RuntimeUnsubscribeResult>
  /**
   * Optional lookup indicating whether an active (non-expired) webhook
   * subscription exists for `(subscriptionId, principal, event)`, used to select
   * `authorize` action `'refresh'` vs `'subscribe'`.
   */
  hasActiveSubscription?(input: {
    readonly subscriptionId: string
    readonly principal: string
    readonly event: string
  }): Promise<boolean>
  /** Revokes active subscriptions/streams for a principal (and optional event). */
  revoke(input: RuntimeRevokeInput): Promise<RevokeResult>
}

/**
 * Event publishing and revocation API exposed as `server.events` on
 * `WorkersMcpServer`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface ServerEvents {
  /**
   * Validates `occurrence.data` against `event.payloadSchema`, appends the
   * canonical occurrence to the configured `EventRuntime`, and resolves once
   * recorded. Pure direct-pull events (without `push` or `webhook`) cannot be
   * passed to `publish`.
   *
   * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
   */
  publish<Payload extends Schema>(
    event: PublishEventSpec<Payload>,
    occurrence: PublishOccurrence<InferInput<Payload>>,
    options?: PublishOptions
  ): Promise<PublishResult>

  /**
   * Revokes access for a principal (across all events or one event),
   * delegating termination to the configured `EventRuntime`.
   *
   * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
   */
  revoke(options: RevokeOptions): Promise<RevokeResult>
}
