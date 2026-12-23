import type { EventFields } from './event.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { Icon, ServerContext } from '@modelcontextprotocol/server'
import type { HandleContext } from '../../context.js'
import { lazyValidator, toJsonSchema } from '../../schema.js'
import type { JsonSchema, Schema, Validation } from '../../schema.js'
import { isDirectPullEvent } from './event.js'
import type {
  DirectPollHandler,
  DirectPushHandler,
  EventDeliveryMode,
  EventMatcher,
  EventOccurrence,
  EventSpec,
  PollAuthorizer,
  PublishEventSpec,
  PublishOccurrence,
  PublishOptions,
  PublishResult,
  PushAuthorizer,
  WebhookAuthorizer,
  WebhookDeliveryOptions,
  WebhookUnsubscribeReason
} from './event.js'
import { assertEventParamHeaders, scanXMcpHeaders } from './headers.js'
import type { XMcpHeaderDeclaration } from './headers.js'
import { canonicalMatcher, isJsonFilter } from './matcher.js'
import { isObject, isSafeInt } from './params.js'
import type { EventTargetParams } from './params.js'
import { EventErrorCode } from './runtime.js'
import type {
  EventRuntime,
  RevokeOptions,
  RevokeResult,
  RuntimeBoundEvent,
  ServerEvents
} from './runtime.js'

const ANY_OBJECT: JsonSchema = { type: 'object' }
const DEFAULT_WEBHOOK_MAX_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_WEBHOOK_TTL_MS = 60 * 60 * 1000
const MAX_DATE_MS = 8_640_000_000_000_000
const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_.-]{0,99}$/

function objectSchema(kind: string, name: string, schema: JsonSchema): JsonSchema {
  if (schema.type === undefined) {
    return { type: 'object', ...schema }
  }
  if (schema.type !== 'object') {
    throw new Error(
      `The ${kind} schema of event ${name} must describe an object, not ${JSON.stringify(schema.type)}`
    )
  }
  return schema
}

/**
 * Wire descriptor returned in `events/list`.
 *
 * @internal
 */
export interface EventDescriptor {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly icons?: ReadonlyArray<Icon>
  readonly delivery: ReadonlyArray<EventDeliveryMode>
  readonly inputSchema: JsonSchema
  readonly payloadSchema: JsonSchema
  readonly _meta?: Readonly<EventFields>
}

export interface ResolvedWebhookConfig {
  readonly authorize?: WebhookAuthorizer<unknown>
  readonly maxTtlMs: number | null
  readonly defaultTtlMs: number
  readonly onSubscribe?: (
    input: { readonly subscriptionId: string; readonly args: unknown; readonly isRefresh: boolean },
    context: HandleContext
  ) => void | Promise<void>
  readonly onUnsubscribe?: (
    input: {
      readonly subscriptionId: string
      readonly event: string
      readonly args: unknown
      readonly reason: WebhookUnsubscribeReason
    },
    context?: HandleContext
  ) => void | Promise<void>
}

export interface EventEntry {
  readonly directPullOnly: boolean
  readonly definition: EventSpec
  readonly descriptor: EventDescriptor
  readonly pollHandler?: DirectPollHandler<unknown, unknown>
  readonly pollAuthorizer?: PollAuthorizer<unknown>
  readonly pushHandler?: DirectPushHandler<unknown, unknown>
  readonly pushAuthorizer?: PushAuthorizer<unknown>
  readonly validateInput: (value: unknown) => Promise<Validation>
  readonly validatePayload: (value: unknown) => Promise<Validation>
  readonly xMcpHeaders: ReadonlyArray<XMcpHeaderDeclaration>
  readonly webhookConfig?: ResolvedWebhookConfig
}

/** @internal */
export interface EventRegistry {
  readonly entries: ReadonlyMap<string, EventEntry>
  readonly descriptors: ReadonlyArray<EventDescriptor>
}

export function nowMs(runtime: EventRuntime): number {
  return runtime.now ? runtime.now() : Date.now()
}

export function isoNow(runtime: EventRuntime): string {
  return new Date(nowMs(runtime)).toISOString()
}

function resolvePollConfig(name: string, rawPoll: unknown) {
  if (rawPoll === undefined || rawPoll === false || rawPoll === true) {
    return { enabled: rawPoll === true, handler: undefined, authorize: undefined }
  }
  if (!isObject(rawPoll)) {
    throw new Error(`Invalid delivery.poll configuration for event ${name}`)
  }
  if (rawPoll.handler !== undefined) {
    throw new Error(`Event ${name} uses delivery.poll.handler; use delivery.poll.handle instead`)
  }
  if (rawPoll.handle !== undefined && typeof rawPoll.handle !== 'function') {
    throw new Error(`Invalid delivery.poll.handle for event ${name}: expected a function`)
  }
  if (rawPoll.handle !== undefined && rawPoll.authorize !== undefined) {
    throw new Error(
      `Event ${name} cannot specify delivery.poll.authorize alongside delivery.poll.handle`
    )
  }
  if (rawPoll.authorize !== undefined && typeof rawPoll.authorize !== 'function') {
    throw new Error(`Invalid delivery.poll.authorize for event ${name}: expected a function`)
  }
  return {
    enabled: true,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases each event’s schema-specific arguments after registration.
    handler: rawPoll.handle as DirectPollHandler<unknown, unknown> | undefined,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases each event’s schema-specific arguments after registration.
    authorize: rawPoll.authorize as PollAuthorizer<unknown> | undefined
  }
}

function resolvePushConfig(name: string, rawPush: unknown) {
  if (rawPush === undefined || rawPush === false || rawPush === true) {
    return { enabled: rawPush === true, handler: undefined, authorize: undefined }
  }
  if (!isObject(rawPush)) {
    throw new Error(`Invalid delivery.push configuration for event ${name}`)
  }
  if (rawPush.handler !== undefined) {
    throw new Error(`Event ${name} uses delivery.push.handler; use delivery.push.handle instead`)
  }
  if (rawPush.handle !== undefined && typeof rawPush.handle !== 'function') {
    throw new Error(`Invalid delivery.push.handle for event ${name}: expected a function`)
  }
  if (rawPush.handle !== undefined && rawPush.authorize !== undefined) {
    throw new Error(
      `Event ${name} cannot specify delivery.push.authorize alongside delivery.push.handle`
    )
  }
  if (rawPush.authorize !== undefined && typeof rawPush.authorize !== 'function') {
    throw new Error(`Invalid delivery.push.authorize for event ${name}: expected a function`)
  }
  return {
    enabled: true,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases each event’s schema-specific arguments after registration.
    handler: rawPush.handle as DirectPushHandler<unknown, unknown> | undefined,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases each event’s schema-specific arguments after registration.
    authorize: rawPush.authorize as PushAuthorizer<unknown> | undefined
  }
}

function resolveWebhookConfig(name: string, raw: unknown): ResolvedWebhookConfig | undefined {
  if (raw === undefined || raw === false) {
    return undefined
  }
  if (raw === true) {
    return {
      maxTtlMs: DEFAULT_WEBHOOK_MAX_TTL_MS,
      defaultTtlMs: DEFAULT_WEBHOOK_TTL_MS
    }
  }
  if (!isObject(raw)) {
    throw new Error(`Event ${name} has invalid delivery.webhook configuration`)
  }
  const opts = raw as WebhookDeliveryOptions<unknown>
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new Error(`Event ${name} delivery.webhook.authorize must be a function`)
  }
  if (opts.maxTtlMs !== undefined && opts.maxTtlMs !== null && !isSafeInt(opts.maxTtlMs, 1)) {
    throw new Error(`Event ${name} delivery.webhook.maxTtlMs must be a positive integer or null`)
  }
  if (opts.defaultTtlMs !== undefined && !isSafeInt(opts.defaultTtlMs, 1)) {
    throw new Error(`Event ${name} delivery.webhook.defaultTtlMs must be a positive integer`)
  }
  if (opts.onSubscribe !== undefined && typeof opts.onSubscribe !== 'function') {
    throw new Error(`Event ${name} delivery.webhook.onSubscribe must be a function`)
  }
  if (opts.onUnsubscribe !== undefined && typeof opts.onUnsubscribe !== 'function') {
    throw new Error(`Event ${name} delivery.webhook.onUnsubscribe must be a function`)
  }

  const maxTtlMs = opts.maxTtlMs !== undefined ? opts.maxTtlMs : DEFAULT_WEBHOOK_MAX_TTL_MS
  const rawDefaultTtlMs = opts.defaultTtlMs ?? DEFAULT_WEBHOOK_TTL_MS
  const defaultTtlMs = maxTtlMs !== null ? Math.min(rawDefaultTtlMs, maxTtlMs) : rawDefaultTtlMs

  return {
    ...(opts.authorize !== undefined && { authorize: opts.authorize }),
    maxTtlMs,
    defaultTtlMs,
    ...(opts.onSubscribe !== undefined && { onSubscribe: opts.onSubscribe }),
    ...(opts.onUnsubscribe !== undefined && { onUnsubscribe: opts.onUnsubscribe })
  }
}

export function reconcileWebhookTtlMs(
  config: ResolvedWebhookConfig,
  requestedTtlMs: number | null | undefined,
  authMaxTtlMs: number | undefined,
  currentMs: number
): number | null {
  if (requestedTtlMs === null && config.maxTtlMs === null && authMaxTtlMs === undefined) {
    return null
  }
  const requested = requestedTtlMs === null ? Infinity : (requestedTtlMs ?? config.defaultTtlMs)
  return Math.min(
    requested,
    config.maxTtlMs ?? Infinity,
    authMaxTtlMs ?? Infinity,
    Math.max(0, MAX_DATE_MS - currentMs)
  )
}

/**
 * Compiles and validates event definitions once at `createServer` time.
 *
 * @internal
 */
export function buildEventRegistry(
  events: ReadonlyArray<EventSpec>,
  capabilities: {
    readonly supportsPoll?: boolean
    readonly supportsPush: boolean
    readonly supportsWebhook?: boolean
  } = {
    supportsPoll: true,
    supportsPush: true,
    supportsWebhook: true
  }
): EventRegistry {
  const supportsPoll = capabilities.supportsPoll ?? true
  const supportsPush = capabilities.supportsPush
  const supportsWebhook = capabilities.supportsWebhook ?? true
  const entries = new Map<string, EventEntry>()
  const descriptors: Array<EventDescriptor> = []

  for (const definition of events) {
    const { name } = definition
    if (!EVENT_NAME_PATTERN.test(name)) {
      throw new Error(
        `Invalid event name ${JSON.stringify(name)}: must match ${EVENT_NAME_PATTERN.source} (1-100 chars starting with a-z, using a-z, 0-9, _, ., -)`
      )
    }
    if (entries.has(name)) {
      throw new Error(`Duplicate event name: ${name}`)
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases each event’s schema-specific arguments after registration.
    if ((definition as { readonly authorize?: unknown }).authorize !== undefined) {
      throw new Error(
        `Event ${name} cannot define top-level authorize; configure authorize on delivery.poll, delivery.push, or delivery.webhook instead`
      )
    }

    const rawDelivery: unknown = definition.delivery
    if (!isObject(rawDelivery)) {
      throw new Error(`Invalid delivery configuration for event ${name}: expected an object`)
    }
    const poll = resolvePollConfig(name, rawDelivery.poll)
    const push = resolvePushConfig(name, rawDelivery.push)
    const webhookConfig = resolveWebhookConfig(name, rawDelivery.webhook)
    const declaredWebhook = webhookConfig !== undefined
    if (!poll.enabled && !push.enabled && !declaredWebhook) {
      throw new Error(`Event ${name} must enable at least one supported delivery mode`)
    }

    const hasPublishPoll = poll.enabled && poll.handler === undefined
    const hasPublishPush = push.enabled && push.handler === undefined
    const hasPublishModes = hasPublishPush || declaredWebhook || hasPublishPoll
    const directPullOnly = !hasPublishModes

    if (directPullOnly) {
      if ((definition as { readonly matches?: unknown }).matches !== undefined) {
        throw new Error(`Direct-pull event ${name} cannot define matches`)
      }
    } else if (
      hasPublishModes &&
      definition.inputSchema !== undefined &&
      typeof definition.matches !== 'function'
    ) {
      throw new Error(`Event ${name} defines inputSchema and must provide a matches predicate`)
    }

    // Only advertise delivery modes enabled on the event AND supported by the runtime.
    // Direct poll/push handlers run in-process without EventRuntime journal/openStream.
    const delivery: Array<EventDeliveryMode> = []
    if (poll.enabled && (poll.handler !== undefined || supportsPoll)) {
      delivery.push('poll')
    }
    if (push.enabled && (push.handler !== undefined || supportsPush)) {
      delivery.push('push')
    }
    if (declaredWebhook && supportsWebhook) {
      delivery.push('webhook')
    }
    if (delivery.length === 0) {
      throw new Error(
        `Event ${name} has no delivery modes supported by the configured eventRuntime`
      )
    }

    const inputSource = definition.inputSchema ?? ANY_OBJECT
    const inputSchema = objectSchema('input', name, toJsonSchema(inputSource, 'input'))
    const payloadSchema = objectSchema(
      'payload',
      name,
      toJsonSchema(definition.payloadSchema, 'output')
    )

    const descriptor: EventDescriptor = {
      name,
      ...(definition.title !== undefined && { title: definition.title }),
      ...(definition.description !== undefined && { description: definition.description }),
      ...(definition.icons !== undefined && { icons: [...definition.icons] }),
      delivery,
      inputSchema,
      payloadSchema,
      ...(definition._meta !== undefined && { _meta: definition._meta })
    }

    entries.set(name, {
      directPullOnly,
      definition,
      descriptor,
      ...(poll.handler !== undefined && { pollHandler: poll.handler }),
      ...(poll.authorize !== undefined && { pollAuthorizer: poll.authorize }),
      ...(push.handler !== undefined && { pushHandler: push.handler }),
      ...(push.authorize !== undefined && { pushAuthorizer: push.authorize }),
      validateInput: lazyValidator(inputSource),
      validatePayload: lazyValidator(definition.payloadSchema),
      xMcpHeaders: scanXMcpHeaders(inputSchema),
      ...(webhookConfig !== undefined && { webhookConfig })
    })
    descriptors.push(descriptor)
  }

  return { entries, descriptors }
}

export async function buildValidatedOccurrence(
  entry: EventEntry,
  rawOccurrence: PublishOccurrence<unknown>,
  fallbackTimestamp: () => string,
  asProtocolError = false
): Promise<EventOccurrence> {
  const validation = await entry.validatePayload(rawOccurrence.data)
  if ('issues' in validation || !isObject(validation.value)) {
    const detail =
      'issues' in validation ? validation.issues.join(', ') : 'payload must be an object'
    const { name } = entry.descriptor
    throw asProtocolError
      ? new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Invalid payload produced by event ${name}: ${detail}`
        )
      : new Error(`Invalid payload for event ${name}: ${detail}`)
  }
  return {
    eventId: rawOccurrence.eventId ?? crypto.randomUUID(),
    name: entry.descriptor.name,
    timestamp: rawOccurrence.timestamp ?? fallbackTimestamp(),
    data: validation.value,
    ...(rawOccurrence._meta !== undefined && { _meta: rawOccurrence._meta })
  }
}

/**
 * Binds registered publish-fed event hooks (`matches`, `onUnsubscribe`) and
 * event names into the configured `EventRuntime` when it implements `bindEvents`.
 */
export function bindRuntimeEvents(
  runtime: EventRuntime,
  registry: EventRegistry,
  serverName?: string
): void {
  if (typeof runtime.bindEvents !== 'function') {
    return
  }
  const bound: Array<RuntimeBoundEvent> = []
  for (const entry of registry.entries.values()) {
    if (entry.directPullOnly) {
      continue
    }
    const matchCanonicalArgs = canonicalMatcher(entry.definition)
    const onUnsubscribe = entry.webhookConfig?.onUnsubscribe
    bound.push({
      name: entry.definition.name,
      ...(matchCanonicalArgs !== undefined && { matchCanonicalArgs }),
      ...(onUnsubscribe !== undefined && { onUnsubscribe })
    })
  }
  runtime.bindEvents(bound, serverName !== undefined ? { serverName } : undefined)
}

/**
 * Creates the `server.events` facade exposed on `WorkersMcpServer`.
 *
 * @internal
 */
export function createServerEvents(registry: EventRegistry, runtime: EventRuntime): ServerEvents {
  return {
    async publish<Payload extends Schema>(
      event: PublishEventSpec<Payload>,
      occurrence: PublishOccurrence<unknown>,
      options?: PublishOptions
    ): Promise<PublishResult> {
      const entry = registry.entries.get(event.name)
      if (!entry) {
        throw new Error(`Unknown event: ${event.name}`)
      }
      if (entry.directPullOnly || isDirectPullEvent(event)) {
        throw new Error(`Cannot publish to direct-pull event: ${event.name}`)
      }
      const canonical = await buildValidatedOccurrence(entry, occurrence, () => isoNow(runtime))
      return runtime.publish({
        occurrence: canonical,
        ...(options?.subscriptionId !== undefined && { subscriptionId: options.subscriptionId })
      })
    },

    async revoke(options: RevokeOptions): Promise<RevokeResult> {
      const eventName = typeof options.event === 'string' ? options.event : options.event?.name
      return runtime.revoke({
        principal: options.principal,
        ...(eventName !== undefined && { event: eventName }),
        ...(options.reason !== undefined && { reason: options.reason })
      })
    }
  }
}

export async function resolveEventCall(
  registry: EventRegistry,
  ctx: ServerContext,
  params: EventTargetParams,
  mode: EventDeliveryMode,
  runtimeSupported = true
): Promise<{ readonly entry: EventEntry; readonly args: unknown }> {
  const entry = registry.entries.get(params.name)
  if (!entry) {
    throw new ProtocolError(EventErrorCode.NotFound, `Unknown event: ${params.name}`, {
      kind: 'event'
    })
  }
  if (!runtimeSupported || !entry.descriptor.delivery.includes(mode)) {
    throw new ProtocolError(
      EventErrorCode.Unsupported,
      `Event ${params.name} does not support ${mode} delivery`,
      {
        feature: 'deliveryMode',
        value: mode
      }
    )
  }
  assertEventParamHeaders(ctx, entry.xMcpHeaders, params.arguments)
  const validation = await entry.validateInput(params.arguments ?? {})
  if ('issues' in validation) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Invalid arguments for event ${params.name}: ${validation.issues.join(', ')}`
    )
  }
  // Direct-pull handlers consume their own arguments in-process, even on
  // hybrid events whose push or webhook delivery requires a portable filter.
  if (
    (entry.definition.matches || mode === 'webhook') &&
    !(mode === 'poll' && entry.pollHandler) &&
    !(mode === 'push' && entry.pushHandler) &&
    !isJsonFilter(validation.value)
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Event filter transforms must return JSON-compatible values. Use strings or timestamps instead of Date objects.'
    )
  }
  return { entry, args: validation.value }
}

export function bindMatcher(
  entry: EventEntry,
  args: unknown
): ((occurrence: EventOccurrence) => boolean) | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry erases each event’s schema-specific arguments after registration.
  const matcher = entry.definition.matches as EventMatcher<unknown, unknown> | undefined
  return matcher ? (occurrence) => matcher({ args, occurrence }) : undefined
}
