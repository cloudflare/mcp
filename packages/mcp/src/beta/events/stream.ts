import { principalOf } from '../../principal.js'
import type { EventFields } from './event.js'
import { ProtocolError, SUBSCRIPTION_ID_META_KEY } from '@modelcontextprotocol/server'
import type { ServerContext } from '@modelcontextprotocol/server'
import type { HandleContext } from '../../context.js'
import { authorizePushRequest } from './authorize.js'
import type { StreamEventsParams } from './params.js'
import { bindMatcher, nowMs, resolveEventCall } from './registry.js'
import type { EventRegistry } from './registry.js'
import { EventErrorCode } from './runtime.js'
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
  const { entry, args } = await resolveEventCall(
    registry,
    ctx,
    params,
    'push',
    typeof runtime.openStream === 'function'
  )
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
