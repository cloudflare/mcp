import type { EventFields } from '../event.js'
import { ProtocolError } from '@modelcontextprotocol/server'
import { isDirectPullEvent } from '../event.js'
import type { EventOccurrence, EventSpec, WebhookDeliveryOptions } from '../event.js'
import { canonicalMatcher } from '../matcher.js'
import { EventErrorCode } from '../runtime.js'
import type {
  CallbackErrorReason,
  RuntimeStreamTermination,
  SealedSecret,
  WebhookDeliveryStatus
} from '../runtime.js'
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_JOURNAL_SIZE,
  DEFAULT_NEXT_POLL_MS,
  DEFAULT_VERIFICATION_CACHE_TTL_MS,
  DEFAULT_VERIFICATION_THROTTLE,
  decodeCursor,
  encodeCursor,
  resolveHeartbeatMs
} from '../shared.js'
import { mintWebhookId } from '../webhook/index.js'
import {
  encodeSseFrame,
  filterReplayRecords,
  isExpiredByMaxAge,
  parseCanonicalArgs
} from './protocol.js'
import type {
  ExpiredSubscriptionRef,
  HubJournalRecord,
  HubMatchCanonicalArgs,
  HubPolicyConfig,
  HubGapJob,
  HubRpcMap,
  HubStreamFrame,
  HubStreamRequest,
  HubUnsubscribeHook,
  ScopedHubHooks
} from './protocol.js'
import type {
  WorkersDurableObjectState,
  WorkersEventDeliveryMessage,
  WorkersSqlStorageValue,
  WorkersTerminatedDeliveryMessage
} from './types.js'

/** Configuration options for {@link createEventHub}. @beta */
export interface CreateEventHubOptions {
  /** Static `EventSpec` definitions wired into the DO for `matches` filtering and `alarm()` `onUnsubscribe` cleanup. */
  readonly events?: ReadonlyArray<EventSpec>
}

const compiledHubEventsCache = new WeakMap<object, ReadonlyMap<string, ScopedHubHooks>>()

function compileHubEvents(
  events: ReadonlyArray<EventSpec> | undefined
): ReadonlyMap<string, ScopedHubHooks> {
  const compiled = new Map<string, ScopedHubHooks>()
  if (!events || events.length === 0) {
    return compiled
  }
  for (const definition of events) {
    if (isDirectPullEvent(definition)) {
      continue
    }
    if (compiled.has(definition.name)) {
      throw new Error(`Duplicate event name in McpEventHub options.events: ${definition.name}`)
    }
    const matchCanonicalArgs = canonicalMatcher(definition)
    const rawWebhook = (definition.delivery as { readonly webhook?: unknown }).webhook
    const onUnsubscribe =
      typeof rawWebhook === 'object' &&
      rawWebhook !== null &&
      typeof (rawWebhook as WebhookDeliveryOptions<unknown>).onUnsubscribe === 'function'
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
          ((rawWebhook as WebhookDeliveryOptions<unknown>).onUnsubscribe as HubUnsubscribeHook)
        : undefined
    compiled.set(definition.name, {
      ...(matchCanonicalArgs !== undefined && { matchCanonicalArgs }),
      ...(onUnsubscribe !== undefined && { onUnsubscribe })
    })
  }
  return compiled
}

interface EventMetaRow extends Record<string, WorkersSqlStorageValue> {
  event_name: string
  epoch: string
  head_seq: number
  base_seq: number
}

interface JournalRow extends Record<string, WorkersSqlStorageValue> {
  event_seq: number
  event_id: string
  subscription_id: string
  timestamp: string
  recorded_at_ms: number
  payload_json: string
  meta_json: string | null
}

interface SubscriptionRow extends Record<string, WorkersSqlStorageValue> {
  subscription_id: string
  principal: string
  event_name: string
  server_name: string
  canonical_args: string
  url: string
  sealed_secret_json: string
  expires_at_ms: number | null
  watermark_seq: number
  active: number
  last_delivery_at: string | null
  last_error: string | null
  failed_since: string | null
  had_dropped_event: number
  operation_id: string
  verified_at_ms: number
}

interface DeliveryRow extends Record<string, WorkersSqlStorageValue> {
  event_seq: number
  event_id: string
  webhook_id: string
  settled: number
}

interface ActiveHubStream {
  readonly event: string
  readonly principal: string | undefined
  readonly serverName: string | undefined
  readonly canonicalArgs: string | undefined
  closed: boolean
  readonly send: (frame: HubStreamFrame) => void
  readonly close: () => void
}

const JOURNAL_SELECT =
  'SELECT event_seq, event_id, subscription_id, timestamp, recorded_at_ms, payload_json, meta_json FROM event_journal'

const DEFAULT_POLICY: HubPolicyConfig = { maxJournalSize: DEFAULT_MAX_JOURNAL_SIZE }
const MAX_LIVE_STREAM_BYTES = 1024 * 1024
const PENDING_SUBSCRIBE_TTL_MS = 60_000
const MAX_UNSETTLED_DELIVERY_RETENTION_MS = 60 * 60 * 1000

const SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS event_meta (
    event_name TEXT PRIMARY KEY,
    epoch TEXT NOT NULL,
    head_seq INTEGER NOT NULL DEFAULT 0,
    base_seq INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS event_journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_name TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL DEFAULT '',
    timestamp TEXT NOT NULL,
    recorded_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    meta_json TEXT,
    UNIQUE(event_name, event_seq)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_event_journal_lookup ON event_journal (event_name, event_seq)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_event_journal_dedup ON event_journal (event_name, subscription_id, event_id)',
  `CREATE TABLE IF NOT EXISTS webhook_subscriptions (
    subscription_id TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    event_name TEXT NOT NULL,
    server_name TEXT NOT NULL,
    canonical_args TEXT NOT NULL,
    url TEXT NOT NULL,
    sealed_secret_json TEXT NOT NULL,
    expires_at_ms INTEGER,
    watermark_seq INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    last_delivery_at TEXT,
    last_error TEXT,
    failed_since TEXT,
    had_dropped_event INTEGER NOT NULL DEFAULT 0,
    operation_id TEXT NOT NULL DEFAULT '',
    verified_at_ms INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_webhook_subs_event ON webhook_subscriptions (event_name)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_subs_principal ON webhook_subscriptions (principal, event_name)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_subs_expiry ON webhook_subscriptions (expires_at_ms)',
  `CREATE TABLE IF NOT EXISTS pending_subscribes (
    subscription_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    principal TEXT NOT NULL DEFAULT '',
    event_name TEXT NOT NULL DEFAULT '',
    canonical_args TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    start_seq INTEGER NOT NULL DEFAULT 0,
    expires_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    subscription_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    webhook_id TEXT NOT NULL,
    settled INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, event_seq)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_sub_settled ON webhook_deliveries (subscription_id, settled, event_seq)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_seq_settled ON webhook_deliveries (event_seq, settled)',
  `CREATE TABLE IF NOT EXISTS webhook_delivered_ids (
    subscription_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, event_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_webhook_delivered_ids_seq ON webhook_delivered_ids (subscription_id, event_seq)',
  `CREATE TABLE IF NOT EXISTS verification_cache (
    principal TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (principal, canonical_url)
  )`,
  `CREATE TABLE IF NOT EXISTS verification_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    principal TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL,
    attempted_at_ms INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_verification_attempts_host ON verification_attempts (hostname, attempted_at_ms)',
  'CREATE INDEX IF NOT EXISTS idx_verification_attempts_principal ON verification_attempts (principal, hostname, attempted_at_ms)',
  `CREATE TABLE IF NOT EXISTS revoked_principals (
    principal TEXT NOT NULL,
    event_name TEXT NOT NULL DEFAULT '',
    revoked_at_ms INTEGER NOT NULL,
    PRIMARY KEY (principal, event_name)
  )`
]

function parseOccurrence(eventName: string, row: JournalRow): HubJournalRecord {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
  const data = JSON.parse(row.payload_json) as EventFields
  const meta =
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
    row.meta_json !== null ? (JSON.parse(row.meta_json) as Readonly<EventFields>) : undefined
  return {
    seq: Number(row.event_seq),
    recordedAtMs: Number(row.recorded_at_ms),
    occurrence: {
      eventId: row.event_id,
      name: eventName,
      timestamp: row.timestamp,
      data,
      ...(meta !== undefined && { _meta: meta })
    },
    ...(row.subscription_id.length > 0 && { subscriptionId: row.subscription_id })
  }
}

function buildDeliveryStatus(sub: SubscriptionRow): WebhookDeliveryStatus {
  return {
    active: Number(sub.active) !== 0,
    lastDeliveryAt: sub.last_delivery_at,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
    lastError: (sub.last_error as CallbackErrorReason | null) ?? null,
    ...(sub.failed_since !== null && { failedSince: sub.failed_since })
  }
}

function toExpiredRef(row: {
  readonly subscription_id: string
  readonly event_name: string
  readonly server_name: string
  readonly canonical_args: string
}): ExpiredSubscriptionRef {
  return {
    subscriptionId: row.subscription_id,
    event: row.event_name,
    serverName: row.server_name,
    canonicalArgs: row.canonical_args
  }
}

// New subscriptions start with a unique operation ID. Refresh rotates the
// operation token but keeps that initial ID for already queued gap notices.
function generation(operationId: string): string {
  const separator = operationId.indexOf(':')
  return separator === -1 ? operationId : operationId.slice(0, separator)
}

function coalesceGapJobs(jobs: ReadonlyArray<HubGapJob>): Array<HubGapJob> {
  if (jobs.length <= 1) {
    return [...jobs]
  }
  const bySub = new Map<string, HubGapJob>()
  for (const job of jobs) {
    bySub.set(job.subscriptionId, job)
  }
  return [...bySub.values()]
}

function resolveCursorWindow(
  cursor: string,
  event: string,
  meta: { readonly epoch: string; readonly headSeq: number; readonly baseSeq: number }
):
  | { readonly reset: true }
  | { readonly reset: false; readonly startSeq: number; readonly truncated: boolean } {
  const decoded = decodeCursor(cursor, event)
  if (decoded.epoch !== meta.epoch || decoded.seq > meta.headSeq) {
    return { reset: true }
  }
  if (decoded.seq < meta.baseSeq) {
    return { reset: false, startSeq: meta.baseSeq, truncated: true }
  }
  return { reset: false, startSeq: decoded.seq, truncated: false }
}

/**
 * SQLite-backed Cloudflare Durable Object storing the MCP Events journal,
 * webhook subscriptions, safe cursor watermarks, verification state, TTL alarms,
 * and live SSE push fan-out. Re-export from your Worker entrypoint.
 * @beta
 */
export class McpEventHub<Env = unknown> {
  protected readonly ctx: WorkersDurableObjectState
  protected readonly env: Env
  private readonly localEvents: ReadonlyMap<string, ScopedHubHooks>
  private readonly activeStreams = new Map<string, Set<ActiveHubStream>>()
  private schemaReady = false

  private readonly rpcHandlers: {
    readonly [P in keyof HubRpcMap]: (
      req: HubRpcMap[P]['req']
    ) => HubRpcMap[P]['res'] | Promise<HubRpcMap[P]['res']>
    // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
  } = {
    '/publish': (req) => this.handlePublish(req),
    '/poll': (req) => this.handlePoll(req),
    '/has-active-subscription': (req) => this.handleHasActiveSubscription(req),
    '/verification-check': (req) => this.handleVerificationCheck(req),
    '/verification-record': (req) => this.handleVerificationRecord(req),
    '/subscribe-activate': (req) => this.handleSubscribeActivate(req),
    '/unsubscribe': (req) => this.handleUnsubscribe(req),
    '/rollback-subscribe': (req) => this.handleRollbackSubscribe(req),
    '/revoke': (req) => this.handleRevoke(req),
    '/delivery-prepare': (req) => this.handleDeliveryPrepare(req),
    '/delivery-outcome': (req) => this.handleDeliveryOutcome(req),
    '/control-prepare': (req) => this.handleControlPrepare(req)
  }

  constructor(ctx: WorkersDurableObjectState, env?: Env, options?: CreateEventHubOptions) {
    this.ctx = ctx
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
    this.env = env as Env
    this.localEvents =
      (options && compiledHubEventsCache.get(options)) ?? compileHubEvents(options?.events)
  }

  private get sql() {
    return this.ctx.storage.sql
  }

  private queryAll<T extends Record<string, WorkersSqlStorageValue>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): Array<T> {
    return this.sql.exec<T>(query, ...bindings).toArray()
  }

  private queryOne<T extends Record<string, WorkersSqlStorageValue>>(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): T | undefined {
    return this.sql.exec<T>(query, ...bindings).toArray()[0]
  }

  private queryCount(query: string, ...bindings: ReadonlyArray<unknown>): number {
    return Number(this.queryOne<{ cnt: number }>(query, ...bindings)?.cnt ?? 0)
  }

  private hasRow(query: string, ...bindings: ReadonlyArray<unknown>): boolean {
    return this.queryOne<{ found: number }>(query, ...bindings) !== undefined
  }

  private runTransaction<T>(fn: () => T): T {
    this.ensureSchema()
    return this.ctx.storage.transactionSync ? this.ctx.storage.transactionSync(fn) : fn()
  }

  private async runExpiringTx<
    T extends { readonly expired: ReadonlyArray<ExpiredSubscriptionRef> }
  >(
    currentMs: number,
    eventName: string | undefined,
    fn: (expired: Array<ExpiredSubscriptionRef>) => T,
    forceSync?: (result: T) => boolean
  ): Promise<T> {
    const result = this.runTransaction(() => fn(this.expireSubscriptionsSync(currentMs, eventName)))
    await this.syncAlarmIfNeeded(result.expired, forceSync ? forceSync(result) : false)
    return result
  }

  private ensureSchema(): void {
    if (this.schemaReady) {
      return
    }
    for (const statement of SCHEMA_STATEMENTS) {
      this.sql.exec(statement)
    }
    this.schemaReady = true
  }

  private getOrCreateEventMeta(eventName: string): {
    readonly epoch: string
    readonly headSeq: number
    readonly baseSeq: number
  } {
    const existing = this.queryOne<EventMetaRow>(
      'SELECT event_name, epoch, head_seq, base_seq FROM event_meta WHERE event_name = ?',
      eventName
    )
    if (existing) {
      // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
      return {
        epoch: existing.epoch,
        headSeq: Number(existing.head_seq),
        baseSeq: Number(existing.base_seq)
      }
    }
    const epoch = crypto.randomUUID()
    this.sql.exec(
      'INSERT INTO event_meta (event_name, epoch, head_seq, base_seq) VALUES (?, ?, 0, 0)',
      eventName,
      epoch
    )
    // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
    return { epoch, headSeq: 0, baseSeq: 0 }
  }

  private resolveHubMatcher(eventName: string): HubMatchCanonicalArgs | undefined {
    return this.localEvents.get(eventName)?.matchCanonicalArgs
  }

  private evaluateSubscriptionMatch(
    eventName: string,
    canonicalArgs: string,
    occurrence: EventOccurrence
  ): boolean {
    const matcher = this.resolveHubMatcher(eventName)
    if (matcher) {
      try {
        return matcher(canonicalArgs, occurrence)
      } catch {
        return false
      }
    }
    // Fail closed when filter arguments are present and the event is not registered on createEventHub({ events }).
    return this.localEvents.has(eventName) || canonicalArgs === '{}'
  }

  private evaluateStreamMatch(
    eventName: string,
    canonicalArgs: string | undefined,
    occurrence: EventOccurrence
  ): boolean {
    if (canonicalArgs === undefined) {
      return true
    }
    const matcher = this.resolveHubMatcher(eventName)
    if (!matcher) {
      // No hub-side matcher bound (event has no matches predicate or hub was created without events);
      // pass through so Worker-side matches filters as defense-in-depth.
      return true
    }
    try {
      return matcher(canonicalArgs, occurrence)
    } catch {
      // Forward to Worker so runtime.openStream invokes matches and emits notifications/events/error.
      return true
    }
  }

  private advanceWatermark(subscriptionId: string): number {
    const subRow = this.queryOne<{ watermark_seq: number }>(
      'SELECT watermark_seq FROM webhook_subscriptions WHERE subscription_id = ?',
      subscriptionId
    )
    if (!subRow) {
      return 0
    }
    let watermarkSeq = Number(subRow.watermark_seq)
    const rows = this.queryAll<{ event_seq: number; settled: number }>(
      'SELECT event_seq, settled FROM webhook_deliveries WHERE subscription_id = ? ORDER BY event_seq ASC',
      subscriptionId
    )

    let maxDeleted: number | undefined
    for (const row of rows) {
      if (Number(row.settled) !== 1) {
        break
      }
      const seq = Number(row.event_seq)
      if (seq > watermarkSeq) {
        watermarkSeq = seq
      }
      maxDeleted = seq
    }

    if (maxDeleted !== undefined) {
      this.sql.exec(
        'DELETE FROM webhook_deliveries WHERE subscription_id = ? AND settled = 1 AND event_seq <= ?',
        subscriptionId,
        maxDeleted
      )
      this.sql.exec(
        'UPDATE webhook_subscriptions SET watermark_seq = ? WHERE subscription_id = ?',
        watermarkSeq,
        subscriptionId
      )
    }
    return watermarkSeq
  }

  private cleanupEvictedJournalRow(eventName: string, eventSeq: number): void {
    const meta = this.queryOne<{ base_seq: number }>(
      'SELECT base_seq FROM event_meta WHERE event_name = ?',
      eventName
    )
    if (!meta || eventSeq > Number(meta.base_seq)) {
      return
    }
    this.sql.exec(
      `DELETE FROM event_journal
       WHERE event_name = ?
         AND event_seq = ?
         AND NOT EXISTS (
           SELECT 1
           FROM webhook_deliveries d
           INNER JOIN webhook_subscriptions s ON s.subscription_id = d.subscription_id
           WHERE s.event_name = event_journal.event_name
             AND d.event_seq = event_journal.event_seq
             AND d.settled = 0
         )`,
      eventName,
      eventSeq
    )
  }

  private cleanupEvictedJournalRows(eventName: string, knownBaseSeq?: number): void {
    const baseSeq =
      knownBaseSeq ??
      Number(
        this.queryOne<{ base_seq: number }>(
          'SELECT base_seq FROM event_meta WHERE event_name = ?',
          eventName
        )?.base_seq ?? 0
      )
    if (baseSeq <= 0) {
      return
    }
    this.sql.exec(
      `DELETE FROM event_journal
       WHERE event_name = ?
         AND event_seq <= ?
         AND NOT EXISTS (
           SELECT 1
           FROM webhook_deliveries d
           INNER JOIN webhook_subscriptions s ON s.subscription_id = d.subscription_id
           WHERE s.event_name = event_journal.event_name
             AND d.event_seq = event_journal.event_seq
             AND d.settled = 0
         )`,
      eventName,
      baseSeq
    )
  }

  private settleDelivery(subscriptionId: string, eventSeq: number, eventName?: string): number {
    this.sql.exec(
      'UPDATE webhook_deliveries SET settled = 1 WHERE subscription_id = ? AND event_seq = ?',
      subscriptionId,
      eventSeq
    )
    const watermark = this.advanceWatermark(subscriptionId)
    if (eventName !== undefined) {
      this.cleanupEvictedJournalRow(eventName, eventSeq)
    }
    return watermark
  }

  private deleteSubscriptionRecords(subscriptionId: string): void {
    this.sql.exec('DELETE FROM webhook_deliveries WHERE subscription_id = ?', subscriptionId)
    this.sql.exec('DELETE FROM webhook_delivered_ids WHERE subscription_id = ?', subscriptionId)
    this.sql.exec('DELETE FROM webhook_subscriptions WHERE subscription_id = ?', subscriptionId)
  }

  private expireSubscriptionsSync(
    currentMs: number,
    eventFilter?: string
  ): Array<ExpiredSubscriptionRef> {
    const eventClause = eventFilter !== undefined ? 'event_name = ? AND ' : ''
    const bindings: Array<unknown> =
      eventFilter !== undefined ? [eventFilter, currentMs] : [currentMs]
    const rows = this.queryAll<{
      subscription_id: string
      event_name: string
      server_name: string
      canonical_args: string
    }>(
      `SELECT subscription_id, event_name, server_name, canonical_args FROM webhook_subscriptions WHERE ${eventClause}expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
      ...bindings
    )

    const affectedEvents = new Set<string>()
    const expired = rows.map((row) => {
      this.deleteSubscriptionRecords(row.subscription_id)
      affectedEvents.add(row.event_name)
      return toExpiredRef(row)
    })
    for (const eventName of affectedEvents) {
      this.cleanupEvictedJournalRows(eventName)
    }
    return expired
  }

  private async syncNextAlarm(): Promise<void> {
    this.ensureSchema()
    const nextExpiry = this.queryOne<{ next_expiry: number | null }>(
      'SELECT MIN(expires_at_ms) AS next_expiry FROM webhook_subscriptions WHERE expires_at_ms IS NOT NULL'
    )?.next_expiry
    if (nextExpiry !== null && nextExpiry !== undefined) {
      await this.ctx.storage.setAlarm(Number(nextExpiry))
    } else {
      await this.ctx.storage.deleteAlarm()
    }
  }

  private async syncAlarmIfNeeded(
    expired: ReadonlyArray<ExpiredSubscriptionRef>,
    force = false
  ): Promise<void> {
    if (force || expired.length > 0) {
      await this.syncNextAlarm()
    }
  }

  private expireOrphanedDeliveriesSync(
    eventName: string,
    epoch: string,
    baseSeq: number,
    currentMs: number
  ): Array<HubGapJob> {
    const orphanCutoffMs = currentMs - MAX_UNSETTLED_DELIVERY_RETENTION_MS
    const gapJobs: Array<HubGapJob> = []
    const subs = this.queryAll<{
      subscription_id: string
      watermark_seq: number
      operation_id: string
    }>(
      `SELECT ws.subscription_id, ws.watermark_seq, ws.operation_id
       FROM webhook_subscriptions ws
       WHERE ws.event_name = ?
         AND EXISTS (
           SELECT 1 FROM webhook_deliveries wd
           WHERE wd.subscription_id = ws.subscription_id
             AND wd.event_seq <= ?
             AND wd.settled = 0
             AND wd.created_at_ms <= ?
         )`,
      eventName,
      baseSeq,
      orphanCutoffMs
    )

    for (const sub of subs) {
      this.sql.exec(
        `DELETE FROM webhook_deliveries
         WHERE subscription_id = ? AND event_seq <= ? AND settled = 0 AND created_at_ms <= ?`,
        sub.subscription_id,
        baseSeq,
        orphanCutoffMs
      )
      const minRemainingUnsettled = this.queryOne<{ min_seq: number | null }>(
        'SELECT MIN(event_seq) AS min_seq FROM webhook_deliveries WHERE subscription_id = ? AND settled = 0',
        sub.subscription_id
      )?.min_seq
      const safeUpperSeq =
        minRemainingUnsettled !== null && minRemainingUnsettled !== undefined
          ? Math.min(baseSeq, Number(minRemainingUnsettled) - 1)
          : baseSeq
      const nextWatermark = Math.max(Number(sub.watermark_seq), safeUpperSeq)
      this.sql.exec(
        'UPDATE webhook_subscriptions SET watermark_seq = ?, had_dropped_event = 1 WHERE subscription_id = ?',
        nextWatermark,
        sub.subscription_id
      )
      const finalWatermark = this.advanceWatermark(sub.subscription_id)
      gapJobs.push({
        kind: 'gap',
        generation: generation(sub.operation_id),
        subscriptionId: sub.subscription_id,
        event: eventName,
        webhookId: mintWebhookId('gap'),
        cursor: encodeCursor(epoch, eventName, finalWatermark)
      })
    }

    return gapJobs
  }

  private evictUpToSeq(
    eventName: string,
    epoch: string,
    currentBaseSeq: number,
    maxEvictedSeq: number,
    currentMs: number
  ): { readonly newBaseSeq: number; readonly gapJobs: Array<HubGapJob> } {
    const newBaseSeq = Math.max(currentBaseSeq, maxEvictedSeq)
    if (newBaseSeq > currentBaseSeq) {
      this.sql.exec(
        'UPDATE event_meta SET base_seq = ? WHERE event_name = ?',
        newBaseSeq,
        eventName
      )
    }

    const gapJobs = this.expireOrphanedDeliveriesSync(eventName, epoch, newBaseSeq, currentMs)
    this.cleanupEvictedJournalRows(eventName, newBaseSeq)

    const subs = this.queryAll<{ subscription_id: string }>(
      'SELECT subscription_id FROM webhook_subscriptions WHERE event_name = ?',
      eventName
    )
    for (const sub of subs) {
      this.sql.exec(
        `DELETE FROM webhook_delivered_ids
         WHERE subscription_id = ?
           AND event_seq <= ?
           AND NOT EXISTS (
             SELECT 1 FROM webhook_deliveries d
             WHERE d.subscription_id = webhook_delivered_ids.subscription_id
               AND d.event_seq = webhook_delivered_ids.event_seq
               AND d.settled = 0
           )`,
        sub.subscription_id,
        newBaseSeq
      )
    }

    // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
    return { newBaseSeq, gapJobs }
  }

  private pruneJournalSync(
    eventName: string,
    currentMs: number,
    config: HubPolicyConfig
  ): {
    readonly epoch: string
    readonly headSeq: number
    readonly baseSeq: number
    readonly gapJobs: Array<HubGapJob>
  } {
    const meta = this.getOrCreateEventMeta(eventName)
    let baseSeq = meta.baseSeq
    const gapJobs: Array<HubGapJob> = []
    let evictedAny = false

    if (config.retentionMs !== undefined) {
      const maxExpiredSeq = this.queryOne<{ max_seq: number | null }>(
        'SELECT MAX(event_seq) AS max_seq FROM event_journal WHERE event_name = ? AND event_seq > ? AND recorded_at_ms < ?',
        eventName,
        baseSeq,
        currentMs - config.retentionMs
      )?.max_seq
      if (maxExpiredSeq !== null && maxExpiredSeq !== undefined) {
        const evicted = this.evictUpToSeq(
          eventName,
          meta.epoch,
          baseSeq,
          Number(maxExpiredSeq),
          currentMs
        )
        baseSeq = evicted.newBaseSeq
        gapJobs.push(...evicted.gapJobs)
        evictedAny = true
      }
    }

    const count = this.queryCount(
      'SELECT COUNT(*) AS cnt FROM event_journal WHERE event_name = ? AND event_seq > ?',
      eventName,
      baseSeq
    )
    if (count > config.maxJournalSize) {
      const cutoffRow = this.queryOne<{ event_seq: number }>(
        'SELECT event_seq FROM event_journal WHERE event_name = ? AND event_seq > ? ORDER BY event_seq ASC LIMIT 1 OFFSET ?',
        eventName,
        baseSeq,
        count - config.maxJournalSize - 1
      )
      if (cutoffRow) {
        const evicted = this.evictUpToSeq(
          eventName,
          meta.epoch,
          baseSeq,
          Number(cutoffRow.event_seq),
          currentMs
        )
        baseSeq = evicted.newBaseSeq
        gapJobs.push(...evicted.gapJobs)
        evictedAny = true
      }
    }

    if (!evictedAny && baseSeq > 0) {
      const orphanGaps = this.expireOrphanedDeliveriesSync(
        eventName,
        meta.epoch,
        baseSeq,
        currentMs
      )
      if (orphanGaps.length > 0) {
        this.cleanupEvictedJournalRows(eventName, baseSeq)
        gapJobs.push(...orphanGaps)
      }
    }

    // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
    return { epoch: meta.epoch, headSeq: meta.headSeq, baseSeq, gapJobs: coalesceGapJobs(gapJobs) }
  }

  private enqueueWebhookOccurrenceSync(
    subscriptionId: string,
    eventName: string,
    eventSeq: number,
    eventId: string,
    currentMs: number,
    maxJournalSize: number
  ): WorkersEventDeliveryMessage | undefined {
    if (
      this.hasRow(
        'SELECT 1 AS found FROM webhook_delivered_ids WHERE subscription_id = ? AND event_id = ? LIMIT 1',
        subscriptionId,
        eventId
      )
    ) {
      return undefined
    }

    this.sql.exec(
      'INSERT INTO webhook_delivered_ids (subscription_id, event_id, event_seq) VALUES (?, ?, ?)',
      subscriptionId,
      eventId,
      eventSeq
    )
    const deliveredCount = this.queryCount(
      'SELECT COUNT(*) AS cnt FROM webhook_delivered_ids WHERE subscription_id = ?',
      subscriptionId
    )
    if (deliveredCount > maxJournalSize) {
      this.sql.exec(
        `DELETE FROM webhook_delivered_ids
         WHERE subscription_id = ? AND event_id IN (
           SELECT event_id FROM webhook_delivered_ids
           WHERE subscription_id = ? ORDER BY event_seq ASC LIMIT ?
         )`,
        subscriptionId,
        subscriptionId,
        deliveredCount - maxJournalSize
      )
    }

    const webhookId = mintWebhookId()
    this.sql.exec(
      `INSERT OR IGNORE INTO webhook_deliveries
       (subscription_id, event_seq, event_id, webhook_id, settled, created_at_ms)
       VALUES (?, ?, ?, ?, 0, ?)`,
      subscriptionId,
      eventSeq,
      eventId,
      webhookId,
      currentMs
    )
    return { kind: 'event', subscriptionId, event: eventName, eventSeq, webhookId }
  }

  private async handlePublish(
    req: HubRpcMap['/publish']['req']
  ): Promise<HubRpcMap['/publish']['res']> {
    const { occurrence, subscriptionId, currentMs } = req
    const config = req.config ?? DEFAULT_POLICY
    const scopeKey = subscriptionId ?? ''

    const txResult = this.runTransaction(() => {
      const expired = this.expireSubscriptionsSync(currentMs, occurrence.name)
      const pruned = this.pruneJournalSync(occurrence.name, currentMs, config)

      const existing = this.queryOne<{ event_seq: number }>(
        'SELECT event_seq FROM event_journal WHERE event_name = ? AND subscription_id = ? AND event_id = ? LIMIT 1',
        occurrence.name,
        scopeKey,
        occurrence.eventId
      )
      if (existing) {
        const existingSeq = Number(existing.event_seq)
        const pendingRows =
          subscriptionId !== undefined
            ? this.queryAll<{ subscription_id: string; event_seq: number; webhook_id: string }>(
                `SELECT d.subscription_id, d.event_seq, d.webhook_id
                 FROM webhook_deliveries d
                 INNER JOIN webhook_subscriptions s ON s.subscription_id = d.subscription_id
                 WHERE s.event_name = ? AND d.event_seq = ? AND d.settled = 0 AND d.subscription_id = ?`,
                occurrence.name,
                existingSeq,
                subscriptionId
              )
            : this.queryAll<{ subscription_id: string; event_seq: number; webhook_id: string }>(
                `SELECT d.subscription_id, d.event_seq, d.webhook_id
                 FROM webhook_deliveries d
                 INNER JOIN webhook_subscriptions s ON s.subscription_id = d.subscription_id
                 WHERE s.event_name = ? AND d.event_seq = ? AND d.settled = 0`,
                occurrence.name,
                existingSeq
              )
        const eventJobs: Array<WorkersEventDeliveryMessage> = pendingRows.map((row) => ({
          kind: 'event',
          subscriptionId: row.subscription_id,
          event: occurrence.name,
          eventSeq: Number(row.event_seq),
          webhookId: row.webhook_id
        }))
        return {
          eventId: occurrence.eventId,
          seq: existingSeq,
          cursor: encodeCursor(pruned.epoch, occurrence.name, existingSeq),
          deduplicated: true,
          eventJobs,
          gapJobs: pruned.gapJobs,
          expired
        }
      }

      const seq = pruned.headSeq + 1
      this.sql.exec('UPDATE event_meta SET head_seq = ? WHERE event_name = ?', seq, occurrence.name)
      this.sql.exec(
        `INSERT INTO event_journal
         (event_name, event_seq, event_id, subscription_id, timestamp, recorded_at_ms, payload_json, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        occurrence.name,
        seq,
        occurrence.eventId,
        scopeKey,
        occurrence.timestamp,
        currentMs,
        JSON.stringify(occurrence.data),
        occurrence._meta !== undefined ? JSON.stringify(occurrence._meta) : null
      )

      const postPrune = this.pruneJournalSync(occurrence.name, currentMs, config)
      const gapJobs = coalesceGapJobs([...pruned.gapJobs, ...postPrune.gapJobs])

      const targetSubIds =
        subscriptionId !== undefined
          ? this.hasRow(
              'SELECT 1 AS found FROM webhook_subscriptions WHERE subscription_id = ? AND event_name = ? LIMIT 1',
              subscriptionId,
              occurrence.name
            )
            ? [subscriptionId]
            : []
          : this.queryAll<{ subscription_id: string; canonical_args: string }>(
              'SELECT subscription_id, canonical_args FROM webhook_subscriptions WHERE event_name = ?',
              occurrence.name
            )
              .filter((sub) =>
                this.evaluateSubscriptionMatch(occurrence.name, sub.canonical_args, occurrence)
              )
              .map((sub) => sub.subscription_id)

      const eventJobs: Array<WorkersEventDeliveryMessage> = []
      for (const targetSubId of targetSubIds) {
        const job = this.enqueueWebhookOccurrenceSync(
          targetSubId,
          occurrence.name,
          seq,
          occurrence.eventId,
          currentMs,
          config.maxJournalSize
        )
        if (job) {
          eventJobs.push(job)
        }
      }

      return {
        eventId: occurrence.eventId,
        seq,
        cursor: encodeCursor(postPrune.epoch, occurrence.name, seq),
        deduplicated: false,
        eventJobs,
        gapJobs,
        expired
      }
    })

    // Fan out to live SSE streams synchronously before awaiting alarm updates.
    if (!txResult.deduplicated && subscriptionId === undefined) {
      const listeners = this.activeStreams.get(occurrence.name)
      if (listeners && listeners.size > 0) {
        const eventFrame: HubStreamFrame = {
          type: 'event',
          seq: txResult.seq,
          occurrence,
          cursor: txResult.cursor
        }
        const advanceFrame: HubStreamFrame = {
          type: 'advance',
          seq: txResult.seq
        }
        // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
        for (const stream of [...listeners]) {
          if (stream.closed) {
            continue
          }
          if (this.evaluateStreamMatch(occurrence.name, stream.canonicalArgs, occurrence)) {
            stream.send(eventFrame)
          } else {
            stream.send(advanceFrame)
          }
        }
      }
    }

    await this.syncAlarmIfNeeded(txResult.expired)
    return txResult
  }

  private handlePoll(req: HubRpcMap['/poll']['req']): HubRpcMap['/poll']['res'] {
    const {
      event,
      cursor,
      maxAgeMs,
      maxEvents,
      canonicalArgs,
      rawEntries,
      afterSeq,
      currentMs,
      config
    } = req
    return this.runTransaction(() => {
      const meta = this.pruneJournalSync(event, currentMs, config)
      const baseResponse = {
        epoch: meta.epoch,
        headSeq: meta.headSeq,
        nextPollMs: DEFAULT_NEXT_POLL_MS,
        gapJobs: meta.gapJobs
      }

      if (cursor === null && afterSeq === undefined) {
        return {
          ...baseResponse,
          events: [],
          ...(canonicalArgs !== undefined && { filteredInHub: true }),
          cursor: encodeCursor(meta.epoch, event, meta.headSeq),
          truncated: false,
          hasMore: false
        }
      }

      let startSeq: number
      let truncated: boolean

      if (afterSeq !== undefined) {
        startSeq = Math.max(afterSeq, meta.baseSeq)
        truncated = afterSeq < meta.baseSeq
      } else {
        if (cursor === null) {
          throw new Error('Missing replay cursor')
        }
        const win = resolveCursorWindow(cursor, event, meta)
        if (win.reset) {
          return {
            ...baseResponse,
            events: [],
            ...(rawEntries && { rawEntries: [] }),
            ...(canonicalArgs !== undefined && { filteredInHub: true }),
            cursor: encodeCursor(meta.epoch, event, meta.headSeq),
            truncated: true,
            hasMore: false
          }
        }
        startSeq = Math.max(win.startSeq, meta.baseSeq)
        truncated = win.truncated
      }

      const limit = maxEvents ?? DEFAULT_MAX_EVENTS
      if (rawEntries) {
        const rows = this.queryAll<JournalRow>(
          `${JOURNAL_SELECT} WHERE event_name = ? AND subscription_id = '' AND event_seq > ? ORDER BY event_seq ASC LIMIT ?`,
          event,
          startSeq,
          limit + 1
        )
        const hasMore = rows.length > limit
        const records = (hasMore ? rows.slice(0, limit) : rows).map((row) =>
          parseOccurrence(event, row)
        )
        const lastSeq = records.at(-1)?.seq ?? startSeq
        return {
          ...baseResponse,
          events: [],
          rawEntries: records,
          cursor: encodeCursor(meta.epoch, event, hasMore ? lastSeq : meta.headSeq),
          truncated,
          hasMore
        }
      }

      const matcher = canonicalArgs !== undefined ? this.resolveHubMatcher(event) : undefined
      if (canonicalArgs !== undefined && !matcher) {
        return {
          ...baseResponse,
          events: [],
          filteredInHub: false,
          cursor: encodeCursor(meta.epoch, event, meta.headSeq),
          truncated,
          hasMore: false
        }
      }

      const floorMs = maxAgeMs !== undefined ? currentMs - maxAgeMs : undefined
      const rows = this.queryAll<JournalRow>(
        `${JOURNAL_SELECT} WHERE event_name = ? AND subscription_id = '' AND event_seq > ? ORDER BY event_seq ASC`,
        event,
        startSeq
      )

      const collected: Array<EventOccurrence> = []
      let lastCollectedSeq = startSeq
      let hasMore = false

      for (const row of rows) {
        const record = parseOccurrence(event, row)
        if (matcher && canonicalArgs !== undefined) {
          let matched: boolean
          try {
            matched = matcher(canonicalArgs, record.occurrence)
          } catch {
            matched = false
          }
          if (!matched) {
            continue
          }
        }
        if (isExpiredByMaxAge(record, floorMs)) {
          truncated = true
          continue
        }
        if (collected.length < limit) {
          collected.push(record.occurrence)
          lastCollectedSeq = record.seq
        } else {
          hasMore = true
          break
        }
      }

      return {
        ...baseResponse,
        events: collected,
        ...(matcher !== undefined && { filteredInHub: true }),
        cursor: encodeCursor(meta.epoch, event, hasMore ? lastCollectedSeq : meta.headSeq),
        truncated,
        hasMore
      }
    })
  }

  private handleStream(req: HubStreamRequest, signal?: AbortSignal): Response {
    const {
      event,
      cursor,
      heartbeatMs: requestedHeartbeatMs,
      principal,
      canonicalArgs,
      serverName,
      currentMs,
      config
    } = req
    const heartbeatMs = resolveHeartbeatMs(requestedHeartbeatMs, DEFAULT_HEARTBEAT_MS)

    const snapshot = this.runTransaction(() => {
      if (principal !== undefined && req.authStartedAtMs !== undefined) {
        const revoked = this.queryOne<{ revoked_at_ms: number | null }>(
          "SELECT MAX(revoked_at_ms) AS revoked_at_ms FROM revoked_principals WHERE principal = ? AND (event_name = '' OR event_name = ?)",
          principal,
          event
        )
        if (
          revoked?.revoked_at_ms !== null &&
          revoked?.revoked_at_ms !== undefined &&
          Number(revoked.revoked_at_ms) >= req.authStartedAtMs
        ) {
          throw new ProtocolError(EventErrorCode.Forbidden, 'Access revoked')
        }
      }
      const meta = this.pruneJournalSync(event, currentMs, config)
      let truncated = false
      let startSeq = meta.headSeq
      let replay: Array<HubJournalRecord> = []

      if (cursor !== null) {
        const win = resolveCursorWindow(cursor, event, meta)
        if (win.reset) {
          truncated = true
        } else {
          startSeq = Math.max(win.startSeq, meta.baseSeq)
          truncated = win.truncated
          replay = this.queryAll<JournalRow>(
            `${JOURNAL_SELECT} WHERE event_name = ? AND subscription_id = '' AND event_seq > ? ORDER BY event_seq ASC`,
            event,
            startSeq
          )
            .map((row) => parseOccurrence(event, row))
            .filter((record) => this.evaluateStreamMatch(event, canonicalArgs, record.occurrence))
        }
      }

      return {
        epoch: meta.epoch,
        headSeq: meta.headSeq,
        startSeq,
        truncated,
        replay,
        gapJobs: meta.gapJobs
      }
    })

    let streamRef: ActiveHubStream | undefined
    const onSignalAbort = () => streamRef?.close()
    const removeStream = () => {
      signal?.removeEventListener('abort', onSignalAbort)
      if (!streamRef || streamRef.closed) {
        return
      }
      streamRef.closed = true
      const set = this.activeStreams.get(event)
      if (set) {
        set.delete(streamRef)
        if (set.size === 0) {
          this.activeStreams.delete(event)
        }
      }
    }

    let sendingSnapshot = true
    const source: UnderlyingDefaultSource<Uint8Array> = {
      start: (controller) => {
        const close = () => {
          removeStream()
          try {
            controller.close()
          } catch {
            // Stream controller may already be closed/cancelled.
          }
        }
        const send = (frame: HubStreamFrame) => {
          if (streamRef?.closed) {
            return
          }
          try {
            const bytes = encodeSseFrame(frame)
            if (frame.type === 'advance' && bytes.byteLength > (controller.desiredSize ?? 0)) {
              // Drop non-matching watermark advance frames when the reader buffer is full;
              // a subsequent event or advance frame will supersede it.
              return
            }
            if (frame.type === 'event' && bytes.byteLength > (controller.desiredSize ?? 0)) {
              // Drain already accepted frames, then let the reader resume from
              // its last cursor. Never block publishing to other listeners.
              close()
              return
            }
            controller.enqueue(bytes)
          } catch {
            removeStream()
          }
        }
        streamRef = { event, principal, serverName, canonicalArgs, closed: false, send, close }
        if (signal?.aborted) {
          close()
          return
        }
        signal?.addEventListener('abort', onSignalAbort, { once: true })
        let listeners = this.activeStreams.get(event)
        if (!listeners) {
          listeners = new Set()
          this.activeStreams.set(event, listeners)
        }
        listeners.add(streamRef)

        send({
          type: 'init',
          epoch: snapshot.epoch,
          headSeq: snapshot.headSeq,
          startSeq: snapshot.startSeq,
          truncated: snapshot.truncated,
          heartbeatMs,
          replay: snapshot.replay,
          ...(snapshot.gapJobs.length > 0 && { gapJobs: snapshot.gapJobs })
        })
        sendingSnapshot = false
      },
      cancel: removeStream
    }
    const body = new ReadableStream<Uint8Array>(source, {
      highWaterMark: MAX_LIVE_STREAM_BYTES,
      // The initial replay is journal-bounded, not a live backlog. Charge one
      // unit: workerd skips zero-sized chunks, including the initial frame.
      size: (chunk) => (sendingSnapshot ? 1 : chunk.byteLength)
    })

    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' }
    })
  }

  private handleHasActiveSubscription(
    req: HubRpcMap['/has-active-subscription']['req']
  ): Promise<HubRpcMap['/has-active-subscription']['res']> {
    return this.runExpiringTx(req.currentMs, req.event, (expired) => {
      const operationId = this.activeOperation(req)
      if (req.reserve && operationId === undefined) {
        // Do not store the URL, arguments or secret before authorization. Reuse
        // the pending lease until an authorized operation claims it or it expires.
        this.sql.exec('DELETE FROM pending_subscribes WHERE expires_at_ms <= ?', req.currentMs)
        const old = this.queryOne<{ operation_id: string }>(
          'SELECT operation_id FROM pending_subscribes WHERE subscription_id = ?',
          req.subscriptionId
        )
        const reservation = old?.operation_id ?? crypto.randomUUID()
        if (!old) {
          this.sql.exec(
            'INSERT INTO pending_subscribes (subscription_id, operation_id, principal, event_name, expires_at_ms) VALUES (?, ?, ?, ?, ?)',
            req.subscriptionId,
            reservation,
            req.principal,
            req.event,
            req.currentMs + PENDING_SUBSCRIBE_TTL_MS
          )
        } else {
          // Verification claims the row by writing the canonical URL. A new
          // authorization gets a full window, but cannot prolong that claim.
          this.sql.exec(
            "UPDATE pending_subscribes SET expires_at_ms = MAX(expires_at_ms, ?) WHERE subscription_id = ? AND url = ''",
            req.currentMs + PENDING_SUBSCRIBE_TTL_MS,
            req.subscriptionId
          )
        }
        return { active: false, reservation, expired }
      }
      return {
        active: operationId !== undefined,
        ...(operationId !== undefined && { operationId }),
        expired
      }
    })
  }

  private activeOperation(req: HubRpcMap['/has-active-subscription']['req']) {
    return this.queryOne<{ operation_id: string }>(
      'SELECT operation_id FROM webhook_subscriptions WHERE subscription_id = ? AND principal = ? AND event_name = ? LIMIT 1',
      req.subscriptionId,
      req.principal,
      req.event
    )?.operation_id
  }

  private handleVerificationCheck(
    req: HubRpcMap['/verification-check']['req']
  ): Promise<HubRpcMap['/verification-check']['res']> {
    return this.runExpiringTx(req.currentMs, req.event, (expired) => {
      // Check the authorization snapshot in the same transaction that reserves
      // the pending operation. Unsubscribe and revoke invalidate that reservation.
      const active = this.activeOperation(req)
      const wasActiveBefore = active !== undefined
      if (
        (req.expectedOperationId !== undefined && active !== req.expectedOperationId) ||
        (req.reservation !== undefined &&
          (wasActiveBefore ||
            !this.hasRow(
              'SELECT 1 AS found FROM pending_subscribes WHERE subscription_id = ? AND operation_id = ? AND expires_at_ms > ?',
              req.subscriptionId,
              req.reservation,
              req.currentMs
            )))
      ) {
        return { status: 'stale' as const, wasActiveBefore, expired }
      }

      const recordPendingSubscribe = (): string => {
        const meta = this.getOrCreateEventMeta(req.event)
        const operationId = crypto.randomUUID()
        this.sql.exec('DELETE FROM pending_subscribes WHERE expires_at_ms <= ?', req.currentMs)
        this.sql.exec(
          `INSERT INTO pending_subscribes
           (subscription_id, operation_id, principal, event_name, canonical_args, url, start_seq, expires_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(subscription_id) DO UPDATE SET
             operation_id = excluded.operation_id,
             principal = excluded.principal,
             event_name = excluded.event_name,
             canonical_args = excluded.canonical_args,
             url = excluded.url,
             start_seq = excluded.start_seq,
             expires_at_ms = excluded.expires_at_ms`,
          req.subscriptionId,
          operationId,
          req.principal,
          req.event,
          req.canonicalArgs ?? '',
          req.canonicalUrl,
          meta.headSeq,
          req.currentMs + PENDING_SUBSCRIBE_TTL_MS
        )
        return operationId
      }

      this.sql.exec('DELETE FROM verification_cache WHERE expires_at_ms <= ?', req.currentMs)
      const cached = this.queryOne<{ expires_at_ms: number }>(
        'SELECT expires_at_ms FROM verification_cache WHERE principal = ? AND canonical_url = ? LIMIT 1',
        req.principal,
        req.canonicalUrl
      )
      const isCached =
        (cached !== undefined && Number(cached.expires_at_ms) > req.currentMs) ||
        this.hasRow(
          'SELECT 1 AS found FROM webhook_subscriptions WHERE principal = ? AND url = ? AND expires_at_ms IS NULL AND verified_at_ms > 0 LIMIT 1',
          req.principal,
          req.canonicalUrl
        )
      if (isCached) {
        return {
          status: 'cached' as const,
          wasActiveBefore,
          operationId: recordPendingSubscribe(),
          expired
        }
      }

      const hostname = new URL(req.canonicalUrl).hostname
      this.sql.exec(
        'DELETE FROM verification_attempts WHERE attempted_at_ms <= ?',
        req.currentMs - DEFAULT_VERIFICATION_THROTTLE.windowMs
      )
      const principalHostCount = this.queryCount(
        'SELECT COUNT(*) AS cnt FROM verification_attempts WHERE principal = ? AND hostname = ?',
        req.principal,
        hostname
      )
      const principalTotalCount = this.queryCount(
        'SELECT COUNT(*) AS cnt FROM verification_attempts WHERE principal = ?',
        req.principal
      )
      const hostGlobalCount = this.queryCount(
        'SELECT COUNT(*) AS cnt FROM verification_attempts WHERE hostname = ?',
        hostname
      )
      if (
        principalHostCount >= DEFAULT_VERIFICATION_THROTTLE.maxAttempts ||
        principalTotalCount >= DEFAULT_VERIFICATION_THROTTLE.maxAttempts * 3 ||
        hostGlobalCount >= DEFAULT_VERIFICATION_THROTTLE.maxAttempts * 10
      ) {
        return { status: 'throttled' as const, wasActiveBefore, expired }
      }
      this.sql.exec(
        'INSERT INTO verification_attempts (principal, hostname, attempted_at_ms) VALUES (?, ?, ?)',
        req.principal,
        hostname,
        req.currentMs
      )
      return {
        status: 'verify' as const,
        wasActiveBefore,
        operationId: recordPendingSubscribe(),
        expired
      }
    })
  }

  private handleVerificationRecord(req: HubRpcMap['/verification-record']['req']): {
    readonly ok: true
  } {
    this.runTransaction(() => {
      this.sql.exec(
        `INSERT INTO verification_cache (principal, canonical_url, expires_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(principal, canonical_url) DO UPDATE SET expires_at_ms = excluded.expires_at_ms`,
        req.principal,
        req.canonicalUrl,
        req.currentMs + DEFAULT_VERIFICATION_CACHE_TTL_MS
      )
    })
    // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
    return { ok: true }
  }

  private handleSubscribeActivate(
    req: HubRpcMap['/subscribe-activate']['req']
  ): Promise<HubRpcMap['/subscribe-activate']['res']> {
    return this.runExpiringTx<HubRpcMap['/subscribe-activate']['res']>(
      req.currentMs,
      req.event,
      (expired) => {
        const pending = this.queryOne<{
          operation_id: string
          start_seq: number
          expires_at_ms: number
        }>(
          'SELECT operation_id, start_seq, expires_at_ms FROM pending_subscribes WHERE subscription_id = ? LIMIT 1',
          req.subscriptionId
        )
        if (
          !pending ||
          pending.operation_id !== req.operationId ||
          Number(pending.expires_at_ms) <= req.currentMs
        ) {
          const supersededByPending =
            pending !== undefined &&
            pending.operation_id !== req.operationId &&
            Number(pending.expires_at_ms) > req.currentMs
          if (pending && Number(pending.expires_at_ms) <= req.currentMs) {
            this.sql.exec(
              'DELETE FROM pending_subscribes WHERE subscription_id = ?',
              req.subscriptionId
            )
          }
          const stillActive = this.hasRow(
            'SELECT 1 AS found FROM webhook_subscriptions WHERE subscription_id = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?) LIMIT 1',
            req.subscriptionId,
            req.currentMs
          )
          return {
            cancelled: true as const,
            stillActive,
            ...(supersededByPending && { supersededByPending: true as const }),
            expired
          }
        }
        this.sql.exec(
          'DELETE FROM pending_subscribes WHERE subscription_id = ?',
          req.subscriptionId
        )

        const meta = this.pruneJournalSync(req.event, req.currentMs, req.config)

        const existing = this.queryOne<SubscriptionRow>(
          'SELECT * FROM webhook_subscriptions WHERE subscription_id = ? AND principal = ? AND event_name = ? LIMIT 1',
          req.subscriptionId,
          req.principal,
          req.event
        )
        if (existing) {
          const deliveryStatus = buildDeliveryStatus(existing)
          const truncated = Boolean(Number(existing.had_dropped_event))
          let watermarkSeq = Number(existing.watermark_seq)
          const pendingCount = this.queryCount(
            'SELECT COUNT(*) AS cnt FROM webhook_deliveries WHERE subscription_id = ?',
            existing.subscription_id
          )
          if (pendingCount === 0 && meta.headSeq > watermarkSeq) {
            watermarkSeq = meta.headSeq
          }

          this.sql.exec(
            `UPDATE webhook_subscriptions
             SET canonical_args = ?, sealed_secret_json = ?, server_name = ?, expires_at_ms = ?, watermark_seq = ?,
                 active = 1, had_dropped_event = 0, operation_id = ?, verified_at_ms = ?, updated_at_ms = ?
             WHERE subscription_id = ?`,
            req.canonicalArgs,
            JSON.stringify(req.sealedSecret),
            req.serverName,
            req.expiresAtMs,
            watermarkSeq,
            `${generation(existing.operation_id)}:${req.operationId}`,
            req.currentMs,
            req.currentMs,
            existing.subscription_id
          )

          return {
            id: existing.subscription_id,
            cursor: encodeCursor(meta.epoch, existing.event_name, watermarkSeq),
            truncated,
            refreshed: true,
            deliveryStatus,
            replayJobs: [] as Array<WorkersEventDeliveryMessage>,
            gapJobs: meta.gapJobs,
            expired
          }
        }

        let truncated: boolean
        let watermarkSeq = meta.headSeq
        let replayRecords: Array<HubJournalRecord> = []

        // Validate against the reservation head, not rows published during activation.
        // Replay and watermark calculation below still use the current head.
        const reservationHead = Number(pending.start_seq)
        const win =
          req.cursor === null
            ? undefined
            : resolveCursorWindow(req.cursor, req.event, {
                epoch: meta.epoch,
                baseSeq: meta.baseSeq,
                headSeq: reservationHead
              })
        if (win && !win.reset) {
          const rows = this.queryAll<JournalRow>(
            `${JOURNAL_SELECT} WHERE event_name = ? AND event_seq > ? AND (subscription_id = '' OR subscription_id = ?) ORDER BY event_seq ASC`,
            req.event,
            win.startSeq,
            req.subscriptionId
          )
          const filtered = filterReplayRecords({
            records: rows.map((row) => parseOccurrence(req.event, row)),
            startSeq: win.startSeq,
            headSeq: meta.headSeq,
            initialTruncated: win.truncated,
            currentMs: req.currentMs,
            ...(req.maxAgeMs !== undefined && { maxAgeMs: req.maxAgeMs }),
            matches: (record) =>
              record.subscriptionId !== undefined ||
              this.evaluateSubscriptionMatch(req.event, req.canonicalArgs, record.occurrence)
          })
          truncated = filtered.truncated
          watermarkSeq = filtered.watermarkSeq
          replayRecords = filtered.records
        } else {
          // A missing or reset cursor cannot replay history. Recover only scoped
          // occurrences published between /verification-check
          // (e.g. from onSubscribe enabling an upstream trigger) and /subscribe-activate.
          // Evicted rows may have targeted this subscription, even if none remain.
          truncated = win?.reset === true || reservationHead < meta.baseSeq
          const pendingStartSeq = Math.max(reservationHead, meta.baseSeq)
          const scopedRows = this.queryAll<JournalRow>(
            `${JOURNAL_SELECT} WHERE event_name = ? AND subscription_id = ? AND event_seq > ? ORDER BY event_seq ASC`,
            req.event,
            req.subscriptionId,
            pendingStartSeq
          )
          if (scopedRows.length > 0) {
            const filtered = filterReplayRecords({
              records: scopedRows.map((row) => parseOccurrence(req.event, row)),
              startSeq: pendingStartSeq,
              headSeq: meta.headSeq,
              initialTruncated: truncated,
              currentMs: req.currentMs,
              ...(req.maxAgeMs !== undefined && { maxAgeMs: req.maxAgeMs })
            })
            truncated = filtered.truncated
            watermarkSeq = filtered.watermarkSeq
            replayRecords = filtered.records
          }
        }

        this.sql.exec(
          `INSERT INTO webhook_subscriptions
           (subscription_id, principal, event_name, server_name, canonical_args, url, sealed_secret_json,
            expires_at_ms, watermark_seq, active, last_delivery_at, last_error, failed_since,
            had_dropped_event, operation_id, verified_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, 0, ?, ?, ?, ?)`,
          req.subscriptionId,
          req.principal,
          req.event,
          req.serverName,
          req.canonicalArgs,
          req.url,
          JSON.stringify(req.sealedSecret),
          req.expiresAtMs,
          watermarkSeq,
          req.operationId,
          req.currentMs,
          req.currentMs,
          req.currentMs
        )

        const replayJobs: Array<WorkersEventDeliveryMessage> = []
        for (const record of replayRecords) {
          const job = this.enqueueWebhookOccurrenceSync(
            req.subscriptionId,
            req.event,
            record.seq,
            record.occurrence.eventId,
            req.currentMs,
            req.config.maxJournalSize
          )
          if (job) {
            replayJobs.push(job)
          }
        }

        return {
          id: req.subscriptionId,
          cursor: encodeCursor(meta.epoch, req.event, watermarkSeq),
          truncated,
          refreshed: false,
          replayJobs,
          gapJobs: meta.gapJobs,
          expired
        }
      },
      (res) => !res.cancelled
    )
  }

  private handleUnsubscribe(
    req: HubRpcMap['/unsubscribe']['req']
  ): Promise<HubRpcMap['/unsubscribe']['res']> {
    return this.runExpiringTx(
      req.currentMs,
      req.event,
      (expired) => {
        const matchBindings = [req.subscriptionId, req.principal, req.event, req.url]
        const whereClause = 'subscription_id = ? AND principal = ? AND event_name = ? AND url = ?'
        // The ID already binds the canonical URL and arguments, including for
        // pre-authorization reservations where those fields are not stored.
        this.sql.exec(
          'DELETE FROM pending_subscribes WHERE subscription_id = ? AND principal = ? AND event_name = ?',
          req.subscriptionId,
          req.principal,
          req.event
        )
        if (
          !this.hasRow(
            `SELECT 1 AS found FROM webhook_subscriptions WHERE ${whereClause} LIMIT 1`,
            ...matchBindings
          )
        ) {
          return { removed: false, expired }
        }
        this.deleteSubscriptionRecords(req.subscriptionId)
        this.cleanupEvictedJournalRows(req.event)
        return { removed: true, expired }
      },
      (res) => res.removed
    )
  }

  private async handleRollbackSubscribe(
    req: HubRpcMap['/rollback-subscribe']['req']
  ): Promise<HubRpcMap['/rollback-subscribe']['res']> {
    if (!req.operationId) {
      return { rolledBack: false }
    }
    const rolledBack = this.runTransaction(() => {
      const sub = this.queryOne<{ event_name: string }>(
        'SELECT event_name FROM webhook_subscriptions WHERE subscription_id = ? AND operation_id = ? LIMIT 1',
        req.subscriptionId,
        req.operationId
      )
      if (!sub) {
        return false
      }
      this.deleteSubscriptionRecords(req.subscriptionId)
      this.cleanupEvictedJournalRows(sub.event_name)
      return true
    })
    if (rolledBack) {
      await this.syncNextAlarm()
    }
    return { rolledBack }
  }

  private async handleRevoke(
    req: HubRpcMap['/revoke']['req']
  ): Promise<HubRpcMap['/revoke']['res']> {
    const termination: RuntimeStreamTermination = {
      code: EventErrorCode.Forbidden,
      message: 'Forbidden',
      data: { reason: req.reason ?? 'Access revoked' }
    }

    const txResult = this.runTransaction(() => {
      const expired = this.expireSubscriptionsSync(req.currentMs, req.event)
      this.sql.exec(
        `INSERT INTO revoked_principals (principal, event_name, revoked_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(principal, event_name) DO UPDATE SET
           revoked_at_ms = MAX(revoked_at_ms, excluded.revoked_at_ms)`,
        req.principal,
        req.event ?? '',
        req.currentMs
      )
      const eventClause = req.event !== undefined ? ' AND event_name = ?' : ''
      const scopeBindings: Array<unknown> =
        req.event !== undefined ? [req.principal, req.event] : [req.principal]
      this.sql.exec(
        `DELETE FROM pending_subscribes WHERE principal = ?${eventClause}`,
        ...scopeBindings
      )
      const subs = this.queryAll<SubscriptionRow>(
        `SELECT * FROM webhook_subscriptions WHERE principal = ?${eventClause}`,
        ...scopeBindings
      )

      const terminatedJobs: Array<WorkersTerminatedDeliveryMessage> = []
      const unsubscribed: Array<ExpiredSubscriptionRef> = []
      const affectedEvents = new Set<string>()

      for (const sub of subs) {
        this.deleteSubscriptionRecords(sub.subscription_id)
        affectedEvents.add(sub.event_name)
        terminatedJobs.push({
          kind: 'terminated',
          subscriptionId: sub.subscription_id,
          event: sub.event_name,
          url: sub.url,
          webhookId: mintWebhookId('terminated'),
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
          sealedSecret: JSON.parse(sub.sealed_secret_json) as SealedSecret,
          error: termination
        })
        unsubscribed.push(toExpiredRef(sub))
      }
      for (const eventName of affectedEvents) {
        this.cleanupEvictedJournalRows(eventName)
      }

      return { terminatedJobs, unsubscribed, expired }
    })

    // Terminate matching SSE streams synchronously before awaiting alarm updates.
    const streamTargets: Array<ActiveHubStream> = []
    const target = req.event === undefined ? undefined : this.activeStreams.get(req.event)
    const buckets = req.event === undefined ? this.activeStreams.values() : target ? [target] : []

    for (const bucket of buckets) {
      // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
      for (const stream of [...bucket]) {
        if (!stream.closed && stream.principal === req.principal) {
          streamTargets.push(stream)
        }
      }
    }
    for (const stream of streamTargets) {
      stream.send({ type: 'terminated', termination })
      stream.close()
    }

    await this.syncAlarmIfNeeded(txResult.expired, txResult.unsubscribed.length > 0)

    return {
      revokedCount: streamTargets.length + txResult.unsubscribed.length,
      terminatedJobs: txResult.terminatedJobs,
      unsubscribed: txResult.unsubscribed,
      expired: txResult.expired
    }
  }

  private handleDeliveryPrepare(
    req: HubRpcMap['/delivery-prepare']['req']
  ): Promise<HubRpcMap['/delivery-prepare']['res']> {
    return this.runExpiringTx<HubRpcMap['/delivery-prepare']['res']>(
      req.currentMs,
      req.event,
      (expired) => {
        const sub = this.queryOne<SubscriptionRow>(
          'SELECT * FROM webhook_subscriptions WHERE subscription_id = ? AND event_name = ? LIMIT 1',
          req.subscriptionId,
          req.event
        )
        if (!sub) {
          return { deliver: false as const, expired }
        }

        const delivery = this.queryOne<DeliveryRow>(
          'SELECT event_seq, event_id, webhook_id, settled FROM webhook_deliveries WHERE subscription_id = ? AND event_seq = ? LIMIT 1',
          req.subscriptionId,
          req.eventSeq
        )
        if (!delivery || Number(delivery.settled) === 1 || delivery.webhook_id !== req.webhookId) {
          return { deliver: false as const, expired }
        }

        const journalRow = this.queryOne<JournalRow>(
          `${JOURNAL_SELECT} WHERE event_name = ? AND event_seq = ? LIMIT 1`,
          req.event,
          req.eventSeq
        )
        if (!journalRow) {
          this.sql.exec(
            'UPDATE webhook_subscriptions SET had_dropped_event = 1, updated_at_ms = ? WHERE subscription_id = ?',
            req.currentMs,
            req.subscriptionId
          )
          this.settleDelivery(req.subscriptionId, req.eventSeq, req.event)
          return { deliver: false as const, expired }
        }

        const earlierUnsettled = this.hasRow(
          'SELECT 1 AS found FROM webhook_deliveries WHERE subscription_id = ? AND settled = 0 AND event_seq < ? LIMIT 1',
          req.subscriptionId,
          req.eventSeq
        )
        const meta = this.getOrCreateEventMeta(req.event)
        const cursorSeq = earlierUnsettled ? Number(sub.watermark_seq) : req.eventSeq

        return {
          deliver: true as const,
          url: sub.url,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
          sealedSecret: JSON.parse(sub.sealed_secret_json) as SealedSecret,
          payloadCursor: encodeCursor(meta.epoch, req.event, cursorSeq),
          occurrence: parseOccurrence(req.event, journalRow).occurrence,
          expired
        }
      }
    )
  }

  private handleDeliveryOutcome(
    req: HubRpcMap['/delivery-outcome']['req']
  ): HubRpcMap['/delivery-outcome']['res'] {
    const gap = this.runTransaction(() => {
      // A replacement can replay the same sequence under the same subscription ID.
      // Only the still-unsettled delivery that made this request owns its outcome.
      if (
        req.eventSeq !== undefined &&
        !this.hasRow(
          'SELECT 1 AS found FROM webhook_deliveries WHERE subscription_id = ? AND event_seq = ? AND webhook_id = ? AND settled = 0',
          req.subscriptionId,
          req.eventSeq,
          req.webhookId
        )
      ) {
        return undefined
      }
      const sub = this.queryOne<{ event_name: string; operation_id: string }>(
        'SELECT event_name,operation_id FROM webhook_subscriptions WHERE subscription_id = ? LIMIT 1',
        req.subscriptionId
      )
      if (!sub || (req.eventSeq === undefined && req.generation !== generation(sub.operation_id))) {
        return
      }
      const iso = new Date(req.atMs).toISOString()

      if (req.outcome === 'ok') {
        this.sql.exec(
          `UPDATE webhook_subscriptions
           SET last_delivery_at = ?, last_error = NULL, failed_since = NULL, active = 1, updated_at_ms = ?
           WHERE subscription_id = ?`,
          iso,
          req.atMs,
          req.subscriptionId
        )
        if (req.eventSeq !== undefined) {
          this.settleDelivery(req.subscriptionId, req.eventSeq, sub.event_name)
        }
        return
      }

      const isDecryptError = req.outcome === 'decrypt_error'
      const nextError: CallbackErrorReason | null = isDecryptError
        ? null
        : (req.reason ?? (req.outcome === 'fail' ? 'http_4xx' : 'http_5xx'))
      const isPermanentDrop = isDecryptError || req.outcome === 'fail' || req.exhausted === true
      this.sql.exec(
        `UPDATE webhook_subscriptions
         SET last_error = CASE WHEN ? IS NOT NULL THEN ? ELSE last_error END,
             failed_since = COALESCE(failed_since, ?),
             had_dropped_event = CASE WHEN ? = 1 THEN 1 ELSE had_dropped_event END,
             updated_at_ms = ?
         WHERE subscription_id = ?`,
        nextError,
        nextError,
        iso,
        isPermanentDrop ? 1 : 0,
        req.atMs,
        req.subscriptionId
      )
      if (isPermanentDrop && req.eventSeq !== undefined) {
        const watermark = this.settleDelivery(req.subscriptionId, req.eventSeq, sub.event_name)
        const { epoch } = this.getOrCreateEventMeta(sub.event_name)
        return {
          kind: 'gap' as const,
          generation: generation(sub.operation_id),
          subscriptionId: req.subscriptionId,
          event: sub.event_name,
          webhookId: mintWebhookId('gap'),
          cursor: encodeCursor(epoch, sub.event_name, watermark)
        }
      }
    })
    return { ok: true, ...(gap && { gap }) }
  }

  private handleControlPrepare(
    req: HubRpcMap['/control-prepare']['req']
  ): Promise<HubRpcMap['/control-prepare']['res']> {
    return this.runExpiringTx<HubRpcMap['/control-prepare']['res']>(
      req.currentMs,
      req.event,
      (expired) => {
        const sub = this.queryOne<SubscriptionRow>(
          'SELECT * FROM webhook_subscriptions WHERE subscription_id = ? AND event_name = ? LIMIT 1',
          req.subscriptionId,
          req.event
        )
        if (!sub || generation(sub.operation_id) !== req.generation) {
          return { deliver: false as const, expired }
        }
        const meta = this.getOrCreateEventMeta(req.event)
        return {
          deliver: true as const,
          url: sub.url,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
          sealedSecret: JSON.parse(sub.sealed_secret_json) as SealedSecret,
          latestCursor: encodeCursor(meta.epoch, req.event, Number(sub.watermark_seq)),
          expired
        }
      }
    )
  }

  /** Durable Object Alarm handler silently reclaiming expired webhook subscriptions and invoking cleanup hooks. */
  async alarm(): Promise<void> {
    const expired = this.runTransaction(() => this.expireSubscriptionsSync(Date.now()))
    await this.syncNextAlarm()
    if (expired.length === 0) {
      return
    }
    await Promise.allSettled(
      expired.map(async (ref) => {
        const hook = this.localEvents.get(ref.event)?.onUnsubscribe
        if (hook) {
          await hook({
            subscriptionId: ref.subscriptionId,
            event: ref.event,
            args: parseCanonicalArgs(ref.canonicalArgs),
            reason: 'expired'
          })
        }
      })
    )
  }

  /** Internal HTTP endpoint invoked by {@link workersEventRuntime} for DO RPC and SSE streaming. */
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    const { pathname } = new URL(request.url)
    try {
      const payload = (await request.json()) as unknown
      if (pathname === '/stream') {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private hub protocol and SQLite rows are written by this runtime.
        const raw = payload as Partial<HubStreamRequest> &
          Pick<HubStreamRequest, 'event' | 'cursor' | 'currentMs'>
        return this.handleStream({ ...raw, config: raw.config ?? DEFAULT_POLICY }, request.signal)
      }
      if (!Object.hasOwn(this.rpcHandlers, pathname)) {
        return new Response('Not Found', { status: 404 })
      }
      // oxlint-disable-next-line quality/no-unknown-returns, typescript/no-unsafe-type-assertion -- The caller owns the schema and validates or ignores this opaque value.
      const handler = this.rpcHandlers[pathname as keyof HubRpcMap] as (req: unknown) => unknown
      return Response.json(await handler(payload))
    } catch (error) {
      if (ProtocolError.isInstance(error)) {
        return Response.json(
          {
            protocolError: {
              code: error.code,
              message: error.message,
              ...(error.data !== undefined && { data: error.data })
            }
          },
          { status: 400 }
        )
      }
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      )
    }
  }
}

/**
 * Creates a configured {@link McpEventHub} Durable Object class with static
 * `events` wired in for `matches` filtering and `alarm()` `onUnsubscribe` cleanup.
 * @beta
 */
export function createEventHub<Env = unknown>(
  options: CreateEventHubOptions = {}
): new (ctx: WorkersDurableObjectState, env: Env) => McpEventHub<Env> {
  compiledHubEventsCache.set(options, compileHubEvents(options.events))
  return class ConfiguredMcpEventHub extends McpEventHub<Env> {
    constructor(ctx: WorkersDurableObjectState, env: Env) {
      super(ctx, env, options)
    }
  }
}
