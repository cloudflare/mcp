import { refreshGuard } from '../shared.js'
import type { RefreshGuard } from '../shared.js'
import type { EventFields } from '../event.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { EventOccurrence, PublishResult, WebhookUnsubscribeReason } from '../event.js'
import { EventErrorCode } from '../runtime.js'
import type {
  CallbackErrorReason,
  RevokeResult,
  RuntimeBoundEvent,
  RuntimePollInput,
  RuntimePollResult,
  RuntimePublishInput,
  RuntimeRevokeInput,
  RuntimeStreamError,
  RuntimeStreamEvent,
  RuntimeStreamHandle,
  RuntimeStreamInput,
  RuntimeSubscribeInput,
  RuntimeSubscribeResult,
  RuntimeUnsubscribeInput,
  RuntimeUnsubscribeResult,
  SealedSecret,
  SecretAad,
  SecretCipher,
  WebhookEgress
} from '../runtime.js'
import {
  DEFAULT_DELIVERY_TIMEOUT_MS,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_JOURNAL_SIZE,
  DEFAULT_MAX_RETRY_ATTEMPTS,
  DEFAULT_NEXT_POLL_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_VERIFICATION_THROTTLE,
  assertPositiveInt,
  decodeCursor,
  encodeCursor
} from '../shared.js'
import {
  DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES,
  computeWebhookRetryDelayMs,
  sendWebhookDelivery,
  verifyWebhookEndpoint
} from '../webhook/index.js'
import type {
  WebhookEventBody,
  WebhookGapEnvelope,
  WebhookTerminatedEnvelope
} from '../webhook/index.js'
import { workersSecretCipher } from './cipher.js'
import { workersPublicEgress } from './egress.js'
import { filterReplayRecords, isExpiredByMaxAge, parseCanonicalArgs } from './protocol.js'
import type {
  ExpiredSubscriptionRef,
  HubJournalRecord,
  HubPolicyConfig,
  HubGapJob,
  HubRpcMap,
  HubStreamFrame,
  HubStreamRequest
} from './protocol.js'
import type {
  WebhookDeliveryInfo,
  WorkersDurableObjectNamespace,
  WorkersDurableObjectStub,
  WorkersEventRuntime,
  WorkersEventRuntimeOptions,
  WorkersGapDeliveryMessage,
  WorkersMessage,
  WorkersMessageBatch,
  WorkersQueue,
  WorkersQueueMessage,
  WorkersTerminatedDeliveryMessage
} from './types.js'

const HUB_BASE_URL = 'https://mcp-event-hub'
const MAX_QUEUE_BATCH_SIZE = 100
const MAX_QUEUE_DELAY_SECONDS = 43_200 // 12 hours (Cloudflare Queues limit)
const QUEUE_DELIVERY_CONCURRENCY = 5

const isObject = (value: unknown): value is EventFields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// oxlint-disable-next-line quality/no-unknown-returns -- The caller owns the schema and validates or ignores this opaque value.
function safeCall(fn: () => unknown): Promise<void> {
  try {
    return Promise.resolve(fn()).then(
      () => undefined,
      () => undefined
    )
  } catch {
    return Promise.resolve()
  }
}

type QueuedDelivery = Exclude<WorkersQueueMessage, WorkersGapDeliveryMessage> | HubGapJob
function isQueueMessage(value: unknown): value is QueuedDelivery {
  if (!isObject(value) || typeof value.kind !== 'string') {
    return false
  }
  if (
    typeof value.subscriptionId !== 'string' ||
    typeof value.event !== 'string' ||
    typeof value.webhookId !== 'string'
  ) {
    return false
  }
  if (value.kind === 'event') {
    return typeof value.eventSeq === 'number' && Number.isFinite(value.eventSeq)
  }
  if (value.kind === 'gap') {
    return (
      typeof value.generation === 'string' &&
      (value.cursor === null || typeof value.cursor === 'string')
    )
  }
  if (value.kind === 'terminated') {
    return typeof value.url === 'string' && isObject(value.sealedSecret) && isObject(value.error)
  }
  return false
}

async function throwHubError(path: string, response: Response): Promise<never> {
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new Error(`McpEventHub ${path} failed with HTTP ${response.status}`)
  }
  if (isObject(parsed) && isObject(parsed.protocolError)) {
    const pe = parsed.protocolError
    if (typeof pe.code === 'number' && typeof pe.message === 'string') {
      throw new ProtocolError(pe.code, pe.message, pe.data)
    }
  }
  const detail =
    isObject(parsed) && typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`
  throw new Error(`McpEventHub ${path} failed: ${detail}`)
}

async function postHub(
  stub: WorkersDurableObjectStub,
  path: string,
  body: unknown,
  signal?: AbortSignal
): Promise<Response> {
  const response = await stub.fetch(`${HUB_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal !== undefined && { signal })
  })
  if (!response.ok) {
    await throwHubError(path, response)
  }
  return response
}

async function callHub<P extends keyof HubRpcMap>(
  stub: WorkersDurableObjectStub,
  path: P,
  body: HubRpcMap[P]['req']
): Promise<HubRpcMap[P]['res']> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The adapter recovers the type erased at the runtime boundary.
  return (await (await postHub(stub, path, body)).json()) as HubRpcMap[P]['res']
}

interface SseFrameReader {
  readNext(): Promise<HubStreamFrame | undefined>
  cancel(): Promise<void>
}

function createSseFrameReader(body: ReadableStream<Uint8Array>): SseFrameReader {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  const pending: Array<HubStreamFrame> = []
  let eof = false

  function drainBuffer(): void {
    while (true) {
      const sepIndex = buffer.indexOf('\n\n')
      if (sepIndex < 0) {
        break
      }
      const chunk = buffer.slice(0, sepIndex)
      buffer = buffer.slice(sepIndex + 2)
      const dataLines: Array<string> = []
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
      if (dataLines.length > 0) {
        try {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The adapter recovers the type erased at the runtime boundary.
          pending.push(JSON.parse(dataLines.join('\n')) as HubStreamFrame)
        } catch {
          // Ignore malformed SSE frame.
        }
      }
    }
  }

  return {
    async readNext(): Promise<HubStreamFrame | undefined> {
      while (pending.length === 0 && !eof) {
        const result = await reader.read()
        if (result.done) {
          eof = true
          buffer += decoder.decode()
          drainBuffer()
          break
        }
        buffer += decoder.decode(result.value, { stream: true })
        drainBuffer()
      }
      return pending.shift()
    },
    async cancel(): Promise<void> {
      eof = true
      await reader.cancel().catch(() => {})
    }
  }
}

interface ResolvedWorkersRuntimeConfig {
  readonly hub: WorkersDurableObjectNamespace
  readonly queue: WorkersQueue<WorkersQueueMessage> | undefined
  readonly webhooksEnabled: boolean
  readonly maxJournalSize: number
  readonly retentionMs: number | undefined
  readonly maxPayloadBytes: number
  readonly maxRetryAttempts: number
  readonly configuredServerName: string | undefined
  readonly policyConfig: HubPolicyConfig
  readonly secretCipher: SecretCipher | undefined
  readonly egress: WebhookEgress | undefined
  readonly onDelivery: ((info: WebhookDeliveryInfo) => void | Promise<void>) | undefined
}

type WebhookEnabledConfig = ResolvedWorkersRuntimeConfig & {
  readonly secretCipher: SecretCipher
  readonly egress: WebhookEgress
}

interface SecretCipherCache {
  key: string | Uint8Array | undefined
  cipher: SecretCipher | undefined
}

function isSameSecretKey(a: string | Uint8Array | undefined, b: string | Uint8Array): boolean {
  if (a === b) {
    return true
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
  if (a instanceof Uint8Array && b instanceof Uint8Array && a.byteLength === b.byteLength) {
    for (let i = 0; i < a.byteLength; i += 1) {
      if (a[i] !== b[i]) {
        return false
      }
    }
    return true
  }
  return false
}

function validateAndResolveOptions(
  options: WorkersEventRuntimeOptions,
  isLazy: boolean,
  cipherCache?: SecretCipherCache
): ResolvedWorkersRuntimeConfig {
  if (
    !options ||
    typeof options.hub?.idFromName !== 'function' ||
    typeof options.hub?.get !== 'function'
  ) {
    throw new TypeError(
      'workersEventRuntime requires a Durable Object namespace binding in options.hub'
    )
  }
  if (options.userAgent !== undefined) {
    if (
      typeof options.userAgent !== 'string' ||
      options.userAgent.trim().length === 0 ||
      /[\r\n]/.test(options.userAgent)
    ) {
      throw new RangeError('workersEventRuntime userAgent must be a non-empty single-line string')
    }
  }
  if (options.onDelivery !== undefined && typeof options.onDelivery !== 'function') {
    throw new TypeError('workersEventRuntime onDelivery must be a function')
  }

  const hasQueue = options.queue !== undefined
  const normalizedKey: string | Uint8Array | undefined =
    typeof options.secretKey === 'string'
      ? isLazy
        ? options.secretKey.trim() || undefined
        : options.secretKey.trim()
      : options.secretKey
  const hasSecretKey = normalizedKey !== undefined

  if (!isLazy) {
    if (hasQueue && !hasSecretKey) {
      throw new Error('workersEventRuntime requires secretKey when queue is provided')
    }
    if (!hasQueue && hasSecretKey) {
      throw new Error('workersEventRuntime requires queue when secretKey is provided')
    }
  } else if (!hasQueue && hasSecretKey) {
    throw new Error('workersEventRuntime requires queue when secretKey is provided')
  }

  const maxJournalSize = options.maxJournalSize ?? DEFAULT_MAX_JOURNAL_SIZE
  const retentionMs = options.retentionMs
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES
  const maxRetryAttempts = options.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS
  const configuredServerName = options.serverName

  assertPositiveInt('maxJournalSize', maxJournalSize)
  assertPositiveInt('maxPayloadBytes', maxPayloadBytes)
  assertPositiveInt('maxRetryAttempts', maxRetryAttempts)
  if (retentionMs !== undefined && (!Number.isFinite(retentionMs) || retentionMs < 0)) {
    throw new RangeError('retentionMs must be a non-negative finite number')
  }

  let validatedCipher: SecretCipher | undefined
  if (hasSecretKey) {
    if (
      cipherCache &&
      cipherCache.cipher !== undefined &&
      isSameSecretKey(cipherCache.key, normalizedKey)
    ) {
      validatedCipher = cipherCache.cipher
    } else {
      validatedCipher = workersSecretCipher({ key: normalizedKey })
      if (cipherCache) {
        cipherCache.key =
          typeof normalizedKey === 'string' ? normalizedKey : new Uint8Array(normalizedKey)
        cipherCache.cipher = validatedCipher
      }
    }
  }

  const webhooksEnabled =
    hasQueue && hasSecretKey && (!isLazy || options.strictlyPublicFetch === true)
  let secretCipher: SecretCipher | undefined
  let egress: WebhookEgress | undefined
  if (webhooksEnabled) {
    if (options.strictlyPublicFetch !== true) {
      throw new Error(
        'workersEventRuntime fails closed for webhook delivery unless strictlyPublicFetch: true is explicitly set ' +
          '(confirming the Worker enables the global_fetch_strictly_public compatibility flag).'
      )
    }
    secretCipher = validatedCipher
    egress = workersPublicEgress({
      strictlyPublicFetch: true,
      ...(options.userAgent !== undefined && { userAgent: options.userAgent })
    })
  }

  const policyConfig: HubPolicyConfig = {
    maxJournalSize,
    ...(retentionMs !== undefined && { retentionMs })
  }

  return {
    hub: options.hub,
    queue: options.queue,
    webhooksEnabled,
    maxJournalSize,
    retentionMs,
    maxPayloadBytes,
    maxRetryAttempts,
    configuredServerName,
    policyConfig,
    secretCipher,
    egress,
    onDelivery: options.onDelivery
  }
}

function computeQueueRetryDelaySeconds(
  attempt: number,
  detail?: {
    readonly status?: number
    readonly reason?: CallbackErrorReason
    readonly retryAfterMs?: number
  }
): number {
  const delayMs = computeWebhookRetryDelayMs({
    baseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
    attempt,
    ...(detail?.status !== undefined && { status: detail.status }),
    ...(detail?.reason !== undefined && { reason: detail.reason }),
    ...(detail?.retryAfterMs !== undefined && { retryAfterMs: detail.retryAfterMs }),
    jitterFactor: 0.2
  })
  return Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(0, Math.ceil(delayMs / 1000)))
}

function notifyDelivery(
  onDelivery: ((info: WebhookDeliveryInfo) => void | Promise<void>) | undefined,
  info: WebhookDeliveryInfo
): Promise<void> {
  return onDelivery ? safeCall(() => onDelivery(info)) : Promise.resolve()
}

export function workersEventRuntime(
  optionsOrFactory: WorkersEventRuntimeOptions | (() => WorkersEventRuntimeOptions)
): WorkersEventRuntime {
  const isLazy = typeof optionsOrFactory === 'function'
  const staticResolved: ResolvedWorkersRuntimeConfig | undefined = isLazy
    ? undefined
    : validateAndResolveOptions(optionsOrFactory, false)
  const cipherCache: SecretCipherCache = { key: undefined, cipher: undefined }
  let lastConfiguredServerName: string | undefined = staticResolved?.configuredServerName
  let hasBoundEvents = false

  const boundEvents = new Map<string, RuntimeBoundEvent>()
  const knownEvents = new Set<string>()
  let boundServerName: string | undefined

  const resolveServerName = (cfg?: ResolvedWorkersRuntimeConfig, fallback?: string): string =>
    cfg?.configuredServerName ?? boundServerName ?? fallback ?? 'default'

  function ensureResolved(): ResolvedWorkersRuntimeConfig {
    if (staticResolved !== undefined) {
      return staticResolved
    }
    const cfg = validateAndResolveOptions(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The adapter recovers the type erased at the runtime boundary.
      (optionsOrFactory as () => WorkersEventRuntimeOptions)(),
      true,
      cipherCache
    )
    assertServerNameConsistent(cfg.configuredServerName, boundServerName)
    lastConfiguredServerName = cfg.configuredServerName
    return cfg
  }

  function requireWebhooks(
    cfg: ResolvedWorkersRuntimeConfig,
    asProtocolError = true
  ): WebhookEnabledConfig {
    if (!cfg.webhooksEnabled || !cfg.secretCipher || !cfg.egress) {
      if (asProtocolError) {
        throw new ProtocolError(
          EventErrorCode.Unsupported,
          'Webhook delivery is not configured on workersEventRuntime',
          {
            feature: 'deliveryMode',
            value: 'webhook'
          }
        )
      }
      throw new Error(
        'workersEventRuntime.queue() requires webhook delivery to be configured (queue + secretKey + strictlyPublicFetch: true)'
      )
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The adapter recovers the type erased at the runtime boundary.
    return cfg as WebhookEnabledConfig
  }

  const getHubStubForKey = (
    cfg: ResolvedWorkersRuntimeConfig,
    key: string
  ): WorkersDurableObjectStub => cfg.hub.get(cfg.hub.idFromName(key))
  const getHubStub = (
    cfg: ResolvedWorkersRuntimeConfig,
    eventName: string
  ): WorkersDurableObjectStub => {
    knownEvents.add(eventName)
    return getHubStubForKey(cfg, eventName)
  }

  async function decryptSecret(
    cfg: WebhookEnabledConfig,
    subscriptionId: string,
    sealedSecret: SealedSecret
  ): Promise<Uint8Array | undefined> {
    const trustedAad: SecretAad = {
      serverName: resolveServerName(cfg),
      subscriptionId
    }
    try {
      return await cfg.secretCipher.decrypt(sealedSecret, trustedAad)
    } catch {
      return undefined
    }
  }

  function sendSignedDelivery(
    cfg: WebhookEnabledConfig,
    input: {
      readonly url: string
      readonly eventName: string
      readonly subscriptionId: string
      readonly webhookId: string
      readonly secret: Uint8Array
      readonly payload: unknown
    }
  ) {
    const currentMs = now()
    return sendWebhookDelivery({
      egress: cfg.egress,
      url: input.url,
      eventName: input.eventName,
      subscriptionId: input.subscriptionId,
      webhookId: input.webhookId,
      timestampSec: Math.floor(currentMs / 1000),
      secret: input.secret,
      rawBody: JSON.stringify(input.payload),
      maxPayloadBytes: cfg.maxPayloadBytes,
      timeoutMs: DEFAULT_DELIVERY_TIMEOUT_MS,
      nowMs: currentMs
    })
  }

  async function reportDeliveryOutcome(
    gaps: Map<string, HubGapJob>,
    stub: WorkersDurableObjectStub,
    body: {
      readonly subscriptionId: string
      readonly eventSeq?: number
      readonly generation?: string
      readonly webhookId: string
    },
    outcome: HubRpcMap['/delivery-outcome']['req']['outcome'],
    extra: {
      readonly reason?: CallbackErrorReason
      readonly exhausted?: boolean
      readonly atMs?: number
    } = {}
  ): Promise<void> {
    const { gap } = await callHub(stub, '/delivery-outcome', {
      webhookId: body.webhookId,
      subscriptionId: body.subscriptionId,
      ...(body.eventSeq !== undefined && { eventSeq: body.eventSeq }),
      ...(body.generation !== undefined && { generation: body.generation }),
      outcome,
      ...(extra.reason !== undefined && { reason: extra.reason }),
      ...(extra.exhausted !== undefined && { exhausted: extra.exhausted }),
      atMs: extra.atMs ?? now()
    })
    if (gap) {
      gaps.set(gap.subscriptionId, gap)
    }
  }

  async function sendGapJobsBestEffort(
    cfg: ResolvedWorkersRuntimeConfig,
    jobs: ReadonlyArray<WorkersQueueMessage> | undefined
  ): Promise<void> {
    if (!jobs || jobs.length === 0) {
      return
    }
    try {
      await sendToQueue(cfg, jobs)
    } catch {
      // Best-effort: unrelated gap-notice queue errors must not fail another caller's poll/stream.
    }
  }

  async function sendToQueue(
    cfg: ResolvedWorkersRuntimeConfig,
    messages: ReadonlyArray<WorkersQueueMessage>
  ): Promise<void> {
    const { queue } = cfg
    if (!queue || messages.length === 0) {
      return
    }
    for (let i = 0; i < messages.length; i += MAX_QUEUE_BATCH_SIZE) {
      const chunk = messages.slice(i, i + MAX_QUEUE_BATCH_SIZE)
      if (typeof queue.sendBatch === 'function') {
        await queue.sendBatch(chunk.map((body) => ({ body })))
      } else {
        await Promise.all(chunk.map((body) => queue.send(body)))
      }
    }
  }

  async function invokeUnsubscribeHooks(
    refs: ReadonlyArray<ExpiredSubscriptionRef>,
    reason: WebhookUnsubscribeReason
  ): Promise<void> {
    if (refs.length === 0) {
      return
    }
    await Promise.allSettled(
      refs.map(async (ref) => {
        const boundHook = boundEvents.get(ref.event)?.onUnsubscribe
        if (boundHook) {
          await boundHook({
            subscriptionId: ref.subscriptionId,
            event: ref.event,
            args: parseCanonicalArgs(ref.canonicalArgs),
            reason
          })
        }
      })
    )
  }

  function bindEvents(
    events: ReadonlyArray<RuntimeBoundEvent>,
    bindOptions?: { readonly serverName?: string }
  ): void {
    assertServerNameConsistent(
      staticResolved?.configuredServerName ?? lastConfiguredServerName,
      bindOptions?.serverName
    )
    assertServerNameConsistent(boundServerName, bindOptions?.serverName)
    hasBoundEvents = true
    if (bindOptions?.serverName !== undefined) {
      boundServerName = bindOptions.serverName
    }
    for (const ev of events) {
      boundEvents.set(ev.name, ev)
      knownEvents.add(ev.name)
    }
  }

  async function publish(input: RuntimePublishInput): Promise<PublishResult> {
    const cfg = ensureResolved()
    const { occurrence, subscriptionId } = input
    const response = await callHub(getHubStub(cfg, occurrence.name), '/publish', {
      occurrence,
      ...(subscriptionId !== undefined && { subscriptionId }),
      currentMs: now(),
      config: cfg.policyConfig
    })

    // Expiry is already committed; a publish retry cannot recover these rows.
    await invokeUnsubscribeHooks(response.expired, 'expired')
    await sendToQueue(cfg, [...response.gapJobs, ...response.eventJobs])

    return {
      eventId: response.eventId,
      cursor: response.cursor,
      deduplicated: response.deduplicated
    }
  }

  async function poll(input: RuntimePollInput): Promise<RuntimePollResult> {
    const cfg = ensureResolved()
    const { event, cursor, maxAgeMs, maxEvents, canonicalArgs, matches } = input
    const stub = getHubStub(cfg, event)
    const currentMs = now()

    if (cursor === null || matches === undefined) {
      const response = await callHub(stub, '/poll', {
        event,
        cursor,
        ...(maxAgeMs !== undefined && { maxAgeMs }),
        ...(maxEvents !== undefined && { maxEvents }),
        currentMs,
        config: cfg.policyConfig
      })
      await sendGapJobsBestEffort(cfg, response.gapJobs)
      return {
        events: response.events,
        cursor: response.cursor,
        truncated: response.truncated,
        hasMore: response.hasMore,
        nextPollMs: response.nextPollMs
      }
    }

    if (canonicalArgs !== undefined) {
      const response = await callHub(stub, '/poll', {
        event,
        cursor,
        ...(maxAgeMs !== undefined && { maxAgeMs }),
        ...(maxEvents !== undefined && { maxEvents }),
        canonicalArgs,
        serverName: resolveServerName(cfg),
        currentMs,
        config: cfg.policyConfig
      })
      await sendGapJobsBestEffort(cfg, response.gapJobs)
      if (response.filteredInHub) {
        return {
          events: response.events,
          cursor: response.cursor,
          truncated: response.truncated,
          hasMore: response.hasMore,
          nextPollMs: response.nextPollMs
        }
      }
    }

    const limit = maxEvents ?? DEFAULT_MAX_EVENTS
    const batchSize = Math.max(limit * 4, 200)
    const floorMs = maxAgeMs !== undefined ? currentMs - maxAgeMs : undefined
    const collected: Array<EventOccurrence> = []
    let truncated = false
    let hasMore = false
    let lastCollectedSeq = 0
    let epoch = ''
    let headSeq = 0
    let nextPollMs = DEFAULT_NEXT_POLL_MS
    let afterSeq: number | undefined

    while (true) {
      const response = await callHub(stub, '/poll', {
        event,
        cursor: afterSeq === undefined ? cursor : null,
        ...(afterSeq !== undefined && { afterSeq }),
        maxEvents: batchSize,
        rawEntries: true,
        currentMs,
        config: cfg.policyConfig
      })
      await sendGapJobsBestEffort(cfg, response.gapJobs)

      epoch = response.epoch
      headSeq = response.headSeq
      nextPollMs = response.nextPollMs
      truncated ||= response.truncated

      const records: ReadonlyArray<HubJournalRecord> = response.rawEntries ?? []
      let foundOverflow = false
      for (const record of records) {
        let matched: boolean
        try {
          matched = matches(record.occurrence)
        } catch {
          matched = false
        }
        if (!matched) {
          continue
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
          foundOverflow = true
          break
        }
      }

      const last = records.at(-1)
      if (foundOverflow || !response.hasMore || !last) {
        break
      }
      afterSeq = last.seq
    }

    return {
      events: collected,
      cursor: encodeCursor(epoch, event, hasMore ? lastCollectedSeq : headSeq),
      truncated,
      hasMore,
      nextPollMs
    }
  }

  async function openStream(input: RuntimeStreamInput): Promise<RuntimeStreamHandle> {
    const cfg = ensureResolved()
    const {
      event,
      cursor,
      maxAgeMs,
      heartbeatMs,
      matches,
      principal,
      signal,
      onEvent,
      onError,
      onTerminated,
      onClose
    } = input
    const stub = getHubStub(cfg, event)
    const currentMs = now()

    if (cursor !== null) {
      decodeCursor(cursor, event)
    }

    const serverName = resolveServerName(cfg)
    const streamBody: HubStreamRequest = {
      event,
      cursor,
      ...(heartbeatMs !== undefined && { heartbeatMs }),
      ...(principal !== undefined && { principal }),
      ...(input.authStartedAtMs !== undefined && { authStartedAtMs: input.authStartedAtMs }),
      ...(input.canonicalArgs !== undefined && { canonicalArgs: input.canonicalArgs }),
      serverName,
      currentMs,
      config: cfg.policyConfig
    }
    const response = await postHub(stub, '/stream', streamBody, signal)
    if (!response.body) {
      throw new Error('McpEventHub /stream returned an empty response body')
    }

    const frameReader = createSseFrameReader(response.body)
    const firstFrame = await frameReader.readNext()
    if (!firstFrame || firstFrame.type !== 'init') {
      await frameReader.cancel()
      throw new Error('McpEventHub /stream did not send initial snapshot frame')
    }

    if (firstFrame.gapJobs && firstFrame.gapJobs.length > 0) {
      await sendGapJobsBestEffort(cfg, firstFrame.gapJobs)
    }

    const { epoch } = firstFrame
    let latestSeq = firstFrame.headSeq
    const replayErrors: Array<RuntimeStreamError> = []
    const filtered = filterReplayRecords({
      records: firstFrame.replay,
      startSeq: firstFrame.startSeq,
      headSeq: firstFrame.headSeq,
      initialTruncated: firstFrame.truncated,
      currentMs,
      ...(maxAgeMs !== undefined && { maxAgeMs }),
      ...(matches !== undefined && { matches: (record) => matches(record.occurrence) }),
      onMatchError: () =>
        replayErrors.push({
          code: ProtocolErrorCode.InternalError,
          message: 'Event filter failed'
        })
    })
    const replay: Array<RuntimeStreamEvent> = filtered.records.map((record) => ({
      occurrence: record.occurrence,
      cursor: encodeCursor(epoch, event, record.seq)
    }))
    const activeSeq = cursor === null ? firstFrame.headSeq : filtered.watermarkSeq

    let closed = signal.aborted
    const close = async (): Promise<void> => {
      if (closed) {
        return
      }
      closed = true
      signal.removeEventListener('abort', onAbort)
      await frameReader.cancel()
    }
    const onAbort = () => {
      void close()
    }

    if (closed) {
      await frameReader.cancel()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })

      if (onError && replayErrors.length > 0) {
        for (const err of replayErrors) {
          void safeCall(() => onError(err))
        }
      }

      void (async () => {
        let terminated = false
        let unexpectedClose = false
        try {
          while (!closed && !signal.aborted) {
            const frame = await frameReader.readNext()
            if (!frame) {
              unexpectedClose = !closed && !signal.aborted && !terminated
              break
            }
            if (closed || signal.aborted) {
              break
            }
            if (frame.type === 'event') {
              if (frame.seq > latestSeq) {
                latestSeq = frame.seq
              }
              let matched = true
              if (matches) {
                try {
                  matched = matches(frame.occurrence)
                } catch {
                  if (onError) {
                    await safeCall(() =>
                      onError({
                        code: ProtocolErrorCode.InternalError,
                        message: 'Event filter failed'
                      })
                    )
                  }
                  continue
                }
              }
              if (matched) {
                await safeCall(() =>
                  onEvent({ occurrence: frame.occurrence, cursor: frame.cursor })
                )
              }
            } else if (frame.type === 'advance') {
              if (frame.seq > latestSeq) {
                latestSeq = frame.seq
              }
            } else if (frame.type === 'terminated') {
              terminated = true
              await safeCall(() => onTerminated(frame.termination))
              await close()
              break
            }
          }
        } catch {
          unexpectedClose = !closed && !signal.aborted && !terminated
        } finally {
          await close()
          if (unexpectedClose && onClose) {
            await safeCall(() => onClose())
          }
        }
      })()
    }

    return {
      cursor: encodeCursor(epoch, event, activeSeq),
      truncated: filtered.truncated,
      heartbeatMs: firstFrame.heartbeatMs,
      replay,
      currentCursor: () => encodeCursor(epoch, event, latestSeq),
      close
    }
  }

  async function hasActiveSubscription(
    input: RefreshGuard & {
      readonly subscriptionId: string
      readonly principal: string
      readonly event: string
    }
  ): Promise<boolean> {
    const cfg = ensureResolved()
    if (!cfg.webhooksEnabled) {
      return false
    }
    const guard = input[refreshGuard]
    const res = await callHub(getHubStub(cfg, input.event), '/has-active-subscription', {
      ...input,
      reserve: guard !== undefined,
      currentMs: now()
    })
    await invokeUnsubscribeHooks(res.expired, 'expired')
    if (guard && res.reservation !== undefined) {
      guard.reservation = res.reservation
    }
    if (guard && res.operationId !== undefined) {
      guard.version = res.operationId
    }
    return res.active
  }

  async function subscribe(
    input: RuntimeSubscribeInput & RefreshGuard
  ): Promise<RuntimeSubscribeResult> {
    const cfg = requireWebhooks(ensureResolved())
    assertServerNameConsistent(cfg.configuredServerName, input.serverName)
    assertServerNameConsistent(boundServerName, input.serverName)

    const currentMs = now()
    if (input.cursor !== null) {
      decodeCursor(input.cursor, input.event)
    }

    const stub = getHubStub(cfg, input.event)
    const expectedOperationId = input[refreshGuard]?.version
    const reservation = input[refreshGuard]?.reservation
    const check = await callHub(stub, '/verification-check', {
      ...(expectedOperationId !== undefined && { expectedOperationId }),
      ...(reservation !== undefined && { reservation }),
      subscriptionId: input.subscriptionId,
      principal: input.principal,
      event: input.event,
      canonicalArgs: input.canonicalArgs,
      canonicalUrl: input.url,
      currentMs
    })
    await invokeUnsubscribeHooks(check.expired, 'expired')

    if (check.status === 'stale') {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        'Subscription changed during authorization'
      )
    }
    if (check.status === 'throttled') {
      throw new ProtocolError(
        EventErrorCode.ResourceExhausted,
        'Verification challenge rate limit exceeded',
        {
          limit: 'verification_challenges',
          max: DEFAULT_VERIFICATION_THROTTLE.maxAttempts
        }
      )
    }

    if (check.status === 'verify') {
      const verification = await verifyWebhookEndpoint({
        egress: cfg.egress,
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
      await callHub(stub, '/verification-record', {
        principal: input.principal,
        canonicalUrl: input.url,
        currentMs: now()
      })
    }

    let beforeActivateRan = false
    if (input.beforeActivate) {
      await input.beforeActivate()
      beforeActivateRan = true
    }

    if (
      cfg.configuredServerName === undefined &&
      boundServerName === undefined &&
      input.serverName !== undefined
    ) {
      boundServerName = input.serverName
    }
    const serverName = resolveServerName(cfg)
    const wasActiveBefore = check.wasActiveBefore
    const operationId = check.operationId
    if (!operationId) {
      throw new Error('Missing subscription operation ID')
    }
    const { onUnsubscribe } = input

    const notifyLocalUnsubscribe = (reason: WebhookUnsubscribeReason): Promise<void> =>
      onUnsubscribe
        ? safeCall(() => onUnsubscribe({ subscriptionId: input.subscriptionId, reason }))
        : Promise.resolve()

    const notifyOtherExpired = (expired: ReadonlyArray<ExpiredSubscriptionRef>): Promise<void> =>
      invokeUnsubscribeHooks(
        expired.filter((ref) => ref.subscriptionId !== input.subscriptionId),
        'expired'
      )

    const reconcileInactive = async (
      stillActive: boolean,
      expiredRef: ExpiredSubscriptionRef | undefined,
      skipRollback = false
    ): Promise<void> => {
      if (stillActive) {
        return
      }
      if (expiredRef) {
        if (input.onUnsubscribe) {
          await notifyLocalUnsubscribe('expired')
        } else {
          await invokeUnsubscribeHooks([expiredRef], 'expired')
        }
      } else if (beforeActivateRan && !skipRollback) {
        await notifyLocalUnsubscribe('unsubscribe')
      }
    }

    const probeAndReconcile = async (): Promise<void> => {
      const status = await callHub(stub, '/has-active-subscription', {
        subscriptionId: input.subscriptionId,
        principal: input.principal,
        event: input.event,
        currentMs: now()
      }).catch(() => undefined)
      if (status) {
        await notifyOtherExpired(status.expired)
        await reconcileInactive(
          status.active,
          status.expired.find((ref) => ref.subscriptionId === input.subscriptionId)
        )
      } else {
        await reconcileInactive(wasActiveBefore, undefined)
      }
    }

    let activated: HubRpcMap['/subscribe-activate']['res']
    try {
      const sealedSecret = await cfg.secretCipher.encrypt(input.secret, {
        serverName,
        subscriptionId: input.subscriptionId
      })
      const postMs = now()

      activated = await callHub(stub, '/subscribe-activate', {
        subscriptionId: input.subscriptionId,
        operationId,
        principal: input.principal,
        event: input.event,
        serverName,
        canonicalArgs: input.canonicalArgs,
        url: input.url,
        sealedSecret,
        cursor: input.cursor,
        ...(input.maxAgeMs !== undefined && { maxAgeMs: input.maxAgeMs }),
        expiresAtMs: input.expiresAtMs,
        currentMs: postMs,
        config: cfg.policyConfig
      })
    } catch (error) {
      await probeAndReconcile()
      throw error
    }

    if (activated.cancelled) {
      const selfExpired = activated.expired.find(
        (ref) => ref.subscriptionId === input.subscriptionId
      )
      await notifyOtherExpired(activated.expired)
      await reconcileInactive(
        activated.stillActive,
        selfExpired,
        activated.supersededByPending === true
      )
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        'Subscription activation was cancelled or superseded by a concurrent operation'
      )
    }

    await notifyOtherExpired(activated.expired)
    try {
      await sendToQueue(cfg, [...activated.gapJobs, ...activated.replayJobs])
    } catch (error) {
      if (!activated.refreshed) {
        const rollback = await callHub(stub, '/rollback-subscribe', {
          subscriptionId: input.subscriptionId,
          operationId
        }).catch(() => ({ rolledBack: false }))
        if (rollback.rolledBack) {
          await notifyLocalUnsubscribe('unsubscribe')
        }
      } else {
        await probeAndReconcile()
      }
      throw error
    }

    return {
      id: activated.id,
      cursor: activated.cursor,
      truncated: activated.truncated,
      ...(activated.deliveryStatus !== undefined && { deliveryStatus: activated.deliveryStatus })
    }
  }

  async function unsubscribe(input: RuntimeUnsubscribeInput): Promise<RuntimeUnsubscribeResult> {
    const cfg = requireWebhooks(ensureResolved())
    const res = await callHub(getHubStub(cfg, input.event), '/unsubscribe', {
      ...input,
      currentMs: now()
    })

    await invokeUnsubscribeHooks(res.expired, 'expired')
    return { removed: res.removed }
  }

  async function revoke(input: RuntimeRevokeInput): Promise<RevokeResult> {
    const cfg = ensureResolved()
    const currentMs = now()
    if (input.event === undefined && knownEvents.size === 0) {
      throw new Error(
        'workersEventRuntime.revoke() without an event requires the runtime to be attached to a server or called with an explicit event'
      )
    }
    const targets: Array<{ readonly stub: WorkersDurableObjectStub; readonly event?: string }> =
      input.event !== undefined
        ? [{ stub: getHubStub(cfg, input.event), event: input.event }]
        : [...knownEvents].map((eventName) => ({ stub: getHubStubForKey(cfg, eventName) }))

    const results = await Promise.allSettled(
      targets.map((target) =>
        callHub(target.stub, '/revoke', {
          principal: input.principal,
          ...(target.event !== undefined && { event: target.event }),
          ...(input.reason !== undefined && { reason: input.reason }),
          currentMs
        })
      )
    )

    let revokedCount = 0
    const terminatedJobs: Array<WorkersTerminatedDeliveryMessage> = []
    const revokedRefs: Array<ExpiredSubscriptionRef> = []
    const expiredRefs: Array<ExpiredSubscriptionRef> = []

    for (const result of results) {
      if (result.status === 'rejected') {
        continue
      }
      const res = result.value
      revokedCount += res.revokedCount
      terminatedJobs.push(...res.terminatedJobs)
      revokedRefs.push(...res.unsubscribed)
      expiredRefs.push(...res.expired)
    }

    // Successful hubs have already deleted the subscriptions. A retry cannot
    // recover their teardown hooks, even when a sibling hub or the Queue failed.
    await Promise.all([
      invokeUnsubscribeHooks(revokedRefs, 'revoked'),
      invokeUnsubscribeHooks(expiredRefs, 'expired')
    ])
    await sendToQueue(cfg, terminatedJobs)
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) {
      throw failed.reason
    }
    return { revokedCount }
  }

  async function deliverWebhook(
    gaps: Map<string, HubGapJob>,
    cfg: WebhookEnabledConfig,
    body: QueuedDelivery,
    attempt: number,
    isLastAttempt: boolean,
    emit: (
      outcome: WebhookDeliveryInfo['outcome'],
      extra?: {
        readonly reason?: CallbackErrorReason | undefined
        readonly status?: number | undefined
      }
    ) => Promise<void>
  ): Promise<'ack' | { readonly retry: number }> {
    let stub: WorkersDurableObjectStub | undefined
    let url: string
    let sealedSecret: SealedSecret
    let payload: WebhookEventBody | WebhookGapEnvelope | WebhookTerminatedEnvelope

    if (body.kind === 'event') {
      stub = getHubStub(cfg, body.event)
      const prep = await callHub(stub, '/delivery-prepare', {
        subscriptionId: body.subscriptionId,
        event: body.event,
        eventSeq: body.eventSeq,
        webhookId: body.webhookId,
        currentMs: now()
      })
      await invokeUnsubscribeHooks(prep.expired, 'expired')
      if (!prep.deliver) {
        return 'ack'
      }
      url = prep.url
      sealedSecret = prep.sealedSecret
      payload = {
        eventId: prep.occurrence.eventId,
        name: prep.occurrence.name,
        timestamp: prep.occurrence.timestamp,
        data: prep.occurrence.data,
        cursor: prep.payloadCursor,
        ...(prep.occurrence._meta !== undefined && { _meta: prep.occurrence._meta })
      }
    } else if (body.kind === 'gap') {
      stub = getHubStub(cfg, body.event)
      const prep = await callHub(stub, '/control-prepare', {
        generation: body.generation,
        subscriptionId: body.subscriptionId,
        event: body.event,
        currentMs: now()
      })
      await invokeUnsubscribeHooks(prep.expired, 'expired')
      if (!prep.deliver) {
        return 'ack'
      }
      url = prep.url
      sealedSecret = prep.sealedSecret
      payload = { type: 'gap', cursor: prep.latestCursor }
    } else {
      url = body.url
      sealedSecret = body.sealedSecret
      payload = { type: 'terminated', error: body.error }
    }

    const reportOutcome = async (
      outcome: HubRpcMap['/delivery-outcome']['req']['outcome'],
      extra: {
        readonly reason?: CallbackErrorReason
        readonly exhausted?: boolean
        readonly atMs?: number
      } = {}
    ): Promise<void> => {
      if (body.kind === 'terminated') {
        return
      }
      if (body.kind === 'gap' && (outcome === 'ok' || (outcome === 'retry' && !extra.exhausted))) {
        return
      }
      if (!stub) {
        throw new Error('Missing event hub for delivery report')
      }
      const req = reportDeliveryOutcome(gaps, stub, body, outcome, extra)
      if (body.kind === 'gap') {
        await req.catch(() => {})
      } else {
        await req
      }
    }

    const secret = await decryptSecret(cfg, body.subscriptionId, sealedSecret)
    if (!secret) {
      await reportOutcome('decrypt_error')
      await emit('failed')
      return 'ack'
    }

    const result = await sendSignedDelivery(cfg, {
      url,
      eventName: body.event,
      subscriptionId: body.subscriptionId,
      webhookId: body.webhookId,
      secret,
      payload
    })

    const atMs = now()
    if (result.outcome === 'ok') {
      await reportOutcome('ok', { atMs })
      await emit('delivered', { status: result.status })
      return 'ack'
    }
    if (result.outcome === 'fail') {
      await reportOutcome('fail', { reason: result.reason, atMs })
      await emit('failed', { reason: result.reason, status: result.status })
      return 'ack'
    }
    await reportOutcome('retry', { reason: result.reason, exhausted: isLastAttempt, atMs })
    await emit(isLastAttempt ? 'failed' : 'retry', { reason: result.reason, status: result.status })
    return isLastAttempt ? 'ack' : { retry: computeQueueRetryDelaySeconds(attempt, result) }
  }

  async function handleQueueBatch(batch: WorkersMessageBatch<unknown>): Promise<void> {
    const cfg = requireWebhooks(ensureResolved(), false)

    if (
      cfg.configuredServerName === undefined &&
      boundServerName === undefined &&
      !hasBoundEvents &&
      batch.messages.some((msg) => isQueueMessage(msg.body))
    ) {
      throw new Error(
        'workersEventRuntime.queue() requires serverName to be set on workersEventRuntime({ serverName }) (or bound via createServer/createEventsExtension) so webhook secret AAD matches'
      )
    }

    // Coalesce drops within this batch. Control delivery reads the latest safe
    // watermark and a failed control envelope never produces another gap.
    const gaps = new Map<string, HubGapJob>()
    async function processMessage(msg: WorkersMessage<unknown>): Promise<void> {
      const attempt =
        typeof msg.attempts === 'number' && Number.isFinite(msg.attempts) && msg.attempts >= 1
          ? Math.floor(msg.attempts)
          : 1
      const isLastAttempt = attempt >= cfg.maxRetryAttempts

      if (!isQueueMessage(msg.body)) {
        msg.ack()
        return
      }

      const body = msg.body
      const emit = (
        outcome: WebhookDeliveryInfo['outcome'],
        extra?: {
          readonly reason?: CallbackErrorReason | undefined
          readonly status?: number | undefined
        }
      ): Promise<void> =>
        notifyDelivery(cfg.onDelivery, {
          kind: body.kind,
          event: body.event,
          subscriptionId: body.subscriptionId,
          webhookId: body.webhookId,
          attempt,
          outcome,
          ...(extra?.reason !== undefined && { reason: extra.reason }),
          ...(extra?.status !== undefined && { status: extra.status })
        })

      try {
        const decision = await deliverWebhook(gaps, cfg, body, attempt, isLastAttempt, emit)
        if (decision === 'ack') {
          msg.ack()
        } else {
          msg.retry({ delaySeconds: decision.retry })
        }
      } catch {
        if (isLastAttempt && body.kind !== 'terminated') {
          await reportDeliveryOutcome(gaps, getHubStub(cfg, body.event), body, 'retry', {
            exhausted: true
          }).catch(() => {})
        }
        await emit(isLastAttempt ? 'failed' : 'retry')
        if (isLastAttempt) {
          msg.ack()
        } else {
          msg.retry({ delaySeconds: computeQueueRetryDelaySeconds(attempt) })
        }
      }
    }

    let nextIndex = 0
    const workerCount = Math.min(QUEUE_DELIVERY_CONCURRENCY, batch.messages.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < batch.messages.length) {
          const message = batch.messages[nextIndex++]
          if (message) {
            await processMessage(message)
          }
        }
      })
    )
    try {
      await sendToQueue(cfg, [...gaps.values()])
    } catch (error) {
      // The event is settled, so a redelivery cannot regenerate this gap.
      // Retry the same IDs once; a partial batch must remain deduplicable.
      const queue = cfg.queue
      if (!queue) {
        throw error
      }
      await Promise.all([...gaps.values()].map((gap) => queue.send(gap)))
    }
  }

  const baseMethods = {
    now,
    bindEvents,
    publish,
    poll,
    openStream,
    revoke,
    queue: handleQueueBatch
  }
  const webhookMethods = { subscribe, unsubscribe, hasActiveSubscription }

  if (staticResolved) {
    const staticCfg = staticResolved
    return {
      ...(staticCfg.configuredServerName !== undefined && {
        serverName: staticCfg.configuredServerName
      }),
      ...baseMethods,
      ...(staticCfg.webhooksEnabled && webhookMethods)
    }
  }

  function supportsWebhook(): boolean {
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The adapter recovers the type erased at the runtime boundary.
      const opts = (optionsOrFactory as () => WorkersEventRuntimeOptions)()
      if (
        !opts ||
        opts.queue === undefined ||
        opts.strictlyPublicFetch !== true ||
        opts.secretKey === undefined
      ) {
        return false
      }
      if (typeof opts.secretKey === 'string') {
        return opts.secretKey.trim().length > 0
      }
      // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
      return opts.secretKey instanceof Uint8Array && opts.secretKey.byteLength > 0
    } catch {
      return false
    }
  }

  const lazyRuntime: WorkersEventRuntime = { ...baseMethods, ...webhookMethods, supportsWebhook }
  Object.defineProperty(lazyRuntime, 'serverName', {
    enumerable: true,
    get: () => lastConfiguredServerName
  })
  return lazyRuntime
}

const now = (): number => Date.now()

function assertServerNameConsistent(
  configured: string | undefined,
  bound: string | undefined
): void {
  if (configured !== undefined && bound !== undefined && configured !== bound) {
    throw new Error(
      `workersEventRuntime serverName mismatch: runtime configured with ${JSON.stringify(configured)}, ` +
        `but bound to server ${JSON.stringify(bound)}. ` +
        `Set serverName consistently (or omit it on createEventsExtension to inherit runtime.serverName).`
    )
  }
}
