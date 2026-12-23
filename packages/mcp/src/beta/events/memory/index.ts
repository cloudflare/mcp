import { refreshGuard } from '../shared.js'
import type { RefreshGuard } from '../shared.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { EventOccurrence, PublishResult, WebhookUnsubscribeReason } from '../event.js'
import { EventErrorCode } from '../runtime.js'
import type {
  CallbackErrorReason,
  EventRuntime,
  RevokeResult,
  RuntimePollInput,
  RuntimePollResult,
  RuntimePublishInput,
  RuntimeRevokeInput,
  RuntimeStreamError,
  RuntimeStreamEvent,
  RuntimeStreamHandle,
  RuntimeStreamInput,
  RuntimeStreamTermination,
  RuntimeSubscribeInput,
  RuntimeSubscribeResult,
  RuntimeUnsubscribeInput,
  RuntimeUnsubscribeResult,
  SealedSecret,
  SecretAad,
  SecretCipher,
  WebhookDeliveryStatus,
  WebhookEgress
} from '../runtime.js'
import {
  DEFAULT_DELIVERY_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_JOURNAL_SIZE,
  DEFAULT_MAX_RETRY_ATTEMPTS,
  DEFAULT_NEXT_POLL_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_VERIFICATION_CACHE_TTL_MS,
  DEFAULT_VERIFICATION_THROTTLE,
  assertPositiveInt,
  decodeCursor,
  encodeCursor,
  resolveHeartbeatMs
} from '../shared.js'
import {
  DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES,
  computeWebhookRetryDelayMs,
  createAesGcmSecretCipher,
  mintWebhookId,
  sendWebhookDelivery,
  verifyWebhookEndpoint
} from '../webhook/index.js'
import type {
  WebhookDeliveryAttemptResult,
  WebhookEventBody,
  WebhookGapEnvelope,
  WebhookTerminatedEnvelope
} from '../webhook/index.js'

/**
 * Configuration options for {@link memoryEventRuntime}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface MemoryEventRuntimeOptions {
  /** Maximum occurrences retained per event type before evicting oldest entries. Defaults to `1000`. */
  readonly maxJournalSize?: number
  /** Optional maximum retention age in milliseconds; older entries are pruned and trigger `truncated: true`. */
  readonly retentionMs?: number
  /** Maximum serialized webhook delivery body size in bytes. Defaults to `262144` (256 KiB). */
  readonly maxPayloadBytes?: number
  /** Maximum delivery attempts per occurrence (including the initial attempt). Defaults to `4`. */
  readonly maxRetryAttempts?: number
  /** Server name bound into webhook secret AAD when encrypting/decrypting signing secrets. */
  readonly serverName?: string
  /** Controllable clock returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number
  /**
   * Sends webhook verification and delivery requests. Webhooks are disabled
   * until an explicit `fetch` handler is passed.
   * Inject a mock receiver, simulate failures, or enforce an outbound policy
   * (restrict destinations at connection time and refuse redirects).
   * Verification runs on subscribe. Call `runtime.flush()` to send due deliveries and retries.
   */
  readonly fetch?: (request: Request) => Response | Promise<Response>
}

/**
 * In-memory implementation of {@link EventRuntime} for local development and tests.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface MemoryEventRuntime extends EventRuntime {
  /** Returns the current clock timestamp in epoch milliseconds. */
  now(): number
  /** Opens a live push stream with atomic replay-from-cursor and live tail fan-out. */
  openStream(input: RuntimeStreamInput): Promise<RuntimeStreamHandle>
  /** Creates or refreshes a webhook subscription after verification handshake. */
  subscribe(input: RuntimeSubscribeInput): Promise<RuntimeSubscribeResult>
  /** Removes an active webhook subscription and cancels pending deliveries. */
  unsubscribe(input: RuntimeUnsubscribeInput): Promise<RuntimeUnsubscribeResult>
  /** Returns whether an active (non-expired) webhook subscription currently exists. */
  hasActiveSubscription(input: {
    readonly subscriptionId: string
    readonly principal: string
    readonly event: string
  }): Promise<boolean>
  /**
   * Drains webhook deliveries, retries and control notices due at `now()`.
   * No background timer runs. Call again when a retry becomes due.
   */
  flush(): Promise<void>
}

interface JournalEntry {
  readonly seq: number
  readonly recordedAtMs: number
  readonly occurrence: EventOccurrence
  readonly subscriptionId?: string
}

interface EventJournal {
  readonly event: string
  headSeq: number
  /** Sequence number of the newest evicted entry (`seq <= baseSeq` are no longer retained for poll/stream). */
  baseSeq: number
  entries: Array<JournalEntry>
  /** Evicted journal entries temporarily retained while unsettled webhook deliveries still reference them. */
  retainedForDelivery: Map<number, JournalEntry>
  /** Deduplication index: `${subscriptionId ?? ''}\0${eventId}` -> seq. */
  seenIds: Map<string, number>
}

interface ActiveStream {
  readonly event: string
  readonly principal: string | undefined
  readonly matches: ((occurrence: EventOccurrence) => boolean) | undefined
  readonly onEvent: (item: RuntimeStreamEvent) => void | Promise<void>
  readonly onError: ((error: RuntimeStreamError) => void | Promise<void>) | undefined
  readonly onTerminated: (termination: RuntimeStreamTermination) => void | Promise<void>
  closed: boolean
  readonly cleanup: () => void
}

const MAX_UNSETTLED_DELIVERY_RETENTION_MS = 60 * 60 * 1000

interface PendingEventDelivery {
  readonly seq: number
  readonly occurrence: EventOccurrence
  readonly webhookId: string
  readonly createdAtMs: number
  attempts: number
  nextAttemptAtMs: number
  settled: boolean
}

interface PendingControlDelivery {
  readonly kind: 'gap' | 'terminated'
  readonly subscriptionId: string
  readonly event: string
  readonly url: string
  sealedSecret: SealedSecret
  aad: SecretAad
  readonly webhookId: string
  body: WebhookGapEnvelope | WebhookTerminatedEnvelope
  attempts: number
  nextAttemptAtMs: number
}

interface ActiveWebhookSubscription {
  readonly id: string
  readonly principal: string
  readonly event: string
  canonicalArgs: string
  readonly url: string
  sealedSecret: SealedSecret
  aad: SecretAad
  expiresAtMs: number | null
  matches: ((occurrence: EventOccurrence) => boolean) | undefined
  onUnsubscribe:
    | ((input: {
        readonly subscriptionId: string
        readonly reason: WebhookUnsubscribeReason
      }) => void | Promise<void>)
    | undefined
  unsubscribed: boolean
  watermarkSeq: number
  inFlight: Array<PendingEventDelivery>
  deliveredEventIds: Set<string>
  version: string
  active: boolean
  lastDeliveryAt: string | null
  lastError: CallbackErrorReason | null
  failedSince: string | undefined
  hadDroppedEvent: boolean
}

function effectiveOccurrenceMs(entry: JournalEntry): number {
  const parsed = Date.parse(entry.occurrence.timestamp)
  return Number.isNaN(parsed) ? entry.recordedAtMs : parsed
}
function dedupKey(eventId: string, subscriptionId: string | undefined): string {
  return `${subscriptionId ?? ''}\0${eventId}`
}

function verificationCacheKey(principal: string, canonicalUrl: string): string {
  return JSON.stringify([principal, canonicalUrl])
}

function addToSetMap<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

function removeFromSetMap<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key)
  if (!set) {
    return
  }
  set.delete(value)
  if (set.size === 0) {
    map.delete(key)
  }
}

/**
 * Creates an in-memory {@link EventRuntime}. Used automatically by
 * `createServer` when `eventRuntime` is omitted. Webhooks are disabled until
 * an explicit `fetch` handler is passed. For webhook tests, keep an explicit
 * `memoryEventRuntime({ fetch })` and call `flush()` for due deliveries and retries.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function memoryEventRuntime(options: MemoryEventRuntimeOptions = {}): MemoryEventRuntime {
  const maxJournalSize = options.maxJournalSize ?? DEFAULT_MAX_JOURNAL_SIZE
  const retentionMs = options.retentionMs
  const now = options.now ?? (() => Date.now())
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES
  const maxRetryAttempts = options.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS
  const configuredServerName = options.serverName

  assertPositiveInt('maxJournalSize', maxJournalSize)
  assertPositiveInt('maxPayloadBytes', maxPayloadBytes)
  assertPositiveInt('maxRetryAttempts', maxRetryAttempts)
  if (retentionMs !== undefined && (!Number.isFinite(retentionMs) || retentionMs < 0)) {
    throw new RangeError('retentionMs must be a non-negative finite number')
  }

  const { fetch: send } = options
  const webhooksEnabled = send !== undefined
  const egress: WebhookEgress | undefined =
    send !== undefined ? { fetch: (request) => Promise.resolve(send(request)) } : undefined

  const secretCipher: SecretCipher = createAesGcmSecretCipher()

  // Workers disallow randomness at module scope, where servers are often created.
  let epoch: string | undefined
  const getEpoch = () => (epoch ??= crypto.randomUUID())
  const journals = new Map<string, EventJournal>()
  const activeStreams = new Map<string, Set<ActiveStream>>()
  const revokedPrincipals = new Map<string, number>()
  const webhookSubscriptions = new Map<string, ActiveWebhookSubscription>()
  // Only in-flight requests own reservations; failures release them in finally.
  const pending = new Map<string, { principal: string; event: string; id: string; users: number }>()
  const webhooksByEvent = new Map<string, Set<ActiveWebhookSubscription>>()
  const pendingControlDeliveries: Array<PendingControlDelivery> = []
  const verificationCache = new Map<string, number>()
  const verificationAttemptsByHost = new Map<string, Array<number>>()
  const verificationAttemptsByPrincipalHost = new Map<string, Array<number>>()
  const verificationAttemptsByPrincipal = new Map<string, Array<number>>()
  let nextVerificationSweep = 0
  let flushPromise: Promise<void> | undefined
  let flushPending = false

  function getJournal(event: string): EventJournal {
    let journal = journals.get(event)
    if (!journal) {
      journal = {
        event,
        headSeq: 0,
        baseSeq: 0,
        entries: [],
        retainedForDelivery: new Map(),
        seenIds: new Map()
      }
      journals.set(event, journal)
    }
    return journal
  }

  function hasActiveNoExpirySubscriptionForUrl(principal: string, canonicalUrl: string): boolean {
    for (const sub of webhookSubscriptions.values()) {
      if (sub.principal === principal && sub.url === canonicalUrl && sub.expiresAtMs === null) {
        return true
      }
    }
    return false
  }

  function removePendingControlDelivery(target: PendingControlDelivery): void {
    const idx = pendingControlDeliveries.indexOf(target)
    if (idx !== -1) {
      pendingControlDeliveries.splice(idx, 1)
    }
  }

  function advanceWatermark(sub: ActiveWebhookSubscription): void {
    while (sub.inFlight[0]?.settled) {
      const head = sub.inFlight[0]
      sub.inFlight.shift()
      if (head.seq > sub.watermarkSeq) {
        sub.watermarkSeq = head.seq
      }
    }
  }

  function markGapDropped(item: PendingControlDelivery): void {
    if (item.kind === 'gap') {
      const sub = webhookSubscriptions.get(item.subscriptionId)
      if (sub) {
        sub.hadDroppedEvent = true
      }
    }
  }

  function createControlDelivery(
    sub: ActiveWebhookSubscription,
    kind: 'gap' | 'terminated',
    body: WebhookGapEnvelope | WebhookTerminatedEnvelope,
    currentMs: number
  ): PendingControlDelivery {
    return {
      kind,
      subscriptionId: sub.id,
      event: sub.event,
      url: sub.url,
      sealedSecret: sub.sealedSecret,
      aad: sub.aad,
      webhookId: mintWebhookId(kind),
      body,
      attempts: 0,
      nextAttemptAtMs: currentMs
    }
  }

  function enqueueGapEnvelope(
    sub: ActiveWebhookSubscription,
    freshCursor: string,
    currentMs: number
  ): void {
    const body: WebhookGapEnvelope = { type: 'gap', cursor: freshCursor }
    const existingIndex = pendingControlDeliveries.findIndex(
      (item) => item.kind === 'gap' && item.subscriptionId === sub.id
    )
    const existing = pendingControlDeliveries[existingIndex]
    if (existing) {
      if (existing.attempts === 0) {
        existing.body = body
        existing.sealedSecret = sub.sealedSecret
        existing.aad = sub.aad
        return
      }
      pendingControlDeliveries[existingIndex] = createControlDelivery(sub, 'gap', body, currentMs)
      return
    }
    pendingControlDeliveries.push(createControlDelivery(sub, 'gap', body, currentMs))
  }

  function removePendingGapEnvelopes(subscriptionId: string): void {
    for (let i = pendingControlDeliveries.length - 1; i >= 0; i -= 1) {
      const item = pendingControlDeliveries[i]
      if (item?.kind === 'gap' && item.subscriptionId === subscriptionId) {
        pendingControlDeliveries.splice(i, 1)
      }
    }
  }

  function enqueueTerminatedEnvelope(
    sub: ActiveWebhookSubscription,
    error: WebhookTerminatedEnvelope['error'],
    currentMs: number
  ): void {
    pendingControlDeliveries.push(
      createControlDelivery(sub, 'terminated', { type: 'terminated', error }, currentMs)
    )
  }

  function hasUnsettledDelivery(event: string, seq: number): boolean {
    const subs = webhooksByEvent.get(event)
    if (!subs || subs.size === 0) {
      return false
    }
    for (const sub of subs) {
      if (sub.inFlight.some((item) => !item.settled && item.seq === seq)) {
        return true
      }
    }
    return false
  }

  function cleanupEvictedJournalEntries(journal: EventJournal): void {
    if (journal.retainedForDelivery.size === 0) {
      return
    }
    const subs = webhooksByEvent.get(journal.event)
    for (const [seq, entry] of journal.retainedForDelivery) {
      if (!hasUnsettledDelivery(journal.event, seq)) {
        journal.retainedForDelivery.delete(seq)
        if (subs) {
          for (const sub of subs) {
            sub.deliveredEventIds.delete(entry.occurrence.eventId)
          }
        }
      }
    }
  }

  function detachWebhookSubscription(sub: ActiveWebhookSubscription): void {
    webhookSubscriptions.delete(sub.id)
    removeFromSetMap(webhooksByEvent, sub.event, sub)
    sub.inFlight.length = 0
    removePendingGapEnvelopes(sub.id)
    const journal = journals.get(sub.event)
    if (journal) {
      cleanupEvictedJournalEntries(journal)
    }
  }

  async function invokeOnUnsubscribeOnce(
    sub: ActiveWebhookSubscription,
    reason: WebhookUnsubscribeReason
  ): Promise<void> {
    if (sub.unsubscribed) {
      return
    }
    sub.unsubscribed = true
    // Both expiry and revocation already isolate failures via Promise.allSettled.
    await sub.onUnsubscribe?.({ subscriptionId: sub.id, reason })
  }

  async function expireSubscriptions(currentMs: number, eventFilter?: string): Promise<void> {
    if (currentMs >= nextVerificationSweep) {
      const { windowMs } = DEFAULT_VERIFICATION_THROTTLE
      nextVerificationSweep = currentMs + windowMs
      for (const [key, expiry] of verificationCache) {
        if (expiry <= currentMs) {
          verificationCache.delete(key)
        }
      }
      for (const map of [
        verificationAttemptsByHost,
        verificationAttemptsByPrincipalHost,
        verificationAttemptsByPrincipal
      ]) {
        for (const [key, attempts] of map) {
          if (attempts.every((at) => at <= currentMs - windowMs)) {
            map.delete(key)
          }
        }
      }
    }
    const expired: Array<ActiveWebhookSubscription> = []
    const candidates: Iterable<ActiveWebhookSubscription> =
      eventFilter !== undefined
        ? (webhooksByEvent.get(eventFilter) ?? [])
        : webhookSubscriptions.values()

    // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
    for (const sub of [...candidates]) {
      if (sub.expiresAtMs !== null && currentMs >= sub.expiresAtMs) {
        expired.push(sub)
      }
    }
    if (expired.length === 0) {
      return
    }
    for (const sub of expired) {
      // Finite TTL expiry is silent resource reclamation per ext-events@c77b84395e
      // (never emits a `terminated` / `-32024 Forbidden` envelope).
      detachWebhookSubscription(sub)
    }
    await Promise.allSettled(expired.map((sub) => invokeOnUnsubscribeOnce(sub, 'expired')))
  }

  function expireOrphanedDeliveries(journal: EventJournal, currentMs: number): void {
    if (journal.baseSeq <= 0) {
      return
    }
    const subs = webhooksByEvent.get(journal.event)
    if (!subs || subs.size === 0) {
      cleanupEvictedJournalEntries(journal)
      return
    }
    const orphanCutoffMs = currentMs - MAX_UNSETTLED_DELIVERY_RETENTION_MS
    let droppedAny = false
    for (const sub of subs) {
      let truncatedUnacked = false
      const remaining: Array<PendingEventDelivery> = []
      for (const item of sub.inFlight) {
        if (item.seq <= journal.baseSeq && !item.settled && item.createdAtMs <= orphanCutoffMs) {
          truncatedUnacked = true
        } else {
          remaining.push(item)
        }
      }
      if (!truncatedUnacked) {
        continue
      }
      droppedAny = true
      sub.hadDroppedEvent = true
      sub.inFlight = remaining
      const minRemainingUnsettled = remaining.reduce<number | undefined>(
        (min, item) => (!item.settled && (min === undefined || item.seq < min) ? item.seq : min),
        undefined
      )
      const safeUpperSeq =
        minRemainingUnsettled !== undefined
          ? Math.min(journal.baseSeq, minRemainingUnsettled - 1)
          : journal.baseSeq
      if (safeUpperSeq > sub.watermarkSeq) {
        sub.watermarkSeq = safeUpperSeq
      }
      advanceWatermark(sub)
      enqueueGapEnvelope(sub, encodeCursor(getEpoch(), sub.event, sub.watermarkSeq), currentMs)
    }
    if (droppedAny) {
      cleanupEvictedJournalEntries(journal)
    }
  }

  function evictOldest(journal: EventJournal, currentMs: number): void {
    const evicted = journal.entries.shift()
    if (!evicted) {
      return
    }
    journal.baseSeq = evicted.seq
    const key = dedupKey(evicted.occurrence.eventId, evicted.subscriptionId)
    if (journal.seenIds.get(key) === evicted.seq) {
      journal.seenIds.delete(key)
    }

    if (hasUnsettledDelivery(journal.event, evicted.seq)) {
      journal.retainedForDelivery.set(evicted.seq, evicted)
    } else {
      const subs = webhooksByEvent.get(journal.event)
      if (subs) {
        for (const sub of subs) {
          sub.deliveredEventIds.delete(evicted.occurrence.eventId)
        }
      }
    }
    expireOrphanedDeliveries(journal, currentMs)
  }

  function pruneExpired(journal: EventJournal, currentMs: number): void {
    let evictedAny = false
    if (retentionMs !== undefined) {
      const cutoff = currentMs - retentionMs
      while (journal.entries[0] && journal.entries[0].recordedAtMs < cutoff) {
        evictOldest(journal, currentMs)
        evictedAny = true
      }
    }
    if (!evictedAny && journal.baseSeq > 0) {
      expireOrphanedDeliveries(journal, currentMs)
    }
  }

  function enqueueWebhookOccurrence(
    sub: ActiveWebhookSubscription,
    entry: JournalEntry,
    currentMs: number
  ): void {
    if (sub.deliveredEventIds.has(entry.occurrence.eventId)) {
      return
    }
    sub.deliveredEventIds.add(entry.occurrence.eventId)
    while (sub.deliveredEventIds.size > maxJournalSize) {
      const oldest = sub.deliveredEventIds.values().next().value
      if (oldest === undefined) {
        break
      }
      sub.deliveredEventIds.delete(oldest)
    }
    sub.inFlight.push({
      seq: entry.seq,
      occurrence: entry.occurrence,
      webhookId: mintWebhookId(),
      createdAtMs: currentMs,
      attempts: 0,
      nextAttemptAtMs: currentMs,
      settled: false
    })
  }

  function recordVerificationAttemptOrThrow(
    principal: string,
    canonicalUrl: string,
    currentMs: number
  ): void {
    const hostname = new URL(canonicalUrl).hostname
    const windowStart = currentMs - DEFAULT_VERIFICATION_THROTTLE.windowMs
    const phKey = `${principal}\0${hostname}`
    const recentPh = (verificationAttemptsByPrincipalHost.get(phKey) ?? []).filter(
      (ts) => ts > windowStart
    )
    const recentP = (verificationAttemptsByPrincipal.get(principal) ?? []).filter(
      (ts) => ts > windowStart
    )
    const recentH = (verificationAttemptsByHost.get(hostname) ?? []).filter(
      (ts) => ts > windowStart
    )
    const maxPerPrincipalHost = DEFAULT_VERIFICATION_THROTTLE.maxAttempts
    const maxPerPrincipal = maxPerPrincipalHost * 3
    const maxPerHost = maxPerPrincipalHost * 10
    if (
      recentPh.length >= maxPerPrincipalHost ||
      recentP.length >= maxPerPrincipal ||
      recentH.length >= maxPerHost
    ) {
      verificationAttemptsByPrincipalHost.set(phKey, recentPh)
      verificationAttemptsByPrincipal.set(principal, recentP)
      verificationAttemptsByHost.set(hostname, recentH)
      throw new ProtocolError(
        EventErrorCode.ResourceExhausted,
        'Verification challenge rate limit exceeded',
        {
          limit: 'verification_challenges',
          max: maxPerPrincipalHost
        }
      )
    }
    recentPh.push(currentMs)
    recentP.push(currentMs)
    recentH.push(currentMs)
    verificationAttemptsByPrincipalHost.set(phKey, recentPh)
    verificationAttemptsByPrincipal.set(principal, recentP)
    verificationAttemptsByHost.set(hostname, recentH)
  }

  function buildDeliveryStatus(sub: ActiveWebhookSubscription): WebhookDeliveryStatus {
    return {
      active: sub.active,
      lastDeliveryAt: sub.lastDeliveryAt,
      lastError: sub.lastError,
      ...(sub.failedSince !== undefined && { failedSince: sub.failedSince })
    }
  }

  function scanJournalReplay(
    journal: EventJournal,
    opts: {
      readonly event: string
      readonly cursor: string | null
      readonly currentMs: number
      readonly maxAgeMs?: number
      readonly maxEvents?: number
      readonly matches?: (occurrence: EventOccurrence) => boolean
      readonly onMatchError?: (error: unknown) => void
      readonly subscriptionId?: string
      readonly reservationHead?: number
    }
  ) {
    const { event, cursor, currentMs, maxAgeMs, maxEvents, matches, onMatchError, subscriptionId } =
      opts
    const decoded = cursor === null ? undefined : decodeCursor(cursor, event)
    // Publications during activation must not make a future cursor valid.
    const cursorHead = opts.reservationHead ?? journal.headSeq
    if (!decoded || decoded.epoch !== getEpoch() || decoded.seq > cursorHead) {
      return {
        reset: decoded !== undefined,
        entries: [] as Array<JournalEntry>,
        nextSeq: journal.headSeq,
        activeSeq: journal.headSeq,
        truncated: decoded !== undefined,
        hasMore: false
      }
    }

    let truncated = decoded.seq < journal.baseSeq
    const startSeq = truncated ? journal.baseSeq : decoded.seq
    const floorMs = maxAgeMs !== undefined ? currentMs - maxAgeMs : undefined
    const entries: Array<JournalEntry> = []
    let lastSeq = startSeq
    let skippedMaxSeq = startSeq
    let hasMore = false

    for (const entry of journal.entries) {
      if (entry.seq <= startSeq) {
        continue
      }
      // Subscription-scoped occurrences are reserved for their specific subscription.
      if (entry.subscriptionId !== undefined && entry.subscriptionId !== subscriptionId) {
        continue
      }
      if (entry.subscriptionId === undefined && matches) {
        let matched: boolean
        if (onMatchError) {
          try {
            matched = matches(entry.occurrence)
          } catch (error) {
            onMatchError(error)
            continue
          }
        } else {
          matched = matches(entry.occurrence)
        }
        if (!matched) {
          continue
        }
      }
      if (floorMs !== undefined && effectiveOccurrenceMs(entry) < floorMs) {
        truncated = true
        if (entries.length === 0 && entry.seq > skippedMaxSeq) {
          skippedMaxSeq = entry.seq
        }
        continue
      }
      if (maxEvents !== undefined && entries.length >= maxEvents) {
        hasMore = true
        break
      }
      entries.push(entry)
      lastSeq = entry.seq
    }

    return {
      reset: false,
      entries,
      nextSeq: hasMore ? lastSeq : journal.headSeq,
      activeSeq: entries.length > 0 ? skippedMaxSeq : journal.headSeq,
      truncated,
      hasMore
    }
  }

  function markSubFailure(
    sub: ActiveWebhookSubscription,
    failedAtMs: number,
    reason?: CallbackErrorReason
  ): void {
    if (reason !== undefined) {
      sub.lastError = reason
    }
    if (sub.failedSince === undefined) {
      sub.failedSince = new Date(failedAtMs).toISOString()
    }
  }

  function dropEventDelivery(sub: ActiveWebhookSubscription, item: PendingEventDelivery): void {
    if (webhookSubscriptions.get(sub.id) !== sub || item.settled) {
      return
    }
    sub.hadDroppedEvent = true
    item.settled = true
    advanceWatermark(sub)
    enqueueGapEnvelope(sub, encodeCursor(getEpoch(), sub.event, sub.watermarkSeq), now())
    const journal = journals.get(sub.event)
    if (journal) {
      cleanupEvictedJournalEntries(journal)
    }
  }

  async function deliverWebhookAttempt(target: {
    readonly url: string
    readonly eventName: string
    readonly subscriptionId: string
    readonly webhookId: string
    readonly sealedSecret: SealedSecret
    readonly aad: SecretAad
    readonly rawBody: string
    readonly attemptMs?: number
  }): Promise<WebhookDeliveryAttemptResult | undefined> {
    if (!egress) {
      return undefined
    }
    let secret: Uint8Array
    try {
      secret = await secretCipher.decrypt(target.sealedSecret, target.aad)
    } catch {
      return undefined
    }
    const attemptMs = target.attemptMs ?? now()
    return sendWebhookDelivery({
      egress,
      url: target.url,
      eventName: target.eventName,
      subscriptionId: target.subscriptionId,
      webhookId: target.webhookId,
      timestampSec: Math.floor(attemptMs / 1000),
      secret,
      rawBody: target.rawBody,
      maxPayloadBytes,
      timeoutMs: DEFAULT_DELIVERY_TIMEOUT_MS,
      nowMs: attemptMs
    })
  }

  function scheduleRetryOrExhaust(
    item: { attempts: number; nextAttemptAtMs: number },
    result: Extract<WebhookDeliveryAttemptResult, { readonly outcome: 'retry' }>,
    afterMs: number,
    onExhaust: () => void
  ): void {
    item.attempts += 1
    if (item.attempts >= maxRetryAttempts) {
      onExhaust()
      return
    }
    const delayMs = computeWebhookRetryDelayMs({
      baseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
      attempt: item.attempts,
      ...(result.status !== undefined && { status: result.status }),
      reason: result.reason,
      ...(result.retryAfterMs !== undefined && { retryAfterMs: result.retryAfterMs }),
      jitterFactor: 0
    })
    item.nextAttemptAtMs = afterMs + delayMs
  }

  async function drainControlDeliveries(currentMs: number): Promise<boolean> {
    let progressed = false
    // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
    for (const item of [...pendingControlDeliveries]) {
      if (!pendingControlDeliveries.includes(item)) {
        continue
      }
      if (item.kind === 'gap' && !webhookSubscriptions.has(item.subscriptionId)) {
        removePendingControlDelivery(item)
        continue
      }
      if (item.nextAttemptAtMs > currentMs) {
        continue
      }

      progressed = true
      const result = await deliverWebhookAttempt({
        url: item.url,
        eventName: item.event,
        subscriptionId: item.subscriptionId,
        webhookId: item.webhookId,
        sealedSecret: item.sealedSecret,
        aad: item.aad,
        rawBody: JSON.stringify(item.body)
      })
      // Unsubscribe or replacement may have removed this control while awaiting I/O.
      if (!pendingControlDeliveries.includes(item)) {
        continue
      }
      if (!result) {
        // Abandon undecryptable control delivery without crashing flush() for other subscriptions.
        markGapDropped(item)
        removePendingControlDelivery(item)
        continue
      }

      const afterMs = now()
      if (result.outcome === 'ok') {
        removePendingControlDelivery(item)
      } else if (result.outcome === 'fail') {
        markGapDropped(item)
        removePendingControlDelivery(item)
      } else {
        scheduleRetryOrExhaust(item, result, afterMs, () => {
          markGapDropped(item)
          removePendingControlDelivery(item)
        })
      }
    }
    return progressed
  }

  async function drainEventDeliveries(): Promise<boolean> {
    let progressed = false
    // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
    for (const sub of [...webhookSubscriptions.values()]) {
      const subNow = now()
      if (sub.expiresAtMs !== null && subNow >= sub.expiresAtMs) {
        await expireSubscriptions(subNow, sub.event)
        progressed = true
        continue
      }
      if (webhookSubscriptions.get(sub.id) !== sub) {
        continue
      }

      // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
      for (const item of [...sub.inFlight]) {
        if (webhookSubscriptions.get(sub.id) !== sub) {
          break
        }
        if (item.settled) {
          continue
        }
        const attemptMs = now()
        if (sub.expiresAtMs !== null && attemptMs >= sub.expiresAtMs) {
          await expireSubscriptions(attemptMs, sub.event)
          progressed = true
          break
        }
        if (item.nextAttemptAtMs > attemptMs) {
          continue
        }

        progressed = true
        const hasEarlierUnsettled = sub.inFlight.some(
          (other) => !other.settled && other.seq < item.seq
        )
        const payloadCursor = encodeCursor(
          getEpoch(),
          sub.event,
          hasEarlierUnsettled ? sub.watermarkSeq : item.seq
        )
        const body: WebhookEventBody = {
          eventId: item.occurrence.eventId,
          name: item.occurrence.name,
          timestamp: item.occurrence.timestamp,
          data: item.occurrence.data,
          cursor: payloadCursor,
          ...(item.occurrence._meta !== undefined && { _meta: item.occurrence._meta })
        }

        const result = await deliverWebhookAttempt({
          url: sub.url,
          eventName: sub.event,
          subscriptionId: sub.id,
          webhookId: item.webhookId,
          sealedSecret: sub.sealedSecret,
          aad: sub.aad,
          rawBody: JSON.stringify(body),
          attemptMs
        })
        if (!result) {
          // Isolate decrypt failure to this delivery so other subscriptions are not starved.
          markSubFailure(sub, now())
          dropEventDelivery(sub, item)
          continue
        }

        const afterMs = now()
        if (result.outcome === 'ok') {
          sub.lastDeliveryAt = new Date(afterMs).toISOString()
          sub.lastError = null
          sub.failedSince = undefined
          sub.active = true
          item.settled = true
          advanceWatermark(sub)
          const journal = journals.get(sub.event)
          if (journal) {
            cleanupEvictedJournalEntries(journal)
          }
        } else if (result.outcome === 'fail') {
          markSubFailure(sub, afterMs, result.reason)
          dropEventDelivery(sub, item)
        } else {
          markSubFailure(sub, afterMs, result.reason)
          scheduleRetryOrExhaust(item, result, afterMs, () => dropEventDelivery(sub, item))
        }
      }
    }
    return progressed
  }

  async function runFlushLoop(): Promise<void> {
    do {
      flushPending = false
      const initialMs = now()
      await expireSubscriptions(initialMs)
      for (const journal of journals.values()) {
        pruneExpired(journal, initialMs)
      }

      while (true) {
        const controlProgressed = await drainControlDeliveries(now())
        const eventProgressed = await drainEventDeliveries()
        if (!controlProgressed && !eventProgressed) {
          break
        }
      }
    } while (flushPending)
  }

  return {
    ...(configuredServerName !== undefined && { serverName: configuredServerName }),
    now,

    async publish(input: RuntimePublishInput): Promise<PublishResult> {
      const { occurrence, subscriptionId } = input
      const journal = getJournal(occurrence.name)
      const currentMs = now()
      await expireSubscriptions(currentMs, occurrence.name)
      pruneExpired(journal, currentMs)

      const key = dedupKey(occurrence.eventId, subscriptionId)
      const existingSeq = journal.seenIds.get(key)
      if (existingSeq !== undefined) {
        return {
          eventId: occurrence.eventId,
          cursor: encodeCursor(getEpoch(), occurrence.name, existingSeq),
          deduplicated: true
        }
      }

      const seq = ++journal.headSeq
      const entry: JournalEntry = {
        seq,
        recordedAtMs: currentMs,
        occurrence,
        ...(subscriptionId !== undefined && { subscriptionId })
      }
      journal.entries.push(entry)
      journal.seenIds.set(key, seq)

      while (journal.entries.length > maxJournalSize) {
        evictOldest(journal, currentMs)
      }

      const cursor = encodeCursor(getEpoch(), occurrence.name, seq)

      // Fan out unscoped occurrences to live push streams synchronously so
      // replay-to-live transitions cannot drop or reorder occurrences.
      if (subscriptionId === undefined) {
        const listeners = activeStreams.get(occurrence.name)
        if (listeners && listeners.size > 0) {
          // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
          for (const stream of [...listeners]) {
            if (stream.closed) {
              continue
            }
            let matched = true
            if (stream.matches) {
              try {
                matched = stream.matches(occurrence)
              } catch {
                if (stream.onError) {
                  void Promise.resolve(
                    stream.onError({
                      code: ProtocolErrorCode.InternalError,
                      message: 'Event filter failed'
                    })
                  ).catch(() => {})
                }
                continue
              }
            }
            if (matched) {
              void Promise.resolve(stream.onEvent({ occurrence, cursor })).catch(() => {})
            }
          }
        }

        // Fan out unscoped occurrences to matching active webhook subscriptions.
        const subs = webhooksByEvent.get(occurrence.name)
        if (subs && subs.size > 0) {
          for (const sub of subs) {
            let matched = true
            if (sub.matches) {
              try {
                matched = sub.matches(occurrence)
              } catch {
                matched = false
              }
            }
            if (matched) {
              enqueueWebhookOccurrence(sub, entry, currentMs)
            }
          }
        }
      } else {
        // Subscription-scoped occurrence: deliver ONLY to that specific webhook subscription.
        const target = webhookSubscriptions.get(subscriptionId)
        if (target && target.event === occurrence.name) {
          enqueueWebhookOccurrence(target, entry, currentMs)
        }
      }

      return {
        eventId: occurrence.eventId,
        cursor,
        deduplicated: false
      }
    },

    async poll(input: RuntimePollInput): Promise<RuntimePollResult> {
      const { event, cursor, maxAgeMs, maxEvents, matches } = input
      const journal = getJournal(event)
      const currentMs = now()
      pruneExpired(journal, currentMs)

      const replay = scanJournalReplay(journal, {
        event,
        cursor,
        currentMs,
        maxEvents: maxEvents ?? DEFAULT_MAX_EVENTS,
        ...(maxAgeMs !== undefined && { maxAgeMs }),
        ...(matches !== undefined && { matches })
      })

      return {
        events: replay.entries.map((entry) => entry.occurrence),
        cursor: encodeCursor(getEpoch(), event, replay.nextSeq),
        truncated: replay.truncated,
        hasMore: replay.hasMore,
        nextPollMs: DEFAULT_NEXT_POLL_MS
      }
    },

    async openStream(input: RuntimeStreamInput): Promise<RuntimeStreamHandle> {
      const {
        event,
        cursor,
        maxAgeMs,
        heartbeatMs: requestedHeartbeatMs,
        matches,
        principal,
        authStartedAtMs,
        signal,
        onEvent,
        onError,
        onTerminated
      } = input
      if (principal !== undefined && authStartedAtMs !== undefined) {
        const allRevokedAt = revokedPrincipals.get(`${principal}\0`)
        const eventRevokedAt = revokedPrincipals.get(`${principal}\0${event}`)
        if (
          (allRevokedAt !== undefined && allRevokedAt >= authStartedAtMs) ||
          (eventRevokedAt !== undefined && eventRevokedAt >= authStartedAtMs)
        ) {
          throw new ProtocolError(EventErrorCode.Forbidden, 'Access revoked')
        }
      }
      const journal = getJournal(event)
      const currentMs = now()
      pruneExpired(journal, currentMs)
      const heartbeatMs = resolveHeartbeatMs(requestedHeartbeatMs, DEFAULT_HEARTBEAT_MS)

      const replayErrors: Array<RuntimeStreamError> = []
      const scanned = scanJournalReplay(journal, {
        event,
        cursor,
        currentMs,
        ...(maxAgeMs !== undefined && { maxAgeMs }),
        ...(matches !== undefined && { matches }),
        onMatchError: () => {
          replayErrors.push({
            code: ProtocolErrorCode.InternalError,
            message: 'Event filter failed'
          })
        }
      })
      const replay: Array<RuntimeStreamEvent> = scanned.entries.map((entry) => ({
        occurrence: entry.occurrence,
        cursor: encodeCursor(getEpoch(), event, entry.seq)
      }))

      // Atomically register the live listener before returning (no awaits between
      // journal snapshot above and registration below).
      const onAbort = () => {
        closeStream()
      }
      const closeStream = () => {
        if (stream.closed) {
          return
        }
        stream.closed = true
        signal.removeEventListener('abort', onAbort)
        removeFromSetMap(activeStreams, event, stream)
      }

      const stream: ActiveStream = {
        event,
        principal,
        matches,
        onEvent,
        onError,
        onTerminated,
        closed: signal.aborted,
        cleanup: closeStream
      }

      if (!signal.aborted) {
        addToSetMap(activeStreams, event, stream)
        signal.addEventListener('abort', onAbort, { once: true })

        if (onError) {
          for (const replayError of replayErrors) {
            void Promise.resolve(onError(replayError)).catch(() => {})
          }
        }
      }

      return {
        cursor: encodeCursor(getEpoch(), event, scanned.activeSeq),
        truncated: scanned.truncated,
        heartbeatMs,
        replay,
        currentCursor: () => encodeCursor(getEpoch(), event, journal.headSeq),
        close: closeStream
      }
    },

    async hasActiveSubscription(
      input: RefreshGuard & {
        readonly subscriptionId: string
        readonly principal: string
        readonly event: string
      }
    ): Promise<boolean> {
      await expireSubscriptions(now(), input.event)
      const sub = webhookSubscriptions.get(input.subscriptionId)
      const guard = input[refreshGuard]
      if (!sub || sub.principal !== input.principal || sub.event !== input.event) {
        if (guard && !sub) {
          const reservation = pending.get(input.subscriptionId) ?? {
            users: 0,
            principal: input.principal,
            event: input.event,
            id: crypto.randomUUID()
          }
          reservation.users++
          pending.set(input.subscriptionId, reservation)
          guard.reservation = reservation.id
          guard.release = () => {
            reservation.users--
            if (reservation.users === 0 && pending.get(input.subscriptionId) === reservation) {
              pending.delete(input.subscriptionId)
            }
          }
        }
        return false
      }
      if (guard) {
        guard.version = sub.version
      }
      return true
    },

    supportsWebhook(): boolean {
      return webhooksEnabled
    },

    async subscribe(input: RuntimeSubscribeInput & RefreshGuard): Promise<RuntimeSubscribeResult> {
      if (!webhooksEnabled) {
        throw new ProtocolError(
          EventErrorCode.Unsupported,
          'Webhook delivery is disabled on memoryEventRuntime without an explicit fetch option',
          { feature: 'deliveryMode', value: 'webhook' }
        )
      }
      const currentMs = now()
      await expireSubscriptions(currentMs, input.event)

      // Do not authorize against one subscription and activate a different one.
      const expected = input[refreshGuard]?.version
      const reservation = input[refreshGuard]?.reservation
      const checkRefresh = () => {
        if (
          (expected !== undefined &&
            webhookSubscriptions.get(input.subscriptionId)?.version !== expected) ||
          (reservation !== undefined &&
            (pending.get(input.subscriptionId)?.id !== reservation ||
              webhookSubscriptions.has(input.subscriptionId)))
        ) {
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            'Subscription changed during authorization'
          )
        }
      }
      checkRefresh()

      // Validate cursor format before sending any outbound verification POST or
      // running upstream provisioning (`beforeActivate` / `onSubscribe`).
      if (input.cursor !== null) {
        decodeCursor(input.cursor, input.event)
      }

      // Capture journal head before verification / onSubscribe so brand-new
      // subscriptions with null or reset cursors replay { subscriptionId }-scoped
      // occurrences published during activation (parity with workersEventRuntime).
      const startSeq = getJournal(input.event).headSeq

      // Step 3: Verification handshake (cached per (principal, canonicalUrl) across arguments,
      // and persisted across active `expiresAtMs === null` subscriptions for the same URL).
      const cacheKey = verificationCacheKey(input.principal, input.url)
      const cachedUntil = verificationCache.get(cacheKey)
      const verifiedByCache = cachedUntil !== undefined && cachedUntil > currentMs
      if (!egress) {
        throw new ProtocolError(EventErrorCode.Unsupported, 'Webhook delivery unavailable')
      }
      if (!verifiedByCache && !hasActiveNoExpirySubscriptionForUrl(input.principal, input.url)) {
        recordVerificationAttemptOrThrow(input.principal, input.url, currentMs)
        const verification = await verifyWebhookEndpoint({
          egress,
          url: input.url,
          eventName: input.event,
          subscriptionId: input.subscriptionId,
          timestampSec: Math.floor(currentMs / 1000),
          secret: input.secret,
          timeoutMs: DEFAULT_DELIVERY_TIMEOUT_MS
        })
        if (!verification.ok) {
          throw new ProtocolError(
            EventErrorCode.CallbackEndpointError,
            'Callback endpoint verification failed',
            {
              reason: verification.reason
            }
          )
        }
        verificationCache.set(cacheKey, now() + DEFAULT_VERIFICATION_CACHE_TTL_MS)
      }

      // Expire any subscription that lapsed during verification before running `beforeActivate`.
      await expireSubscriptions(now(), input.event)

      checkRefresh()
      // Step 4: Optional upstream provisioning (`onSubscribe`) BEFORE persisting/activating.
      if (input.beforeActivate) {
        await input.beforeActivate()
      }

      // Step 5: Encrypt secret, persist & activate (rollback via `onUnsubscribe` if activation fails
      // and no live subscription remains).
      const aad: SecretAad = {
        serverName: configuredServerName ?? input.serverName ?? 'default',
        subscriptionId: input.subscriptionId
      }
      const existingBeforeEncrypt = webhookSubscriptions.get(input.subscriptionId)

      try {
        const sealedSecret = await secretCipher.encrypt(input.secret, aad)
        const postMs = now()
        await expireSubscriptions(postMs, input.event)

        const journal = getJournal(input.event)
        pruneExpired(journal, postMs)

        checkRefresh()
        const existing = webhookSubscriptions.get(input.subscriptionId)
        if (existing && existing.principal === input.principal && existing.event === input.event) {
          const deliveryStatus = buildDeliveryStatus(existing)
          const truncated = existing.hadDroppedEvent
          existing.hadDroppedEvent = false
          existing.version = crypto.randomUUID()
          existing.canonicalArgs = input.canonicalArgs
          existing.sealedSecret = sealedSecret
          existing.aad = aad
          existing.expiresAtMs = input.expiresAtMs
          existing.matches = input.matches
          existing.onUnsubscribe = input.onUnsubscribe
          existing.active = true
          // Refresh sealed secret on any pending gap envelope for this subscription too.
          for (const ctrl of pendingControlDeliveries) {
            if (ctrl.kind === 'gap' && ctrl.subscriptionId === existing.id) {
              ctrl.sealedSecret = sealedSecret
              ctrl.aad = aad
            }
          }

          if (existing.inFlight.length === 0 && journal.headSeq > existing.watermarkSeq) {
            existing.watermarkSeq = journal.headSeq
          }
          return {
            id: existing.id,
            cursor: encodeCursor(getEpoch(), existing.event, existing.watermarkSeq),
            truncated,
            deliveryStatus
          }
        }

        // A missing or reset cursor cannot replay history. Recover only scoped
        // occurrences published since this subscription's reservation.
        let replayEntries: Array<JournalEntry> = []
        let activeSeq = journal.headSeq
        let truncated: boolean

        const replay = scanJournalReplay(journal, {
          event: input.event,
          cursor: input.cursor,
          reservationHead: startSeq,
          currentMs: postMs,
          subscriptionId: input.subscriptionId,
          ...(input.maxAgeMs !== undefined && { maxAgeMs: input.maxAgeMs }),
          ...(input.matches !== undefined && { matches: input.matches, onMatchError: () => {} })
        })
        if (input.cursor !== null && !replay.reset) {
          replayEntries = replay.entries
          activeSeq = replay.activeSeq
          truncated = replay.truncated
        } else {
          // Evicted rows may have targeted this subscription, even if none remain.
          truncated = replay.reset || startSeq < journal.baseSeq
          const pendingStartSeq = Math.max(startSeq, journal.baseSeq)
          const floorMs = input.maxAgeMs !== undefined ? postMs - input.maxAgeMs : undefined
          let skippedMaxSeq = pendingStartSeq
          for (const entry of journal.entries) {
            if (entry.seq <= pendingStartSeq || entry.subscriptionId !== input.subscriptionId) {
              continue
            }
            if (floorMs !== undefined && effectiveOccurrenceMs(entry) < floorMs) {
              truncated = true
              if (replayEntries.length === 0 && entry.seq > skippedMaxSeq) {
                skippedMaxSeq = entry.seq
              }
              continue
            }
            replayEntries.push(entry)
          }
          if (replayEntries.length > 0) {
            activeSeq = Math.max(pendingStartSeq, skippedMaxSeq)
          }
        }

        const sub: ActiveWebhookSubscription = {
          version: crypto.randomUUID(),
          id: input.subscriptionId,
          principal: input.principal,
          event: input.event,
          canonicalArgs: input.canonicalArgs,
          url: input.url,
          sealedSecret,
          aad,
          expiresAtMs: input.expiresAtMs,
          matches: input.matches,
          onUnsubscribe: input.onUnsubscribe,
          unsubscribed: false,
          watermarkSeq: activeSeq,
          inFlight: [],
          deliveredEventIds: new Set(),
          active: true,
          lastDeliveryAt: null,
          lastError: null,
          failedSince: undefined,
          hadDroppedEvent: false
        }

        for (const entry of replayEntries) {
          enqueueWebhookOccurrence(sub, entry, postMs)
        }

        pending.delete(sub.id)
        webhookSubscriptions.set(sub.id, sub)
        addToSetMap(webhooksByEvent, sub.event, sub)

        return {
          id: sub.id,
          cursor: encodeCursor(getEpoch(), sub.event, sub.watermarkSeq),
          truncated
        }
      } catch (error) {
        await expireSubscriptions(now(), input.event)
        if (
          !webhookSubscriptions.has(input.subscriptionId) &&
          !existingBeforeEncrypt?.unsubscribed &&
          input.onUnsubscribe
        ) {
          try {
            await input.onUnsubscribe({
              subscriptionId: input.subscriptionId,
              reason: 'unsubscribe'
            })
          } catch {
            // Preserve the original activation failure.
          }
        }
        throw error
      }
    },

    async unsubscribe(input: RuntimeUnsubscribeInput): Promise<RuntimeUnsubscribeResult> {
      if (!webhooksEnabled) {
        throw new ProtocolError(
          EventErrorCode.Unsupported,
          'Webhook delivery is disabled on memoryEventRuntime without an explicit fetch option',
          { feature: 'deliveryMode', value: 'webhook' }
        )
      }
      await expireSubscriptions(now(), input.event)
      const reservation = pending.get(input.subscriptionId)
      if (reservation?.principal === input.principal && reservation.event === input.event) {
        pending.delete(input.subscriptionId)
      }
      const sub = webhookSubscriptions.get(input.subscriptionId)
      if (
        !sub ||
        sub.principal !== input.principal ||
        sub.event !== input.event ||
        sub.url !== input.url
      ) {
        return { removed: false }
      }

      sub.unsubscribed = true
      detachWebhookSubscription(sub)
      return { removed: true }
    },

    async revoke(input: RuntimeRevokeInput): Promise<RevokeResult> {
      const currentMs = now()
      const revokeKey = `${input.principal}\0${input.event ?? ''}`
      const prevRevokedAt = revokedPrincipals.get(revokeKey)
      if (prevRevokedAt === undefined || currentMs > prevRevokedAt) {
        revokedPrincipals.set(revokeKey, currentMs)
      }
      await expireSubscriptions(currentMs, input.event)

      for (const [id, reservation] of pending) {
        if (
          reservation.principal === input.principal &&
          (input.event === undefined || reservation.event === input.event)
        ) {
          pending.delete(id)
        }
      }
      const streamTargets: Array<ActiveStream> = []
      const eventStreams = input.event !== undefined ? activeStreams.get(input.event) : undefined
      const streamBuckets: Iterable<Set<ActiveStream>> =
        input.event !== undefined ? (eventStreams ? [eventStreams] : []) : activeStreams.values()

      for (const bucket of streamBuckets) {
        // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
        for (const stream of [...bucket]) {
          if (!stream.closed && stream.principal === input.principal) {
            streamTargets.push(stream)
          }
        }
      }

      const webhookTargets: Array<ActiveWebhookSubscription> = []
      const webhookCandidates: Iterable<ActiveWebhookSubscription> =
        input.event !== undefined
          ? (webhooksByEvent.get(input.event) ?? [])
          : webhookSubscriptions.values()

      // oxlint-disable-next-line unicorn/no-useless-spread -- Callbacks can mutate this collection during delivery; iterate a snapshot.
      for (const sub of [...webhookCandidates]) {
        if (sub.principal === input.principal) {
          webhookTargets.push(sub)
        }
      }

      const revokedCount = streamTargets.length + webhookTargets.length
      if (revokedCount === 0) {
        return { revokedCount: 0 }
      }

      // Detach all streams and webhook subscriptions before emitting termination
      // so concurrent publishes cannot deliver after revocation.
      for (const stream of streamTargets) {
        stream.cleanup()
      }

      const termination: RuntimeStreamTermination = {
        code: EventErrorCode.Forbidden,
        message: 'Forbidden',
        data: {
          reason: input.reason ?? 'Access revoked'
        }
      }

      for (const sub of webhookTargets) {
        detachWebhookSubscription(sub)
        enqueueTerminatedEnvelope(sub, termination, currentMs)
      }

      await Promise.allSettled([
        ...streamTargets.map((stream) => Promise.resolve(stream.onTerminated(termination))),
        ...webhookTargets.map((sub) => invokeOnUnsubscribeOnce(sub, 'revoked'))
      ])
      return { revokedCount }
    },

    flush(): Promise<void> {
      if (flushPromise !== undefined) {
        flushPending = true
        return flushPromise
      }
      const run = runFlushLoop().finally(() => {
        if (flushPromise === run) {
          flushPromise = undefined
          flushPending = false
        }
      })
      flushPromise = run
      return run
    }
  }
}
