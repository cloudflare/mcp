import type { CallbackErrorReason, EventRuntime, SealedSecret } from '../runtime.js'
import type { WebhookTerminatedEnvelope } from '../webhook/index.js'

/** Primitive value stored in Cloudflare Durable Object SQLite (`ctx.storage.sql`). @beta */
export type WorkersSqlStorageValue = ArrayBuffer | string | number | null

/** Cursor returned by Durable Object `ctx.storage.sql.exec(...)`. @beta */
export interface WorkersSqlStorageCursor<
  T extends Record<string, WorkersSqlStorageValue> = Record<string, WorkersSqlStorageValue>
> {
  toArray(): Array<T>
  [Symbol.iterator](): IterableIterator<T>
}

/** Structural interface matching Cloudflare Durable Object SQLite storage. @beta */
export interface WorkersSqlStorage {
  exec<T extends Record<string, WorkersSqlStorageValue> = Record<string, WorkersSqlStorageValue>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): WorkersSqlStorageCursor<T>
}

/** Structural interface matching Cloudflare `DurableObjectStorage`. @beta */
export interface WorkersDurableObjectStorage {
  readonly sql: WorkersSqlStorage
  setAlarm(scheduledTime: number | Date): Promise<void>
  deleteAlarm(): Promise<void>
  getAlarm?(): Promise<number | null>
  transactionSync?<T>(closure: () => T): T
}

/** Structural interface matching Cloudflare `DurableObjectId`. @beta */
export interface WorkersDurableObjectId {
  toString(): string
  readonly name?: string
}

/** Structural interface matching Cloudflare `DurableObjectState` passed to {@link McpEventHub}. @beta */
export interface WorkersDurableObjectState {
  readonly id?: WorkersDurableObjectId
  readonly storage: WorkersDurableObjectStorage
  waitUntil?(promise: Promise<unknown>): void
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>
}

/** Structural interface matching Cloudflare `DurableObjectStub`. @beta */
export interface WorkersDurableObjectStub {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

/** Structural interface matching Cloudflare `DurableObjectNamespace`. @beta */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface WorkersDurableObjectNamespace<Id = any> {
  idFromName(name: string): Id
  get(id: Id): WorkersDurableObjectStub
}

/** Optional delivery options accepted by Cloudflare `Queue.send(...)`. @beta */
export interface WorkersQueueSendOptions {
  readonly delaySeconds?: number
}

/** Single item passed to Cloudflare `Queue.sendBatch(...)`. @beta */
export interface WorkersQueueSendBatchItem<Body = unknown> {
  readonly body: Body
  readonly delaySeconds?: number
}

/** Structural interface matching Cloudflare `Queue<Body>`. @beta */
export interface WorkersQueue<Body = unknown> {
  // oxlint-disable-next-line quality/no-unknown-returns -- The caller owns the schema and validates or ignores this opaque value.
  send(message: Body, options?: WorkersQueueSendOptions): Promise<unknown>
  sendBatch?(
    messages: Iterable<WorkersQueueSendBatchItem<Body>>,
    options?: WorkersQueueSendOptions
    // oxlint-disable-next-line quality/no-unknown-returns -- The caller owns the schema and validates or ignores this opaque value.
  ): Promise<unknown>
}

/** Retry options passed to Cloudflare Queue `Message.retry(...)`. @beta */
export interface WorkersQueueRetryOptions {
  readonly delaySeconds?: number
}

/** Structural interface matching a Cloudflare Queue `Message<Body>`. @beta */
export interface WorkersMessage<Body = unknown> {
  readonly id?: string
  readonly body: Body
  readonly attempts: number
  ack(): void
  retry(options?: WorkersQueueRetryOptions): void
}

/** Structural interface matching a Cloudflare Queue `MessageBatch<Body>`. @beta */
export interface WorkersMessageBatch<Body = unknown> {
  readonly messages: ReadonlyArray<WorkersMessage<Body>>
  readonly queue?: string
}

/**
 * Pointer-only Queue message delivering a single event occurrence to a webhook
 * subscription; the consumer fetches the payload from `McpEventHub` on delivery.
 * @beta
 */
export interface WorkersEventDeliveryMessage {
  readonly kind: 'event'
  readonly subscriptionId: string
  readonly event: string
  readonly eventSeq: number
  readonly webhookId: string
}

/** Queue message delivering a `{ type: 'gap', cursor }` control envelope. @beta */
export interface WorkersGapDeliveryMessage {
  readonly kind: 'gap'
  readonly subscriptionId: string
  readonly event: string
  readonly webhookId: string
  readonly cursor: string | null
}

/** Queue message delivering a signed `{ type: 'terminated', error }` envelope after revocation. @beta */
export interface WorkersTerminatedDeliveryMessage {
  readonly kind: 'terminated'
  readonly subscriptionId: string
  readonly event: string
  readonly url: string
  readonly webhookId: string
  readonly sealedSecret: SealedSecret
  readonly error: WebhookTerminatedEnvelope['error']
}

/** Discriminated union of Queue messages produced and consumed by {@link workersEventRuntime}. @beta */
export type WorkersQueueMessage =
  | WorkersEventDeliveryMessage
  | WorkersGapDeliveryMessage
  | WorkersTerminatedDeliveryMessage

/**
 * Structured delivery outcome passed to {@link WorkersEventRuntimeOptions.onDelivery}
 * for each webhook delivery processed by {@link WorkersEventRuntime.queue}.
 * @beta
 */
export interface WebhookDeliveryInfo {
  readonly kind: 'event' | 'gap' | 'terminated'
  readonly event: string
  readonly subscriptionId: string
  readonly webhookId: string
  readonly attempt: number
  readonly outcome: 'delivered' | 'retry' | 'failed'
  /** Error classification present on HTTP/transport `retry` and `failed` outcomes; omitted on `delivered` and internal/decrypt errors. */
  readonly reason?: CallbackErrorReason
  /** HTTP status code present when the receiver returned an HTTP response (`2xx`, `3xx`, `4xx`, `5xx`); omitted on network/timeout/pre-flight/decrypt errors. */
  readonly status?: number
}

/**
 * Configuration options for {@link workersEventRuntime}. Pass only `hub` for
 * `poll`/`push`, or include `queue`, `secretKey`, and `strictlyPublicFetch: true` for webhooks.
 * @beta
 */
export interface WorkersEventRuntimeOptions {
  /** Durable Object namespace binding for `McpEventHub` (e.g. `env.EVENT_HUB`). */
  readonly hub: WorkersDurableObjectNamespace
  /** Cloudflare Queue producer binding (e.g. `env.EVENT_QUEUE`) for webhook delivery. */
  readonly queue?: WorkersQueue<WorkersQueueMessage>
  /** 32-byte AES-256-GCM key (`Uint8Array` or Base64 string) encrypting `whsec_` secrets at rest. */
  readonly secretKey?: string | Uint8Array
  /** Confirms the Worker enables `global_fetch_strictly_public`; required (`true`) for webhooks. */
  readonly strictlyPublicFetch?: boolean
  /** Custom `User-Agent` header sent on outbound webhook verification and delivery requests. */
  readonly userAgent?: string
  /** Server name bound into webhook secret AAD when encrypting/decrypting signing secrets. */
  readonly serverName?: string
  /** Maximum occurrences retained per event type before evicting oldest entries. Defaults to `1000`. */
  readonly maxJournalSize?: number
  /** Maximum retention age in milliseconds; older entries are pruned and set `truncated: true`. */
  readonly retentionMs?: number
  /** Maximum serialized webhook delivery body size in bytes. Defaults to `262144` (256 KiB). */
  readonly maxPayloadBytes?: number
  /** Maximum delivery attempts per occurrence (must be `<= queue max_retries + 1`). Defaults to `4`. */
  readonly maxRetryAttempts?: number
  /** Optional observer invoked for every processed webhook delivery in `queue()`; thrown errors are isolated. */
  readonly onDelivery?: (info: WebhookDeliveryInfo) => void | Promise<void>
}

/**
 * Cloudflare Workers {@link EventRuntime} backed by {@link McpEventHub} and optional Queues.
 * Wire `queue: (batch) => eventRuntime.queue(batch)` on your Worker's default export for webhooks.
 * @beta
 */
export interface WorkersEventRuntime extends EventRuntime {
  /** Configured server name bound into webhook `SecretAad`. */
  readonly serverName?: string
  /** Cloudflare Queues consumer handler delivering webhook event and control envelopes. */
  queue(batch: WorkersMessageBatch<unknown>): Promise<void>
}
