import { principalOf } from '../../principal.js'
import type { EventFields } from './event.js'
import {
  ProtocolError,
  ProtocolErrorCode,
  SUBSCRIPTION_ID_META_KEY
} from '@modelcontextprotocol/server'
import type { ServerContext } from '@modelcontextprotocol/server'
import type { HandleContext } from '../../context.js'
import {
  authorizePushRequest,
  resolveBoundedLifetimeMs,
  resolveTokenRemainingMs
} from './authorize.js'
import type { StreamEventsParams } from './params.js'
import { isObject } from './params.js'
import {
  bindMatcher,
  buildValidatedOccurrence,
  isoNow,
  nowMs,
  resolveEventCall
} from './registry.js'
import type { EventEntry, EventRegistry } from './registry.js'
import { EventError, EventErrorCode } from './runtime.js'
import { resolveHeartbeatMs } from './shared.js'
import type {
  EventRuntime,
  RuntimeStreamError,
  RuntimeStreamEvent,
  RuntimeStreamHandle,
  RuntimeStreamTermination
} from './runtime.js'
import { canonicalJson } from './webhook/index.js'

const expiredError = {
  code: EventErrorCode.Forbidden,
  message: 'Forbidden',
  data: { reason: 'Authorization expired' }
}
const MAX_TIMEOUT_MS = 2_147_483_647

/** @internal Disable Cloudflare edge compression on SSE streams so frames flush immediately without compressor buffering. */
export function ensureSseFlushHeader(response: Response): Response {
  const contentType = response.headers.get('content-type')
  if (
    contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'text/event-stream' ||
    response.headers.has('content-encoding') ||
    response.bodyUsed ||
    response.body?.locked
  ) {
    return response
  }
  const headers = new Headers(response.headers)
  headers.set('content-encoding', 'identity')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

export async function handleStream(
  registry: EventRegistry,
  runtime: EventRuntime,
  params: StreamEventsParams,
  ctx: ServerContext,
  callCtx: HandleContext
) {
  const existingEntry = registry.entries.get(params.name)
  const runtimeSupportsPush =
    existingEntry?.pushHandler !== undefined || typeof runtime.openStream === 'function'
  const { entry, args } = await resolveEventCall(registry, ctx, params, 'push', runtimeSupportsPush)
  if (entry.pushHandler) {
    return handleDirectStream(entry, runtime, params, args, ctx, callCtx)
  }
  const authStartedAtMs = nowMs(runtime)
  const deadline = await authorizePushRequest(entry.pushAuthorizer, args, runtime, callCtx)
  const expired = () => deadline !== undefined && nowMs(runtime) >= deadline
  const checkSetup = () => {
    if (expired()) {
      throw new ProtocolError(EventErrorCode.Forbidden, 'Authorization expired')
    }
  }

  const principal = principalOf(callCtx)
  const subscriptionMeta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id }
  if (callCtx.signal.aborted) {
    return { resultType: 'complete' as const, _meta: subscriptionMeta }
  }

  checkSetup()
  const matches = bindMatcher(entry, args)

  let finished = false
  let ready = false
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let handle: RuntimeStreamHandle | undefined

  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  let releaseGate!: () => void
  let gateReleased = false
  const gate = new Promise<void>((resolve) => {
    releaseGate = () => {
      if (!gateReleased) {
        gateReleased = true
        resolve()
      }
    }
  })
  let sendChain: Promise<void> = gate

  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearTimeout(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const clearExpiry = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer)
      expiryTimer = undefined
    }
  }

  const finish = () => {
    if (finished) {
      return
    }
    finished = true
    clearHeartbeat()
    clearExpiry()
    releaseGate()
    resolveDone()
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = sendChain.then(task, task)
    sendChain = next
    return next
  }

  const sendNotification = async (notification: {
    method: string
    params: EventFields
  }): Promise<boolean> => {
    if (finished || callCtx.signal.aborted) {
      return false
    }
    try {
      // Replay and queued live notifications can outlast their authorization
      // even before the expiry timer gets a turn to run.
      if (notification.method !== 'notifications/events/terminated' && expired()) {
        await ctx.mcpReq.notify({
          method: 'notifications/events/terminated',
          params: { error: expiredError, _meta: subscriptionMeta }
        })
        finish()
        return false
      }
      await ctx.mcpReq.notify(notification)
      return true
    } catch {
      finish()
      return false
    }
  }

  const makeEventNotification = (item: RuntimeStreamEvent) => ({
    method: 'notifications/events/event',
    params: {
      eventId: item.occurrence.eventId,
      name: item.occurrence.name,
      timestamp: item.occurrence.timestamp,
      data: item.occurrence.data,
      cursor: item.cursor,
      _meta: { ...item.occurrence._meta, [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id }
    }
  })

  const makeActiveNotification = (
    cursor: string | null,
    truncated: boolean,
    heartbeatMs: number
  ) => ({
    method: 'notifications/events/active',
    params: { cursor, truncated, heartbeatMs, _meta: subscriptionMeta }
  })

  const enqueueLiveNotification = (
    buildNotification: () => { method: string; params: EventFields } | undefined
  ): Promise<void> =>
    enqueue(async () => {
      if (finished || callCtx.signal.aborted) {
        return
      }
      const notification = buildNotification()
      if (!notification) {
        return
      }
      if ((await sendNotification(notification)) && !finished) {
        scheduleHeartbeat()
      }
    })

  const scheduleHeartbeat = () => {
    clearHeartbeat()
    if (finished || !ready || !handle || callCtx.signal.aborted) {
      return
    }
    const activeHandle = handle
    if (!Number.isFinite(activeHandle.heartbeatMs) || activeHandle.heartbeatMs <= 0) {
      return
    }
    const delayMs = Math.min(Math.trunc(activeHandle.heartbeatMs), MAX_TIMEOUT_MS)
    if (delayMs <= 0) {
      return
    }
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined
      if (finished || callCtx.signal.aborted) {
        return
      }
      const cursor = activeHandle.currentCursor()
      void enqueueLiveNotification(() => ({
        method: 'notifications/events/heartbeat',
        params: { cursor, _meta: subscriptionMeta }
      }))
    }, delayMs)
  }

  const emitTerminated = (termination: RuntimeStreamTermination) =>
    enqueue(async () => {
      if (finished || callCtx.signal.aborted) {
        return
      }
      clearHeartbeat()
      clearExpiry()
      await sendNotification({
        method: 'notifications/events/terminated',
        params: { error: makeErrorPayload(termination), _meta: subscriptionMeta }
      })
      finish()
    })

  const scheduleExpiry = (remainingExpiryMs: number) => {
    clearExpiry()
    if (finished || callCtx.signal.aborted || deadline === undefined) {
      return
    }
    const remaining = Math.max(0, Math.min(remainingExpiryMs, deadline - nowMs(runtime)))
    const delayMs = Math.min(remaining, MAX_TIMEOUT_MS)
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined
      if (finished || callCtx.signal.aborted) {
        return
      }
      if (remaining > delayMs && !expired()) {
        scheduleExpiry(remaining - delayMs)
        return
      }
      clearHeartbeat()
      void emitTerminated(expiredError)
      void Promise.resolve(handle?.close()).catch(() => {})
    }, delayMs)
  }

  const onAbort = () => {
    finish()
    void Promise.resolve(handle?.close()).catch(() => {})
  }
  callCtx.signal.addEventListener('abort', onAbort, { once: true })

  try {
    if (!runtime.openStream) {
      throw new Error('Stream delivery unavailable')
    }
    handle = await runtime.openStream({
      event: params.name,
      cursor: params.cursor ?? null,
      ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
      ...(params.heartbeatMs !== undefined && { heartbeatMs: params.heartbeatMs }),
      canonicalArgs: canonicalJson(args),
      ...(matches !== undefined && { matches }),
      ...(principal !== undefined && { principal }),
      authStartedAtMs,
      signal: callCtx.signal,
      onEvent: (item) => enqueueLiveNotification(() => makeEventNotification(item)),
      onError: (err) =>
        enqueueLiveNotification(() => ({
          method: 'notifications/events/error',
          params: { error: makeErrorPayload(err), _meta: subscriptionMeta }
        })),
      onTerminated: emitTerminated,
      onClose: () =>
        enqueue(async () => {
          finish()
        })
    })

    checkSetup()
    if (
      await sendNotification(
        makeActiveNotification(handle.cursor, handle.truncated, handle.heartbeatMs)
      )
    ) {
      for (const item of handle.replay) {
        if (
          finished ||
          callCtx.signal.aborted ||
          !(await sendNotification(makeEventNotification(item)))
        ) {
          break
        }
      }
    }

    if (!finished && !callCtx.signal.aborted) {
      ready = true
      releaseGate()
      scheduleHeartbeat()
      if (deadline !== undefined) {
        scheduleExpiry(deadline - nowMs(runtime))
      }
      await done
    }
  } finally {
    finish()
    callCtx.signal.removeEventListener('abort', onAbort)
    await Promise.resolve(handle?.close()).catch(() => {})
  }

  return { resultType: 'complete' as const, _meta: subscriptionMeta }
}

const makeErrorPayload = (err: RuntimeStreamError | RuntimeStreamTermination) => ({
  code: err.code,
  message: err.message,
  ...(err.data !== undefined && { data: err.data })
})

const READER_CANCEL_TIMEOUT_MS = 5000

function isReadableStream(value: unknown): value is ReadableStream<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getReader' in value &&
    typeof value.getReader === 'function'
  )
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === 'function'
  )
}

function minOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) {
    return b
  }
  if (b === undefined) {
    return a
  }
  return Math.min(a, b)
}

async function boundedAwait(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

async function handleDirectStream(
  entry: EventEntry,
  runtime: EventRuntime,
  params: StreamEventsParams,
  args: unknown,
  ctx: ServerContext,
  callCtx: HandleContext
) {
  const subscriptionMeta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id }
  if (callCtx.signal.aborted) {
    return { resultType: 'complete' as const, _meta: subscriptionMeta }
  }

  // Pre-SSE upgrade: check token expiry before invoking handler.
  resolveTokenRemainingMs(callCtx, nowMs(runtime))

  const { pushHandler } = entry
  if (!pushHandler) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, 'Missing direct push handler')
  }
  const result = await pushHandler(
    {
      args,
      cursor: params.cursor ?? null,
      ...(params.maxAgeMs !== undefined && { maxAgeMs: params.maxAgeMs }),
      ...(params.heartbeatMs !== undefined && { heartbeatMs: params.heartbeatMs })
    },
    callCtx
  )

  const rawResult: unknown = result
  if (!isObject(rawResult)) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, 'Invalid push handler result')
  }
  const source = result.events
  const readable = isReadableStream(source)
  const iterable = !readable && isAsyncIterable(source)

  const cancelUnopenedSource = async (): Promise<void> => {
    if (readable) {
      await boundedAwait((source as ReadableStream<unknown>).cancel(), READER_CANCEL_TIMEOUT_MS)
    } else if (iterable) {
      try {
        const it = (source as AsyncIterable<unknown>)[Symbol.asyncIterator]()
        if (typeof it.return === 'function') {
          void Promise.resolve(it.return()).catch(() => {})
        }
      } catch {
        // Ignore synchronous throw from iterator initialization or return().
      }
    }
  }

  // Hardening fix #1: any validation or expiry failure after pushHandler() returns
  // MUST cancel a returned ReadableStream before throwing so upstream resources
  // (e.g. WebSockets / Tail sessions) never leak.
  let heartbeatMs: number
  let deadline: number | undefined
  try {
    if (
      result.cursor !== null &&
      (typeof result.cursor !== 'string' || result.cursor.length === 0)
    ) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Invalid push handler cursor')
    }
    if (!readable && !iterable) {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        'Push handler must return an AsyncIterable or ReadableStream in events'
      )
    }
    if (result.heartbeatMs !== undefined) {
      if (!Number.isSafeInteger(result.heartbeatMs) || result.heartbeatMs < 1) {
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'Invalid push handler heartbeatMs')
      }
      heartbeatMs = result.heartbeatMs
    } else {
      heartbeatMs = resolveHeartbeatMs(params.heartbeatMs)
    }

    const currentMs = nowMs(runtime)
    const tokenRemainingMs = resolveTokenRemainingMs(callCtx, currentMs)
    const handlerLifetimeMs = resolveBoundedLifetimeMs(
      result.maxDurationMs,
      result.expiresAtMs,
      currentMs
    )
    const effectiveLifetimeMs = minOptional(handlerLifetimeMs, tokenRemainingMs)
    deadline = effectiveLifetimeMs === undefined ? undefined : currentMs + effectiveLifetimeMs

    if (deadline !== undefined && nowMs(runtime) >= deadline) {
      throw new ProtocolError(EventErrorCode.Forbidden, 'Authorization expired')
    }
  } catch (error) {
    await cancelUnopenedSource()
    throw error
  }

  if (callCtx.signal.aborted) {
    await cancelUnopenedSource()
    return { resultType: 'complete' as const, _meta: subscriptionMeta }
  }

  const expired = () => deadline !== undefined && nowMs(runtime) >= deadline
  let currentCursor: string | null = result.cursor
  const truncated = result.truncated ?? false

  let finished = false
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined

  let wakePendingRead: (() => void) | undefined

  let reader: ReadableStreamDefaultReader<unknown> | undefined
  let iterator: AsyncIterator<unknown> | undefined
  let sourceClosed = false
  let readerCancelPromise: Promise<void> | undefined

  const closeSource = () => {
    if (sourceClosed) {
      return
    }
    sourceClosed = true
    if (reader) {
      // Capture cancel() promise so finally can await async upstream teardown
      // (e.g. ws.close() + DELETE /tails/:id) with a bounded timeout.
      readerCancelPromise = reader.cancel().catch(() => {})
    } else if (iterator && typeof iterator.return === 'function') {
      // Fire-and-forget iterator.return() so signal-ignoring async generators cannot hang disconnect/expiry.
      try {
        void Promise.resolve(iterator.return()).catch(() => {})
      } catch {
        // Ignore synchronous throw from iterator.return().
      }
    }
  }

  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearTimeout(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const clearExpiry = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer)
      expiryTimer = undefined
    }
  }

  const finish = () => {
    if (finished) {
      return
    }
    finished = true
    clearHeartbeat()
    clearExpiry()
    closeSource()
    const wake = wakePendingRead
    wakePendingRead = undefined
    wake?.()
  }

  let sendChain: Promise<void> = Promise.resolve()
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = sendChain.then(task, task)
    sendChain = next
    return next
  }

  const sendNotification = async (notification: {
    method: string
    params: EventFields
  }): Promise<boolean> => {
    if (finished || callCtx.signal.aborted) {
      return false
    }
    try {
      if (notification.method !== 'notifications/events/terminated' && expired()) {
        await ctx.mcpReq.notify({
          method: 'notifications/events/terminated',
          params: { error: expiredError, _meta: subscriptionMeta }
        })
        finish()
        return false
      }
      await ctx.mcpReq.notify(notification)
      return true
    } catch {
      finish()
      return false
    }
  }

  const scheduleHeartbeat = () => {
    clearHeartbeat()
    if (finished || callCtx.signal.aborted) {
      return
    }
    if (!Number.isFinite(heartbeatMs) || heartbeatMs <= 0) {
      return
    }
    const delayMs = Math.min(Math.trunc(heartbeatMs), MAX_TIMEOUT_MS)
    if (delayMs <= 0) {
      return
    }
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined
      if (finished || callCtx.signal.aborted) {
        return
      }
      void enqueue(async () => {
        if (finished || callCtx.signal.aborted) {
          return
        }
        if (
          (await sendNotification({
            method: 'notifications/events/heartbeat',
            params: { cursor: currentCursor, _meta: subscriptionMeta }
          })) &&
          !finished
        ) {
          scheduleHeartbeat()
        }
      })
    }, delayMs)
  }

  const emitTerminated = (termination: RuntimeStreamTermination) =>
    enqueue(async () => {
      if (finished || callCtx.signal.aborted) {
        return
      }
      clearHeartbeat()
      clearExpiry()
      await sendNotification({
        method: 'notifications/events/terminated',
        params: { error: makeErrorPayload(termination), _meta: subscriptionMeta }
      })
      finish()
    })

  const emitErrorAndClose = (err: RuntimeStreamError) =>
    enqueue(async () => {
      if (finished || callCtx.signal.aborted) {
        return
      }
      clearHeartbeat()
      clearExpiry()
      await sendNotification({
        method: 'notifications/events/error',
        params: { error: makeErrorPayload(err), _meta: subscriptionMeta }
      })
      finish()
    })

  const scheduleExpiry = (remainingExpiryMs: number) => {
    clearExpiry()
    if (finished || callCtx.signal.aborted || deadline === undefined) {
      return
    }
    const remaining = Math.max(0, Math.min(remainingExpiryMs, deadline - nowMs(runtime)))
    const delayMs = Math.min(remaining, MAX_TIMEOUT_MS)
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined
      if (finished || callCtx.signal.aborted) {
        return
      }
      if (remaining > delayMs && !expired()) {
        scheduleExpiry(remaining - delayMs)
        return
      }
      clearHeartbeat()
      void emitTerminated(expiredError)
    }, delayMs)
  }

  const onAbort = () => {
    finish()
  }
  callCtx.signal.addEventListener('abort', onAbort, { once: true })

  const DONE_SENTINEL = Symbol('done')

  try {
    if (readable) {
      reader = (source as ReadableStream<unknown>).getReader()
    } else {
      iterator = (source as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    }

    const activeSent = await sendNotification({
      method: 'notifications/events/active',
      params: { cursor: currentCursor, truncated, heartbeatMs, _meta: subscriptionMeta }
    })
    if (!activeSent || finished || callCtx.signal.aborted) {
      return { resultType: 'complete' as const, _meta: subscriptionMeta }
    }

    scheduleHeartbeat()
    if (deadline !== undefined) {
      scheduleExpiry(deadline - nowMs(runtime))
    }

    const readNext = (): Promise<
      { readonly done?: boolean; readonly value?: unknown } | typeof DONE_SENTINEL
    > => {
      if (finished || callCtx.signal.aborted) {
        return Promise.resolve(DONE_SENTINEL)
      }
      const p = reader
        ? reader.read()
        : iterator
          ? iterator.next()
          : Promise.resolve({ done: true as const, value: undefined })
      return new Promise((resolve, reject) => {
        let settled = false
        const settleResolve = (
          value: { readonly done?: boolean; readonly value?: unknown } | typeof DONE_SENTINEL
        ) => {
          if (settled) {
            return
          }
          settled = true
          if (wakePendingRead === onWake) {
            wakePendingRead = undefined
          }
          resolve(value)
        }
        const settleReject = (err: unknown) => {
          if (settled) {
            return
          }
          settled = true
          if (wakePendingRead === onWake) {
            wakePendingRead = undefined
          }
          reject(err)
        }
        const onWake = () => {
          settleResolve(DONE_SENTINEL)
        }
        wakePendingRead = onWake
        p.then(settleResolve, settleReject)
      })
    }

    while (!finished && !callCtx.signal.aborted) {
      let step: { readonly done?: boolean; readonly value?: unknown } | typeof DONE_SENTINEL
      try {
        step = await readNext()
      } catch (error) {
        if (finished || callCtx.signal.aborted) {
          break
        }
        if (error instanceof EventError && error.kind === 'forbidden') {
          await emitTerminated({
            code: EventErrorCode.Forbidden,
            message: error.message,
            ...(error.data !== undefined && { data: error.data })
          })
        } else if (ProtocolError.isInstance(error) && error.code === EventErrorCode.Forbidden) {
          await emitTerminated({
            code: EventErrorCode.Forbidden,
            message: error.message,
            ...(isObject(error.data) && { data: error.data })
          })
        } else if (error instanceof EventError) {
          await emitErrorAndClose({
            code: error.code,
            message: error.message,
            ...(error.data !== undefined && { data: error.data })
          })
        } else if (ProtocolError.isInstance(error)) {
          await emitErrorAndClose({
            code: error.code,
            message: error.message,
            ...(isObject(error.data) && { data: error.data })
          })
        } else {
          await emitErrorAndClose({
            code: ProtocolErrorCode.InternalError,
            message: error instanceof Error ? error.message : 'Stream error'
          })
        }
        break
      }

      if (step === DONE_SENTINEL || step.done || finished || callCtx.signal.aborted) {
        break
      }

      const rawItem = step.value
      if (!isObject(rawItem)) {
        await emitErrorAndClose({
          code: ProtocolErrorCode.InternalError,
          message: 'Invalid push stream item'
        })
        break
      }

      if (rawItem.type === 'progress') {
        const nextCursor = rawItem.cursor
        if (nextCursor !== null && (typeof nextCursor !== 'string' || nextCursor.length === 0)) {
          await emitErrorAndClose({
            code: ProtocolErrorCode.InternalError,
            message: 'Invalid progress cursor'
          })
          break
        }
        currentCursor = nextCursor
        continue
      }

      if (rawItem.type !== undefined && rawItem.type !== 'event') {
        await emitErrorAndClose({
          code: ProtocolErrorCode.InternalError,
          message: `Unsupported push stream item type: ${JSON.stringify(rawItem.type)}`
        })
        break
      }

      const rawCursor = rawItem.cursor
      if (
        rawCursor !== undefined &&
        rawCursor !== null &&
        (typeof rawCursor !== 'string' || rawCursor.length === 0)
      ) {
        await emitErrorAndClose({
          code: ProtocolErrorCode.InternalError,
          message: 'Invalid event cursor'
        })
        break
      }

      if (
        rawItem.eventId !== undefined &&
        (typeof rawItem.eventId !== 'string' || rawItem.eventId.length === 0)
      ) {
        await emitErrorAndClose({
          code: ProtocolErrorCode.InternalError,
          message: 'Invalid eventId: expected a non-empty string'
        })
        break
      }
      if (
        rawItem.timestamp !== undefined &&
        (typeof rawItem.timestamp !== 'string' || rawItem.timestamp.length === 0)
      ) {
        await emitErrorAndClose({
          code: ProtocolErrorCode.InternalError,
          message: 'Invalid timestamp: expected a non-empty string'
        })
        break
      }

      let occurrence
      try {
        occurrence = await buildValidatedOccurrence(
          entry,
          {
            ...(rawItem.eventId !== undefined && { eventId: rawItem.eventId }),
            ...(rawItem.timestamp !== undefined && { timestamp: rawItem.timestamp }),
            data: rawItem.data,
            ...(isObject(rawItem._meta) && { _meta: rawItem._meta })
          },
          () => isoNow(runtime),
          true
        )
      } catch (error) {
        await emitErrorAndClose({
          code: ProtocolErrorCode.InternalError,
          message: error instanceof Error ? error.message : 'Invalid event payload'
        })
        break
      }

      const itemCursor = rawCursor !== undefined ? rawCursor : currentCursor
      if (rawCursor !== undefined) {
        currentCursor = rawCursor
      }

      await enqueue(async () => {
        if (finished || callCtx.signal.aborted) {
          return
        }
        const sent = await sendNotification({
          method: 'notifications/events/event',
          params: {
            eventId: occurrence.eventId,
            name: occurrence.name,
            timestamp: occurrence.timestamp,
            data: occurrence.data,
            cursor: itemCursor,
            _meta: { ...occurrence._meta, [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id }
          }
        })
        if (sent && !finished) {
          scheduleHeartbeat()
        }
      })
    }

    await sendChain
  } finally {
    finish()
    callCtx.signal.removeEventListener('abort', onAbort)
    // Hardening fix #2: await ReadableStream reader.cancel() with a bounded timeout
    // so async upstream teardown (e.g. DELETE /tails/:id) finishes before the request ends.
    if (readerCancelPromise) {
      await boundedAwait(readerCancelPromise, READER_CANCEL_TIMEOUT_MS)
    }
  }

  return { resultType: 'complete' as const, _meta: subscriptionMeta }
}
