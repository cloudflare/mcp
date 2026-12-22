import type { RefreshGuard } from './shared.js'
import { refreshGuard } from './shared.js'
import type { EventFields } from './event.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { ServerContext, ServerExtension } from '@modelcontextprotocol/server'
import { handleContext, createContext } from '../../context.js'
import type { HandleContext, ContextKey, Context } from '../../context.js'
import { kAuth } from '../../oauth/auth.js'
import type { AuthContext } from '../../oauth/auth.js'
import { toolChallengeResponse } from '../../oauth/challenge.js'
import { principalOf } from '../../principal.js'
import { ToolError } from '../../tool.js'
import { authorizeDeliveryRequest, authorizeWebhookRequest } from './authorize.js'
import { kServerEvents } from './context.js'
import type { EventOccurrence, EventSpec, WebhookUnsubscribeReason } from './event.js'
import { assertEventRoutingHeaders, assertEventsProtocolVersion } from './headers.js'
import { memoryEventRuntime } from './memory/index.js'
import {
  isObject,
  listEventsParamsSchema,
  nonEmptyString,
  pollEventsParamsSchema,
  streamEventsParamsSchema,
  subscribeEventsParamsSchema,
  unsubscribeEventsParamsSchema
} from './params.js'
import type { PollEventsParams, SubscribeEventsParams, UnsubscribeEventsParams } from './params.js'
import {
  bindMatcher,
  bindRuntimeEvents,
  buildEventRegistry,
  buildValidatedOccurrence,
  createServerEvents,
  isoNow,
  nowMs,
  reconcileWebhookTtlMs,
  resolveEventCall
} from './registry.js'
import type { EventRegistry } from './registry.js'
import { EVENTS_EXTENSION_ID, EventError, EventErrorCode } from './runtime.js'
import type { CallbackErrorReason, EventRuntime, ServerEvents } from './runtime.js'
import { DEFAULT_MAX_EVENTS, DEFAULT_NEXT_POLL_MS } from './shared.js'
import { ensureSseFlushHeader, handleStream } from './stream.js'
import {
  canonicalJson,
  deriveSubscriptionId,
  validateAndCanonicalizeWebhookUrl,
  validateWebhookSecret
} from './webhook/index.js'

/** @internal */
export async function safeCancel(response: Response): Promise<void> {
  if (response.body && !response.body.locked) {
    await response.body.cancel().catch(() => {})
  }
}

/** @internal */
export type RunWithContext = <T>(
  signal: AbortSignal,
  call: (context: HandleContext) => Promise<T>,
  serverCtx?: ServerContext
) => Promise<T>

/**
 * Safe telemetry metadata passed to `onCall` / `onEventCall` observers for
 * every `events/*` RPC call. Never includes request `arguments`, callback
 * `url`, or signing `secret`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventCallInfo {
  readonly method:
    | 'events/list'
    | 'events/poll'
    | 'events/stream'
    | 'events/subscribe'
    | 'events/unsubscribe'
  readonly eventName?: string
  readonly outcome: 'ok' | 'error'
  readonly errorCode?: number
  readonly callbackErrorReason?: CallbackErrorReason
  readonly durationMs: number
}

/**
 * Observer callback invoked after each `events/*` RPC completes or fails.
 * Thrown errors and rejected promises are isolated so observer failures never
 * fail or delay RPC responses.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
/**
 * Server-level callback URL policy evaluated on `events/subscribe` after built-in
 * HTTPS/SSRF validation (never blocks `events/unsubscribe`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookUrlPolicy = (url: URL, context: HandleContext) => boolean | Promise<boolean>

export type EventCallObserver = (
  info: EventCallInfo,
  context: HandleContext
) => void | Promise<void>

function emitEventCall(
  onCall: EventCallObserver | undefined,
  info: EventCallInfo,
  callCtx: HandleContext
): void {
  if (!onCall) {
    return
  }
  try {
    void Promise.resolve(onCall(info, callCtx)).catch(() => {})
  } catch {
    // Observer failures must never fail or delay RPC responses.
  }
}

// Events are HTTP requests, not tool calls. Map EventError, preserve stepUp() challenges, and never mask other ToolErrors as Forbidden.
async function runEventHandler<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof EventError) {
      throw new ProtocolError(error.code, error.message, error.data)
    }
    if (!(error instanceof ToolError)) {
      throw error
    }
    const challenge = toolChallengeResponse(error)
    if (challenge) {
      // oxlint-disable-next-line typescript/only-throw-error -- The HTTP adapter captures thrown Responses.
      throw challenge
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error')
  }
}

async function observeEventCall<T>(
  onCall: EventCallObserver | undefined,
  runtime: EventRuntime,
  method: EventCallInfo['method'],
  eventName: string | undefined,
  callCtx: HandleContext,
  fn: () => Promise<T>
): Promise<T> {
  if (!onCall) {
    return runEventHandler(fn)
  }
  const startMs = nowMs(runtime)
  try {
    const result = await runEventHandler(fn)
    emitEventCall(
      onCall,
      {
        method,
        ...(eventName !== undefined && { eventName }),
        outcome: 'ok',
        durationMs: Math.max(0, nowMs(runtime) - startMs)
      },
      callCtx
    )
    return result
  } catch (error) {
    const errorCode = ProtocolError.isInstance(error) ? error.code : undefined
    const callbackErrorReason =
      ProtocolError.isInstance(error) &&
      error.code === EventErrorCode.CallbackEndpointError &&
      isObject(error.data) &&
      typeof error.data.reason === 'string'
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The adapter recovers the type erased at the runtime boundary.
          (error.data.reason as CallbackErrorReason)
        : undefined
    emitEventCall(
      onCall,
      {
        method,
        ...(eventName !== undefined && { eventName }),
        outcome: 'error',
        ...(errorCode !== undefined && { errorCode }),
        ...(callbackErrorReason !== undefined && { callbackErrorReason }),
        durationMs: Math.max(0, nowMs(runtime) - startMs)
      },
      callCtx
    )
    throw error
  }
}

function registerEventRoutingMiddleware(
  extCtx: Parameters<ServerExtension['setup']>[0],
  run: RunWithContext,
  routes: ReadonlyArray<{ readonly method: string; readonly nameMode: 'forbid' | 'nonEmpty' }>
): void {
  for (const { method, nameMode } of routes) {
    extCtx.use(method, async (request, ctx, next) => {
      await run(
        ctx.mcpReq.signal,
        async () => {
          assertEventsProtocolVersion(ctx)
          if (nameMode === 'forbid') {
            assertEventRoutingHeaders(ctx, method, { mode: 'forbid' })
            return
          }
          const rawName = isObject(request.params) ? request.params.name : undefined
          assertEventRoutingHeaders(ctx, method, {
            mode: 'match',
            expected: nonEmptyString(rawName)
          })
        },
        ctx
      )
      return next(request, ctx)
    })
  }
}

async function handlePoll(
  registry: EventRegistry,
  runtime: EventRuntime,
  params: PollEventsParams,
  ctx: ServerContext,
  callCtx: HandleContext
) {
  const { entry, args } = await resolveEventCall(registry, ctx, params, 'poll')
  await authorizeDeliveryRequest(entry.pollAuthorizer, args, callCtx)

  const cursor = params.cursor ?? null
  const paging = {
    ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
    ...(params.maxEvents !== undefined && { maxEvents: params.maxEvents })
  }

  if (entry.pollHandler) {
    const maxEvents = params.maxEvents ?? DEFAULT_MAX_EVENTS
    const result = await entry.pollHandler({ args, cursor, ...paging, maxEvents }, callCtx)
    const rawResult: unknown = result
    if (!isObject(rawResult) || !Array.isArray(rawResult.events)) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Invalid poll handler result')
    }
    if (result.events.length > maxEvents) {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        `Poll handler returned ${result.events.length} events, exceeding maxEvents (${maxEvents})`
      )
    }
    if (
      result.cursor !== undefined &&
      result.cursor !== null &&
      (typeof result.cursor !== 'string' || result.cursor.length === 0)
    ) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Invalid poll handler cursor')
    }
    const nextPollMs = result.nextPollMs ?? DEFAULT_NEXT_POLL_MS
    if (!Number.isSafeInteger(nextPollMs) || nextPollMs < 1) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Invalid poll handler nextPollMs')
    }
    const events: Array<EventOccurrence> = []
    for (const item of result.events) {
      events.push(await buildValidatedOccurrence(entry, item, () => isoNow(runtime), true))
    }
    return {
      resultType: 'complete' as const,
      events,
      cursor: result.cursor ?? null,
      truncated: result.truncated ?? false,
      hasMore: result.hasMore ?? false,
      nextPollMs
    }
  }

  const principal = principalOf(callCtx)
  const matches = bindMatcher(entry, args)
  const result = await runtime.poll({
    event: params.name,
    cursor,
    ...paging,
    ...(matches !== undefined && { canonicalArgs: canonicalJson(args), matches }),
    ...(principal !== undefined && { principal })
  })
  return {
    resultType: 'complete' as const,
    events: result.events,
    cursor: result.cursor,
    truncated: result.truncated,
    hasMore: result.hasMore,
    nextPollMs: result.nextPollMs ?? DEFAULT_NEXT_POLL_MS
  }
}

async function resolveWebhookTarget(
  params: {
    readonly name: string
    readonly arguments?: EventFields
    readonly delivery: EventFields
  },
  args: unknown,
  callCtx: HandleContext,
  options: { readonly requireMode: boolean; readonly validateSecret?: boolean }
): Promise<{
  readonly principal: string
  readonly url: string
  readonly secret?: Uint8Array<ArrayBuffer>
  readonly canonicalArgs: string
  readonly subscriptionId: string
}> {
  if (
    options.requireMode
      ? params.delivery.mode !== 'webhook'
      : params.delivery.mode !== undefined && params.delivery.mode !== 'webhook'
  ) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'delivery.mode must be "webhook"')
  }
  const urlValidation = validateAndCanonicalizeWebhookUrl(params.delivery.url)
  if (!urlValidation.ok) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, urlValidation.message)
  }
  let secret: Uint8Array<ArrayBuffer> | undefined
  if (options.validateSecret) {
    const secretValidation = validateWebhookSecret(params.delivery.secret)
    if (!secretValidation.ok) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, secretValidation.message)
    }
    secret = secretValidation.bytes
  }
  const principal = principalOf(callCtx)
  if (principal === undefined) {
    throw new ProtocolError(
      EventErrorCode.Forbidden,
      'Webhook subscriptions require an authenticated principal'
    )
  }
  // Subscription ID identity uses raw wire arguments per the Events spec;
  // persisted canonicalArgs stores validated JSON args for matches and onUnsubscribe.
  const rawCanonicalArgs = canonicalJson(params.arguments ?? {})
  const subscriptionId = await deriveSubscriptionId({
    principal,
    url: urlValidation.url,
    event: params.name,
    canonicalArgs: rawCanonicalArgs
  })
  return {
    principal,
    url: urlValidation.url,
    ...(secret !== undefined && { secret }),
    canonicalArgs: canonicalJson(args),
    subscriptionId
  }
}

async function handleSubscribe(
  registry: EventRegistry,
  runtime: EventRuntime,
  serverName: string | undefined,
  params: SubscribeEventsParams,
  ctx: ServerContext,
  callCtx: HandleContext,
  webhookUrlPolicy?: WebhookUrlPolicy
) {
  const webhookSupported =
    typeof runtime.subscribe === 'function' && (runtime.supportsWebhook?.() ?? true)
  const { entry, args } = await resolveEventCall(registry, ctx, params, 'webhook', webhookSupported)
  if (!entry.webhookConfig || !runtime.subscribe) {
    throw new ProtocolError(
      EventErrorCode.Unsupported,
      `Event ${params.name} does not support webhook delivery`,
      {
        feature: 'deliveryMode',
        value: 'webhook'
      }
    )
  }
  const { principal, url, secret, canonicalArgs, subscriptionId } = await resolveWebhookTarget(
    params,
    args,
    callCtx,
    { requireMode: true, validateSecret: true }
  )
  if (webhookUrlPolicy) {
    const allowed = await webhookUrlPolicy(new URL(url), callCtx)
    if (!allowed) {
      throw new ProtocolError(
        EventErrorCode.CallbackEndpointError,
        'Callback URL rejected by server policy',
        { reason: 'invalid_url' }
      )
    }
  }

  const guard: RefreshGuard = { [refreshGuard]: {} }
  try {
    const isRefresh = runtime.hasActiveSubscription
      ? await runtime.hasActiveSubscription({
          ...guard,
          subscriptionId,
          principal,
          event: params.name
        })
      : false

    // Step 1: authorize (runs with 'refresh' on existing active subscription, 'subscribe' otherwise).
    const authGrant = await authorizeWebhookRequest(
      entry.webhookConfig.authorize,
      { args, action: isRefresh ? 'refresh' : 'subscribe', subscriptionId, url },
      runtime,
      callCtx
    )

    // Step 2: reconcile TTL against event maxTtlMs/defaultTtlMs, authorize/token maxTtlMs, and JS Date bounds.
    const currentMs = authGrant.nowMs
    const grantedTtlMs = reconcileWebhookTtlMs(
      entry.webhookConfig,
      params.ttlMs,
      authGrant.maxTtlMs,
      currentMs
    )
    const expiresAtMs = grantedTtlMs === null ? null : currentMs + grantedTtlMs
    const refreshBefore = expiresAtMs === null ? null : new Date(expiresAtMs).toISOString()

    const matches = bindMatcher(entry, args)
    const { onSubscribe, onUnsubscribe } = entry.webhookConfig
    const backgroundUnsubscribe =
      onUnsubscribe !== undefined
        ? ({
            subscriptionId: id,
            reason
          }: {
            readonly subscriptionId: string
            readonly reason: WebhookUnsubscribeReason
          }) => onUnsubscribe({ subscriptionId: id, event: params.name, args, reason })
        : undefined

    // Steps 3–5 inside runtime.subscribe:
    //   3. Verification handshake (cached per (principal, canonicalUrl), throttled)
    //   4. beforeActivate -> delivery.webhook.onSubscribe (throws abort cleanly)
    //   5. Encrypt secret, persist & activate (rolls back via onUnsubscribe on failure)
    if (!secret) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing webhook secret')
    }
    const result = await runtime.subscribe({
      ...guard,
      subscriptionId,
      principal,
      event: params.name,
      canonicalArgs,
      url,
      secret,
      cursor: params.cursor ?? null,
      ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
      expiresAtMs,
      ...(serverName !== undefined && { serverName }),
      ...(matches !== undefined && { matches }),
      ...(onSubscribe !== undefined && {
        beforeActivate: () => onSubscribe({ subscriptionId, args, isRefresh }, callCtx)
      }),
      ...(backgroundUnsubscribe !== undefined && { onUnsubscribe: backgroundUnsubscribe })
    })

    return {
      resultType: 'complete' as const,
      id: result.id,
      refreshBefore,
      cursor: result.cursor,
      truncated: result.truncated,
      ...(result.deliveryStatus !== undefined && { deliveryStatus: result.deliveryStatus })
    }
  } finally {
    guard[refreshGuard]?.release?.()
  }
}

async function handleUnsubscribe(
  registry: EventRegistry,
  runtime: EventRuntime,
  params: UnsubscribeEventsParams,
  ctx: ServerContext,
  callCtx: HandleContext
) {
  const webhookSupported =
    typeof runtime.unsubscribe === 'function' && (runtime.supportsWebhook?.() ?? true)
  const { entry, args } = await resolveEventCall(registry, ctx, params, 'webhook', webhookSupported)
  const { principal, url, canonicalArgs, subscriptionId } = await resolveWebhookTarget(
    params,
    args,
    callCtx,
    { requireMode: false }
  )

  await authorizeWebhookRequest(
    entry.webhookConfig?.authorize,
    { args, action: 'unsubscribe', subscriptionId, url },
    runtime,
    callCtx
  )

  if (!runtime.unsubscribe) {
    throw new ProtocolError(EventErrorCode.Unsupported, 'Webhook delivery unavailable')
  }
  const result = await runtime.unsubscribe({
    subscriptionId,
    principal,
    event: params.name,
    canonicalArgs,
    url
  })
  if (!result.removed) {
    throw new ProtocolError(EventErrorCode.NotFound, 'Subscription not found', {
      kind: 'subscription'
    })
  }

  if (entry.webhookConfig?.onUnsubscribe) {
    try {
      await entry.webhookConfig.onUnsubscribe(
        { subscriptionId, event: params.name, args, reason: 'unsubscribe' },
        callCtx
      )
    } catch {
      // Cleanup cannot undo a successful unsubscribe.
    }
  }

  return { resultType: 'complete' as const }
}

/**
 * Internal builder creating the SDK v2.5 `ServerExtension` for
 * `io.modelcontextprotocol/events` for one modern-era (`>= 2026-07-28`)
 * `McpServer` instance.
 *
 * @internal
 */
export function buildEventsExtension(
  registry: EventRegistry,
  runtime: EventRuntime,
  run: RunWithContext,
  serverName?: string,
  onCall?: EventCallObserver,
  webhookUrlPolicy?: WebhookUrlPolicy
): ServerExtension {
  return {
    id: EVENTS_EXTENSION_ID,
    setup(extCtx) {
      extCtx.capability({ listChanged: false })
      registerEventRoutingMiddleware(extCtx, run, [
        { method: 'events/list', nameMode: 'forbid' },
        { method: 'events/poll', nameMode: 'nonEmpty' },
        { method: 'events/stream', nameMode: 'nonEmpty' },
        { method: 'events/subscribe', nameMode: 'nonEmpty' },
        { method: 'events/unsubscribe', nameMode: 'nonEmpty' }
      ])

      extCtx.setRequestHandler('events/list', { params: listEventsParamsSchema }, (params, ctx) =>
        run(
          ctx.mcpReq.signal,
          (callCtx) =>
            observeEventCall(onCall, runtime, 'events/list', undefined, callCtx, async () => {
              if (params.cursor !== undefined) {
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor')
              }
              const hideWebhook =
                typeof runtime.supportsWebhook === 'function' && !runtime.supportsWebhook()
              const events = hideWebhook
                ? registry.descriptors.flatMap((descriptor) => {
                    if (!descriptor.delivery.includes('webhook')) {
                      return [descriptor]
                    }
                    const delivery = descriptor.delivery.filter((mode) => mode !== 'webhook')
                    return delivery.length > 0 ? [{ ...descriptor, delivery }] : []
                  })
                : registry.descriptors
              return { resultType: 'complete', events }
            }),
          ctx
        )
      )

      extCtx.setRequestHandler('events/poll', { params: pollEventsParamsSchema }, (params, ctx) =>
        run(
          ctx.mcpReq.signal,
          (callCtx) =>
            observeEventCall(onCall, runtime, 'events/poll', params.name, callCtx, () =>
              handlePoll(registry, runtime, params, ctx, callCtx)
            ),
          ctx
        )
      )

      extCtx.setRequestHandler(
        'events/stream',
        { params: streamEventsParamsSchema },
        (params, ctx) =>
          run(
            ctx.mcpReq.signal,
            (callCtx) =>
              observeEventCall(onCall, runtime, 'events/stream', params.name, callCtx, () =>
                handleStream(registry, runtime, params, ctx, callCtx)
              ),
            ctx
          )
      )

      extCtx.setRequestHandler(
        'events/subscribe',
        { params: subscribeEventsParamsSchema },
        (params, ctx) =>
          run(
            ctx.mcpReq.signal,
            (callCtx) =>
              observeEventCall(onCall, runtime, 'events/subscribe', params.name, callCtx, () =>
                handleSubscribe(
                  registry,
                  runtime,
                  serverName,
                  params,
                  ctx,
                  callCtx,
                  webhookUrlPolicy
                )
              ),
            ctx
          )
      )

      extCtx.setRequestHandler(
        'events/unsubscribe',
        { params: unsubscribeEventsParamsSchema },
        (params, ctx) =>
          run(
            ctx.mcpReq.signal,
            (callCtx) =>
              observeEventCall(onCall, runtime, 'events/unsubscribe', params.name, callCtx, () =>
                handleUnsubscribe(registry, runtime, params, ctx, callCtx)
              ),
            ctx
          )
      )
    }
  }
}

function isolateContext(base: Context): Context {
  const overrides = new Map<symbol, unknown>()
  const deleted = new Set<symbol>()
  return {
    get<T>(key: ContextKey<T>): T {
      if (overrides.has(key.id)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only set() writes under key.id with a value of key's type.
        return overrides.get(key.id) as T
      }
      if (deleted.has(key.id)) {
        return key.defaultValue
      }
      return base.get(key)
    },
    set(key, value) {
      deleted.delete(key.id)
      overrides.set(key.id, value)
      return this
    },
    delete(key) {
      overrides.delete(key.id)
      deleted.add(key.id)
      return this
    }
  }
}

interface RequestState {
  answer?: Response
}

/**
 * Per-request options for {@link EventsExtension.handleRequest} (also accepted
 * on {@link CreateEventsExtensionOptions} for default values).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventsExtensionRequestOptions {
  /** Per-request context values exposed to delivery `authorize` hooks, direct-pull `poll` handlers, `onSubscribe`, and interactive `onUnsubscribe` via `ctx.get(...)`. */
  readonly context?: Context
}

/**
 * Options for {@link createEventsExtension} when attaching MCP Events directly
 * to an `@modelcontextprotocol/server` `McpServer`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface CreateEventsExtensionOptions extends EventsExtensionRequestOptions {
  /** Event types served via the MCP Events Beta extension (`io.modelcontextprotocol/events`). */
  readonly events: ReadonlyArray<EventSpec>
  /**
   * Defaults to `memoryEventRuntime()`. Webhook verification uses `globalThis.fetch`
   * with client-supplied URLs. For trusted tests, keep an explicit runtime and call
   * `flush()` for due deliveries and retries; inject `fetch` to mock or restrict requests.
   */
  readonly eventRuntime?: EventRuntime
  /** Optional server name bound into webhook `SecretAad`. Defaults to `eventRuntime.serverName ?? 'default'`. */
  readonly serverName?: string
  /** Optional observer invoked after every `events/*` RPC call with safe telemetry metadata. */
  readonly onCall?: EventCallObserver
  /** Optional allowlist of delivery modes enabled for this server. */
  readonly eventModes?: ReadonlyArray<'poll' | 'push' | 'webhook'>
  /** Optional server-level callback URL policy evaluated after built-in HTTPS/SSRF validation. */
  readonly webhookUrlPolicy?: WebhookUrlPolicy
}

/**
 * Composable MCP Events extension and publishing facade returned by
 * {@link createEventsExtension}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export interface EventsExtension {
  /**
   * Executes a per-request MCP handler with side-channel `Response` capture so
   * thrown HTTP `Response` overrides (`400` SEP-2243 header mismatches and
   * `403 WWW-Authenticate` `stepUp` challenges) replace the MCP response cleanly,
   * cancelling any unused response body, and sets `Content-Encoding: identity`
   * on `text/event-stream` responses (when not already present) so SSE frames
   * flush immediately without compression buffering.
   */
  handleRequest(
    request: Request,
    run: (extension: ServerExtension, request: Request) => Promise<Response> | Response
  ): Promise<Response>
  handleRequest(
    request: Request,
    options: EventsExtensionRequestOptions | undefined,
    run: (extension: ServerExtension, request: Request) => Promise<Response> | Response
  ): Promise<Response>
  /** Event publishing and principal revocation facade (`events.publish(...)`, `events.revoke(...)`). */
  readonly events: ServerEvents
}

/**
 * Creates a standalone MCP Events `ServerExtension` runner and `ServerEvents`
 * facade that can be attached directly to any `@modelcontextprotocol/server`
 * `McpServer` via `handleRequest(...)`.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function createEventsExtension(options: CreateEventsExtensionOptions): EventsExtension {
  const runtime = options.eventRuntime ?? memoryEventRuntime()
  const serverName = options.serverName ?? runtime.serverName
  const allowedModes = options.eventModes ? new Set(options.eventModes) : undefined
  const registry = buildEventRegistry(options.events, {
    supportsPoll: allowedModes ? allowedModes.has('poll') : true,
    supportsPush:
      typeof runtime.openStream === 'function' && (allowedModes ? allowedModes.has('push') : true),
    supportsWebhook:
      typeof runtime.subscribe === 'function' &&
      typeof runtime.unsubscribe === 'function' &&
      (allowedModes ? allowedModes.has('webhook') : true)
  })
  bindRuntimeEvents(runtime, registry, serverName)
  const events = createServerEvents(registry, runtime)

  const makeRun = (
    requestOptions: EventsExtensionRequestOptions | undefined,
    state: RequestState
  ): RunWithContext => {
    const backing =
      requestOptions?.context ??
      (options.context ? isolateContext(options.context) : createContext())

    return async (signal, call, serverCtx) => {
      const authInfo = serverCtx?.http?.authInfo
      let sdkAuth: AuthContext | undefined
      if (authInfo) {
        const extraUserId =
          nonEmptyString(authInfo.extra?.userId) ?? nonEmptyString(authInfo.extra?.sub)
        const clientId = nonEmptyString(authInfo.clientId)
        sdkAuth = {
          scopes: authInfo.scopes,
          ...(clientId !== undefined && { clientId }),
          ...(extraUserId !== undefined && { userId: extraUserId }),
          ...(typeof authInfo.expiresAt === 'number' &&
            Number.isFinite(authInfo.expiresAt) && { expiresAt: authInfo.expiresAt })
        }
      }

      const values: Context = {
        get<T>(key: ContextKey<T>): T {
          if (key.id === kAuth.id && sdkAuth !== undefined) {
            const auth = backing.get(kAuth) ?? sdkAuth
            // Keep the application's grant intact, but never outlive either credential.
            const { expiresAt } = sdkAuth
            const effective =
              expiresAt !== undefined &&
              (auth.expiresAt === undefined ||
                !Number.isFinite(auth.expiresAt) ||
                auth.expiresAt > expiresAt)
                ? { ...auth, expiresAt }
                : auth
            // oxlint-disable-next-line quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- The key identity above establishes the generic context value type.
            return effective as unknown as T
          }
          const existing = backing.get(key)
          if (existing !== undefined) {
            return existing
          }
          if (key.id === kServerEvents.id) {
            // oxlint-disable-next-line quality/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- The key identity above establishes the generic context value type.
            return events as unknown as T
          }
          return existing
        },
        set(key, value) {
          backing.set(key, value)
          return this
        },
        delete(key) {
          backing.delete(key)
          return this
        }
      }

      try {
        return await call(handleContext(signal, values))
      } catch (error) {
        // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
        if (!(error instanceof Response)) {
          throw error
        }
        if (state.answer) {
          await safeCancel(error)
        } else {
          state.answer = error
        }
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `The call was answered with HTTP ${error.status}`
        )
      }
    }
  }

  return {
    async handleRequest(
      request: Request,
      optionsOrRun:
        | EventsExtensionRequestOptions
        | undefined
        | ((extension: ServerExtension, request: Request) => Promise<Response> | Response),
      maybeRun?: (extension: ServerExtension, request: Request) => Promise<Response> | Response
    ): Promise<Response> {
      const requestOptions = typeof optionsOrRun === 'function' ? undefined : optionsOrRun
      const run = typeof optionsOrRun === 'function' ? optionsOrRun : maybeRun
      if (typeof run !== 'function') {
        throw new TypeError('handleRequest requires a run callback')
      }
      const state: RequestState = {}
      const perRequestExtension = buildEventsExtension(
        registry,
        runtime,
        makeRun(requestOptions, state),
        serverName,
        options.onCall,
        options.webhookUrlPolicy
      )
      let response: Response
      try {
        response = await run(perRequestExtension, request)
      } catch (error) {
        if (state.answer) {
          // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
          if (error instanceof Response) {
            await safeCancel(error)
          }
          return state.answer
        }
        throw error
      }
      if (!state.answer) {
        return ensureSseFlushHeader(response)
      }
      await safeCancel(response)
      return state.answer
    },
    events
  }
}
