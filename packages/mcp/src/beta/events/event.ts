// EventFields is the schema-neutral fallback for generic event arguments and metadata.
/* oxlint-disable quality/no-unsafe-dictionary-type */
/** Raw event fields and the fallback for definitions without an inferred schema.
 * Values remain unknown until the event's own schema validates them. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Schema authors determine field names and value types.
export type EventFields = Record<string, unknown>

import type { Icon, StandardSchemaV1, StandardSchemaWithJSON } from '@modelcontextprotocol/server'
import type { HandleContext } from '../../context.js'
import type { Schema } from '../../schema.js'

/**
 * The input type accepted by a schema: its Standard Schema input type, or any
 * plain object (including TypeScript `interface` types without index
 * signatures) for JSON Schema definitions.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type InferInput<S extends Schema> = S extends StandardSchemaWithJSON
  ? StandardSchemaV1.InferInput<S>
  : object

/**
 * The output type produced after validating a schema: its Standard Schema
 * output type, or a plain JSON object for JSON Schema definitions.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type InferOutput<S extends Schema> = S extends StandardSchemaWithJSON
  ? StandardSchemaV1.InferOutput<S>
  : EventFields

/**
 * Delivery modes defined by the MCP Events Beta extension (`io.modelcontextprotocol/events`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type EventDeliveryMode = 'poll' | 'push' | 'webhook'

/**
 * Return value of a delivery `authorize` hook. Returning `false` or
 * `{ allow: false, reason? }` denies the request with `-32024 Forbidden`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type EventAuthorizeResult =
  | boolean
  | {
      readonly allow: true
      readonly reason?: never
    }
  | {
      readonly allow: false
      /** Optional human-readable denial message surfaced in `-32024 Forbidden`. */
      readonly reason?: string
    }

/**
 * Input passed to a `delivery.poll` {@link PollAuthorizer} hook after
 * `inputSchema` validation succeeds.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PollAuthorizeInput<Args = object> {
  readonly args: Args
}

/**
 * Consumer-owned authorization hook configured on `delivery.poll` and executed
 * on live `events/poll` requests after argument validation.
 * Throwing a `Response` (such as via `stepUp(ctx, ...)`) answers the HTTP
 * request with that response; throwing an explicit `ProtocolError` propagates
 * as-is; a non-challenge `ToolError` becomes `-32603 Internal error`; returning
 * `false` or `{ allow: false, reason? }` denies with `-32024 Forbidden`; any other
 * thrown error fails closed as `-32024 Forbidden`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type PollAuthorizer<Args = EventFields> = (
  input: PollAuthorizeInput<Args>,
  context: HandleContext
) => EventAuthorizeResult | Promise<EventAuthorizeResult>

/**
 * Input passed to a `delivery.push` {@link PushAuthorizer} hook after
 * `inputSchema` validation succeeds.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PushAuthorizeInput<Args = object> {
  readonly args: Args
}

/**
 * Return value of a `delivery.push` {@link PushAuthorizer} hook. Returning
 * `false` or `{ allow: false, reason? }` denies the request with
 * `-32024 Forbidden`. Returning `{ allow: true, maxDurationMs?, expiresAtMs? }`
 * optionally bounds the lifetime of the open SSE stream.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type PushAuthorizeResult =
  | boolean
  | {
      readonly allow: true
      /** Optional maximum stream duration in milliseconds. */
      readonly maxDurationMs?: number
      /** Optional absolute expiry timestamp in epoch milliseconds. */
      readonly expiresAtMs?: number
      readonly reason?: never
    }
  | {
      readonly allow: false
      /** Optional human-readable denial message surfaced in `-32024 Forbidden`. */
      readonly reason?: string
      readonly maxDurationMs?: never
      readonly expiresAtMs?: never
    }

/**
 * Consumer-owned authorization hook configured on `delivery.push` and executed
 * on live `events/stream` requests after argument validation and before SSE
 * upgrade. Throwing a `Response` (such as via `stepUp(ctx, ...)`) answers the
 * HTTP request with that response; throwing an explicit `ProtocolError`
 * propagates as-is; a non-challenge `ToolError` becomes `-32603 Internal error`;
 * returning `false` or `{ allow: false, reason? }` denies with `-32024 Forbidden`;
 * any other thrown error fails closed as `-32024 Forbidden`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type PushAuthorizer<Args = EventFields> = (
  input: PushAuthorizeInput<Args>,
  context: HandleContext
) => PushAuthorizeResult | Promise<PushAuthorizeResult>

/**
 * Input passed to a `delivery.webhook` {@link WebhookAuthorizer} hook after
 * argument, URL, secret, cursor, and TTL validation succeed on `events/subscribe`
 * (including refreshes, where `isRefresh` is `true`). `events/unsubscribe` is
 * protected by principal ownership and does not invoke `authorize`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookAuthorizeInput<Args = object> {
  readonly args: Args
  readonly url: string
  readonly isRefresh: boolean
}

/**
 * Return value of a `delivery.webhook` {@link WebhookAuthorizer} hook.
 * Returning `false` or `{ allow: false, reason? }` denies the request with
 * `-32024 Forbidden`; returning `{ allow: true, maxTtlMs?, expiresAtMs? }`
 * optionally caps the granted webhook subscription TTL.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookAuthorizeResult =
  | boolean
  | {
      readonly allow: true
      /** Optional maximum TTL in milliseconds (used to clamp webhook subscription grants). */
      readonly maxTtlMs?: number
      /** Optional absolute expiry timestamp in epoch milliseconds (used to clamp webhook subscription grants). */
      readonly expiresAtMs?: number
      readonly reason?: never
    }
  | {
      readonly allow: false
      /** Optional human-readable denial message surfaced in `-32024 Forbidden`. */
      readonly reason?: string
      readonly maxTtlMs?: never
      readonly expiresAtMs?: never
    }

/**
 * Consumer-owned authorization hook configured on `delivery.webhook` and executed
 * on live `events/subscribe` requests (including refreshes, where `isRefresh` is
 * `true`) after parameter validation and principal lookup (unauthenticated
 * requests return `-32024 Forbidden` before calling `authorize`; `events/unsubscribe`
 * is protected by principal ownership and does not invoke `authorize`).
 * Throwing a `Response` (such as via `stepUp(ctx, ...)`) answers the HTTP
 * request with that response; throwing an explicit `ProtocolError` propagates
 * as-is; a non-challenge `ToolError` becomes `-32603 Internal error`; returning
 * `false` or `{ allow: false, reason? }` denies with `-32024 Forbidden`; any other
 * thrown error fails closed as `-32024 Forbidden`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookAuthorizer<Args = EventFields> = (
  input: WebhookAuthorizeInput<Args>,
  context: HandleContext
) => WebhookAuthorizeResult | Promise<WebhookAuthorizeResult>

/**
 * A canonical MCP event occurrence as stored in the runtime and delivered on
 * the wire (`events/poll` results omit per-event `cursor` per the wire spec).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventOccurrence<Data = object> {
  readonly eventId: string
  readonly name: string
  readonly timestamp: string
  readonly data: Data
  readonly _meta?: Readonly<EventFields>
}

/**
 * An occurrence passed to a publish-fed event's `matches` predicate after
 * `payloadSchema` validation.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type MatchedEvent<Data = object> = EventOccurrence<Data>

/**
 * Input passed to a publish-fed event's `matches` predicate.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventMatchInput<Args = object, Data = object> {
  readonly args: Args
  readonly occurrence: MatchedEvent<Data>
}

/**
 * Pure routing predicate shared across delivery modes for publish-fed events.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type EventMatcher<Args = EventFields, Data = EventFields> = (
  input: EventMatchInput<Args, Data>
) => boolean

/**
 * Input occurrence accepted by `server.events.publish(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishOccurrence<Data = object> {
  /** Stable upstream identifier for deduplication. Generated if omitted. */
  readonly eventId?: string
  /** ISO 8601 timestamp when the event occurred. Defaults to now if omitted. */
  readonly timestamp?: string
  /** Event payload validated against the event's `payloadSchema`. */
  readonly data: Data
  /** Optional protocol/extension metadata (not governed by `payloadSchema`). */
  readonly _meta?: Readonly<EventFields>
}

/**
 * Optional routing/scoping controls for `server.events.publish(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishOptions {
  /** Scope publication to a specific subscription ID (e.g. per-subscription inbound webhooks). */
  readonly subscriptionId?: string
}

/**
 * Result returned by `server.events.publish(...)` once the occurrence is recorded.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishResult {
  readonly eventId: string
  readonly cursor: string | null
  /** True when an identical occurrence was already recorded and deduplicated. */
  readonly deduplicated: boolean
}

/**
 * Request parameters passed to a direct-pull `delivery.poll` handler.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPollRequest<Args = object> {
  readonly args: Args
  readonly cursor: string | null
  readonly maxEvents?: number
  readonly maxAgeMs?: number
}

/**
 * An individual event item returned by a direct-pull `delivery.poll` handler.
 * The framework stamps `name` and validates `data` against `payloadSchema`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPollOccurrence<Data = object> {
  readonly eventId?: string
  readonly timestamp?: string
  readonly data: Data
  readonly _meta?: Readonly<EventFields>
}

/**
 * Result returned by a direct-pull `delivery.poll` handler.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPollResult<Data = object> {
  readonly events: ReadonlyArray<DirectPollOccurrence<Data>>
  readonly cursor?: string | null
  readonly truncated?: boolean
  readonly hasMore?: boolean
  readonly nextPollMs?: number
}

/**
 * Stateless upstream poll handler for direct-pull events. Runs on live
 * `events/poll` requests with the request's `HandleContext`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type DirectPollHandler<Args = EventFields, Data = object> = (
  request: DirectPollRequest<Args>,
  context: HandleContext
) => DirectPollResult<Data> | Promise<DirectPollResult<Data>>

/**
 * Object form of `delivery.poll` for publish-fed events, supporting a
 * poll-scoped {@link PollAuthorizer}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishPollDeliveryOptions<Args = EventFields> {
  /** Optional authorization hook evaluated on live `events/poll` requests after argument validation. */
  readonly authorize?: PollAuthorizer<Args>
  readonly handle?: never
}

/**
 * Poll delivery configuration for publish-fed events: `true` for unauthenticated
 * journal polling, or `{ authorize? }` to attach a poll authorizer.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type PublishPollDelivery<Args = EventFields> = true | PublishPollDeliveryOptions<Args>

/**
 * Object form of `delivery.push` for publish-fed events, supporting a
 * push-scoped {@link PushAuthorizer}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PushDeliveryOptions<Args = EventFields> {
  /** Optional authorization hook evaluated on live `events/stream` requests after argument validation. */
  readonly authorize?: PushAuthorizer<Args>
}

/**
 * Push delivery configuration for publish-fed events: `true` for unauthenticated
 * live SSE streaming, or `{ authorize? }` to attach a push authorizer.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type PushDelivery<Args = EventFields> = true | PushDeliveryOptions<Args>

/**
 * Request parameters passed to a direct-push `delivery.push.handle` handler.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPushRequest<Args = object> {
  readonly args: Args
  readonly cursor: string | null
  readonly maxAgeMs?: number
  readonly heartbeatMs?: number
}

/**
 * An event occurrence yielded by a direct-push `delivery.push.handle` stream.
 * The framework stamps `name`, validates `data` against `payloadSchema`, and frames SSE notifications.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPushEventItem<Data = object> {
  readonly type?: 'event'
  readonly eventId?: string
  readonly timestamp?: string
  readonly data: Data
  readonly cursor?: string | null
  readonly _meta?: Readonly<EventFields>
}

/**
 * Cursor advancement item yielded by a direct-push stream without emitting an event frame.
 * Updates the cursor reported in subsequent `notifications/events/heartbeat` frames.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPushProgressItem {
  readonly type: 'progress'
  readonly cursor: string | null
}

/**
 * Item yielded by a direct-push `AsyncIterable` or `ReadableStream`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type DirectPushItem<Data = object> = DirectPushEventItem<Data> | DirectPushProgressItem

/**
 * Result returned by a direct-push `delivery.push.handle` handler before SSE upgrade.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPushResult<Data = object> {
  readonly cursor: string | null
  readonly truncated?: boolean
  readonly heartbeatMs?: number
  readonly maxDurationMs?: number
  readonly expiresAtMs?: number
  readonly events: AsyncIterable<DirectPushItem<Data>> | ReadableStream<DirectPushItem<Data>>
}

/**
 * Request-scoped direct push stream handler for `events/stream`.
 * Runs before the SSE upgrade so you can enforce authorization with `principalOf`, `authOf`,
 * `stepUp`, or `EventError`.
 * Return a `ReadableStream` when wrapping an upstream `fetch().body` or WebSocket. The runtime
 * awaits `ReadableStream.cancel()` (for up to 5 seconds) on client disconnect, expiration, or
 * framework validation errors so you can await upstream cleanup (for example, `ws.close()` and
 * `DELETE /tails/:id`) directly in `cancel()`. Under the Streams specification, `cancel()` does
 * not run if your source calls `controller.error()` or `controller.close()` itself, so invoke the
 * same idempotent cleanup before or alongside those calls.
 * Direct-push streams are not registered with `EventRuntime`, so `server.events.revoke()` does not
 * close them; bound their lifetime with `expiresAtMs` or `maxDurationMs`, or throw
 * `new EventError('forbidden')` mid-stream.
 *
 * @beta Both the MCP Events wire specification and this API are Beta and may change with breaking updates.
 */
export type DirectPushHandler<Args = EventFields, Data = object> = (
  request: DirectPushRequest<Args>,
  context: HandleContext
) => DirectPushResult<Data> | Promise<DirectPushResult<Data>>

/**
 * Object form of `delivery.push` for direct-stream events.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPushDeliveryOptions<Args = EventFields, Data = object> {
  readonly handle: DirectPushHandler<Args, Data>
  readonly authorize?: never
}

/**
 * Direct-push delivery configuration (`{ handle }`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type DirectPushDelivery<Args = EventFields, Data = object> = DirectPushDeliveryOptions<
  Args,
  Data
>

/**
 * Reason a webhook subscription was torn down and `onUnsubscribe` was invoked.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookUnsubscribeReason = 'unsubscribe' | 'expired' | 'revoked'

/**
 * Webhook-specific delivery options for a publish-fed event.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface WebhookDeliveryOptions<Args = EventFields> {
  /** Optional authorization hook evaluated on live `events/subscribe` requests after validation. */
  readonly authorize?: WebhookAuthorizer<Args>
  /**
   * Authoritative cap on granted subscription TTL in milliseconds.
   * Pass `null` to permit client `ttlMs: null` (no-expiry) grants.
   * Defaults to 24 hours (`86_400_000`) when omitted.
   */
  readonly maxTtlMs?: number | null
  /**
   * Granted TTL in milliseconds when the client omits `ttlMs`.
   * Clamped to `maxTtlMs` when `maxTtlMs` is finite.
   */
  readonly defaultTtlMs?: number
  /**
   * Optional hook invoked during `events/subscribe` AFTER `authorize` and
   * callback verification succeed, and BEFORE persisting and activating the
   * subscription. Throwing aborts subscribe without activating.
   */
  readonly onSubscribe?: (
    input: {
      readonly subscriptionId: string
      readonly args: Args
      readonly isRefresh: boolean
    },
    context: HandleContext
  ) => void | Promise<void>
  /**
   * Optional cleanup hook invoked on interactive `events/unsubscribe`,
   * activation rollback, TTL expiry, or revocation.
   * `context` is provided on interactive `events/unsubscribe` and omitted on
   * background teardowns (user OAuth tokens are never persisted).
   */
  readonly onUnsubscribe?: (
    input: {
      readonly subscriptionId: string
      readonly event: string
      readonly args: Args
      readonly reason: WebhookUnsubscribeReason
    },
    context?: HandleContext
  ) => void | Promise<void>
}

/**
 * Webhook delivery configuration for publish-fed events: `true` for default
 * signed webhook delivery, or `{ authorize?, maxTtlMs?, defaultTtlMs?, onSubscribe?, onUnsubscribe? }`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookDelivery<Args = EventFields> = true | WebhookDeliveryOptions<Args>

/**
 * Delivery configuration for publish-fed events (served from the `EventRuntime` journal),
 * including hybrid events that pair a custom direct-pull `poll` handler with journal-backed
 * `push` and/or `webhook` delivery.
 * At least one delivery mode must be enabled (`poll`, `push`, and/or `webhook`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type PublishDeliveryOptions<Args = EventFields, Data = object> =
  | {
      /** Serve `events/poll` from the runtime journal. */
      readonly poll: PublishPollDelivery<Args>
      /** Serve `events/stream` live SSE push from the runtime journal or a direct push handler. */
      readonly push?: PushDelivery<Args> | DirectPushDelivery<Args, Data> | false
      /** Serve `events/subscribe` / `events/unsubscribe` signed webhooks from the runtime journal. */
      readonly webhook?: WebhookDelivery<Args> | false
    }
  | {
      /** Serve `events/poll` from the runtime journal or via a custom direct-pull handler. */
      readonly poll?: PublishPollDelivery<Args> | DirectPollDelivery<Args, Data> | false
      /** Serve `events/stream` live SSE push from the runtime journal. */
      readonly push: PushDelivery<Args>
      /** Serve `events/subscribe` / `events/unsubscribe` signed webhooks from the runtime journal. */
      readonly webhook?: WebhookDelivery<Args> | false
    }
  | {
      /** Serve `events/poll` from the runtime journal or via a custom direct-pull handler. */
      readonly poll?: PublishPollDelivery<Args> | DirectPollDelivery<Args, Data> | false
      /** Serve `events/stream` live SSE push from the runtime journal or a direct push handler. */
      readonly push?: PushDelivery<Args> | DirectPushDelivery<Args, Data> | false
      /** Serve `events/subscribe` / `events/unsubscribe` signed webhooks from the runtime journal. */
      readonly webhook: WebhookDelivery<Args>
    }

/**
 * Object form of `delivery.poll` for direct-pull events, pairing a stateless
 * upstream `handle` function with in-handler access checks.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPollDeliveryOptions<Args = EventFields, Data = object> {
  /** Tool-like stateless upstream poll handler. Performs its own access checks via principalOf/authOf/stepUp/EventError. */
  readonly handle: DirectPollHandler<Args, Data>
  readonly authorize?: never
}

/**
 * Poll delivery configuration for direct-pull events (`{ handle }`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type DirectPollDelivery<Args = EventFields, Data = object> = DirectPollDeliveryOptions<
  Args,
  Data
>

/**
 * Delivery configuration for pure direct-pull events (without `push` or `webhook`).
 * To combine a custom `poll` handler with `push` and/or `webhook` delivery, enable
 * `push` and/or `webhook` as a hybrid publish-fed event ({@link PublishDeliveryOptions}).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type DirectPullDeliveryOptions<Args = EventFields, Data = object> =
  | {
      readonly poll: DirectPollDelivery<Args, Data>
      readonly push?: DirectPushDelivery<Args, Data> | false
      readonly webhook?: false
    }
  | {
      readonly poll?: DirectPollDelivery<Args, Data> | false
      readonly push: DirectPushDelivery<Args, Data>
      readonly webhook?: false
    }

/**
 * Shared display and protocol metadata for an event definition.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventMetadata {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly icons?: ReadonlyArray<Icon>
  readonly _meta?: Readonly<EventFields>
}

/**
 * Definition options for a direct-pull event with an `inputSchema`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPullEventWithInputSpec<
  Input extends Schema,
  Payload extends Schema
> extends EventMetadata {
  readonly inputSchema: Input
  readonly payloadSchema: Payload
  readonly matches?: never
  readonly delivery: DirectPullDeliveryOptions<InferOutput<Input>, InferInput<Payload>>
}

/**
 * Definition options for a direct-pull event without an `inputSchema`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPullEventWithoutInputSpec<Payload extends Schema> extends EventMetadata {
  readonly inputSchema?: undefined
  readonly payloadSchema: Payload
  readonly matches?: never
  readonly delivery: DirectPullDeliveryOptions<Record<string, never>, InferInput<Payload>>
}

/**
 * Definition options for a publish-fed event with an `inputSchema`.
 * Requires `matches` so arguments cannot silently leak events across subscribers.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishEventWithInputSpec<
  Input extends Schema,
  Payload extends Schema
> extends EventMetadata {
  readonly inputSchema: Input
  readonly payloadSchema: Payload
  readonly matches: EventMatcher<InferOutput<Input>, InferOutput<Payload>>
  readonly delivery: PublishDeliveryOptions<InferOutput<Input>, InferInput<Payload>>
}

/**
 * Definition options for a publish-fed event without an `inputSchema`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishEventWithoutInputSpec<Payload extends Schema> extends EventMetadata {
  readonly inputSchema?: undefined
  readonly payloadSchema: Payload
  readonly matches?: EventMatcher<Record<string, never>, InferOutput<Payload>>
  readonly delivery: PublishDeliveryOptions<Record<string, never>, InferInput<Payload>>
}

/**
 * A compiled publish-fed event specification returned by {@link event}.
 * Can be registered on `createServer({ events })` and passed to
 * `server.events.publish(event, occurrence, options?)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface PublishEventSpec<Payload extends Schema = Schema> extends EventMetadata {
  readonly inputSchema?: Schema | undefined
  readonly payloadSchema: Payload
  readonly matches?: EventMatcher<never, never>
  readonly delivery: PublishDeliveryOptions<never, unknown>
}

/**
 * A compiled direct-pull event specification returned by {@link event}.
 * Can be registered on `createServer({ events })`, and cannot be passed to
 * `server.events.publish(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface DirectPullEventSpec<Payload extends Schema = Schema> extends EventMetadata {
  readonly inputSchema?: Schema | undefined
  readonly payloadSchema: Payload
  readonly matches?: never
  readonly delivery: DirectPullDeliveryOptions<never, unknown>
}

/**
 * Any event specification accepted by `createServer({ events })`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type EventSpec = PublishEventSpec | DirectPullEventSpec

/** @internal */
export function isDirectPullEvent(spec: EventSpec): spec is DirectPullEventSpec {
  const delivery = spec.delivery as {
    readonly poll?: unknown
    readonly push?: unknown
    readonly webhook?: unknown
  }
  const hasPollHandler =
    typeof delivery.poll === 'object' &&
    delivery.poll !== null &&
    typeof (delivery.poll as { readonly handle?: unknown }).handle === 'function'
  const hasPushHandler =
    typeof delivery.push === 'object' &&
    delivery.push !== null &&
    typeof (delivery.push as { readonly handle?: unknown }).handle === 'function'
  const hasPublishPoll = delivery.poll !== undefined && delivery.poll !== false && !hasPollHandler
  const hasPublishPush = delivery.push !== undefined && delivery.push !== false && !hasPushHandler
  return (
    (hasPollHandler || hasPushHandler) &&
    !hasPublishPoll &&
    !hasPublishPush &&
    (delivery.webhook === undefined || delivery.webhook === false)
  )
}

/**
 * Defines an MCP event for use with `createServer({ events })`.
 *
 * Accepts any Standard Schema library (Zod, Valibot, ArkType, etc.) or plain
 * JSON Schema for `inputSchema` and `payloadSchema`:
 * - Standard Schema infers `InferInput` on `publish(...)` and `InferOutput` on
 *   `matches(...)` / delivery.
 * - Plain JSON Schema is validated at runtime and accepts any plain object
 *   (including TypeScript `interface` types) on `publish(...)` while typing
 *   validated outputs as `EventFields`.
 * - Publish-fed and hybrid events with `inputSchema` require `matches`.
 * - Pure direct-pull events (`delivery: { poll: { handle } }` without `push`/`webhook`)
 *   do not accept `matches` and cannot be passed to `server.events.publish(...)`.
 * - Hybrid events (`delivery: { poll: { handle }, push: true }` or `{ poll: { handle }, webhook: ... }`)
 *   serve `events/poll` via `poll.handle` while serving `push`/`webhook` via `publish(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function event<Input extends Schema, Payload extends Schema>(
  spec: DirectPullEventWithInputSpec<Input, Payload>
): DirectPullEventSpec<Payload>
export function event<Payload extends Schema>(
  spec: DirectPullEventWithoutInputSpec<Payload>
): DirectPullEventSpec<Payload>
export function event<Input extends Schema, Payload extends Schema>(
  spec: PublishEventWithInputSpec<Input, Payload>
): PublishEventSpec<Payload>
export function event<Payload extends Schema>(
  spec: PublishEventWithoutInputSpec<Payload>
): PublishEventSpec<Payload>
export function event(
  spec:
    | DirectPullEventWithInputSpec<Schema, Schema>
    | DirectPullEventWithoutInputSpec<Schema>
    | PublishEventWithInputSpec<Schema, Schema>
    | PublishEventWithoutInputSpec<Schema>
): EventSpec {
  return spec
}
