import { ProtocolError } from '@modelcontextprotocol/server'
import type { HandleContext } from '../../context.js'
import { authOf } from '../../oauth/auth.js'
import { ToolError } from '../../tool.js'
import type {
  EventAuthorizeResult,
  PollAuthorizer,
  PushAuthorizeResult,
  PushAuthorizer,
  WebhookAuthorizeAction,
  WebhookAuthorizeResult,
  WebhookAuthorizer
} from './event.js'
import { isObject, nonEmptyString } from './params.js'
import { nowMs } from './registry.js'
import { EventError, EventErrorCode } from './runtime.js'
import type { EventRuntime } from './runtime.js'

export interface AuthorizedWebhookGrant {
  readonly maxTtlMs?: number
  readonly nowMs: number
}

export async function runAuthorizer<
  T extends EventAuthorizeResult | PushAuthorizeResult | WebhookAuthorizeResult
>(invoke: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  let result: T
  try {
    result = await invoke()
  } catch (error) {
    if (
      // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
      error instanceof Response ||
      error instanceof EventError ||
      error instanceof ToolError ||
      ProtocolError.isInstance(error) ||
      signal.aborted
    ) {
      throw error
    }
    throw new ProtocolError(EventErrorCode.Forbidden, 'Forbidden')
  }
  if (result === true || (isObject(result) && result.allow === true)) {
    return result
  }
  const reason = (isObject(result) ? nonEmptyString(result.reason) : undefined) ?? 'Forbidden'
  throw new ProtocolError(EventErrorCode.Forbidden, reason)
}

export function resolveBoundedLifetimeMs(
  durationMs: unknown,
  expiresAtMs: unknown,
  currentMs: number
): number | undefined {
  let effectiveMs: number | undefined
  if (durationMs !== undefined) {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) {
      throw new ProtocolError(EventErrorCode.Forbidden, 'Forbidden')
    }
    effectiveMs = Math.floor(durationMs)
  }
  if (expiresAtMs !== undefined) {
    if (typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs)) {
      throw new ProtocolError(EventErrorCode.Forbidden, 'Forbidden')
    }
    const remainingMs = Math.floor(expiresAtMs - currentMs)
    effectiveMs = effectiveMs === undefined ? remainingMs : Math.min(effectiveMs, remainingMs)
  }
  if (effectiveMs !== undefined && effectiveMs < 1) {
    throw new ProtocolError(EventErrorCode.Forbidden, 'Forbidden')
  }
  return effectiveMs
}

/**
 * Returns remaining milliseconds until `authOf(callCtx)?.expiresAt * 1000` when
 * finite, or `undefined` when no finite token expiry is present. Fails closed
 * with `-32024 Forbidden` (`'Access token has expired.'`) when already expired.
 */
export function resolveTokenRemainingMs(
  callCtx: HandleContext,
  currentMs: number
): number | undefined {
  const expiresAtSec = authOf(callCtx)?.expiresAt
  if (typeof expiresAtSec !== 'number' || !Number.isFinite(expiresAtSec)) {
    return undefined
  }
  const tokenExpiresAtMs = expiresAtSec * 1000
  if (!Number.isFinite(tokenExpiresAtMs) || tokenExpiresAtMs <= currentMs) {
    throw new ProtocolError(EventErrorCode.Forbidden, 'Access token has expired.')
  }
  const remainingMs = Math.floor(tokenExpiresAtMs - currentMs)
  if (remainingMs < 1) {
    throw new ProtocolError(EventErrorCode.Forbidden, 'Access token has expired.')
  }
  return remainingMs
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

export async function authorizeDeliveryRequest(
  authorizer: PollAuthorizer<unknown> | undefined,
  args: unknown,
  callCtx: HandleContext
): Promise<void> {
  if (authorizer) {
    await runAuthorizer(() => authorizer({ args }, callCtx), callCtx.signal)
  }
}

export async function authorizePushRequest(
  authorizer: PushAuthorizer<unknown> | undefined,
  args: unknown,
  runtime: EventRuntime,
  callCtx: HandleContext
): Promise<number | undefined> {
  const initialMs = nowMs(runtime)
  const preTokenMs = resolveTokenRemainingMs(callCtx, initialMs)
  if (!authorizer) {
    return preTokenMs === undefined ? undefined : initialMs + preTokenMs
  }
  const result = await runAuthorizer(() => authorizer({ args }, callCtx), callCtx.signal)
  const currentMs = nowMs(runtime)
  const tokenRemainingMs = resolveTokenRemainingMs(callCtx, currentMs)
  if (!isObject(result)) {
    return tokenRemainingMs === undefined ? undefined : currentMs + tokenRemainingMs
  }
  const authLifetimeMs = resolveBoundedLifetimeMs(
    result.maxDurationMs,
    result.expiresAtMs,
    currentMs
  )
  const lifetime = minOptional(authLifetimeMs, tokenRemainingMs)
  return lifetime === undefined ? undefined : currentMs + lifetime
}

export async function authorizeWebhookRequest(
  authorizer: WebhookAuthorizer<unknown> | undefined,
  target: {
    readonly args: unknown
    readonly action: WebhookAuthorizeAction
    readonly subscriptionId: string
    readonly url: string
  },
  runtime: EventRuntime,
  callCtx: HandleContext
): Promise<AuthorizedWebhookGrant> {
  const clampToken = target.action !== 'unsubscribe'
  const initialMs = nowMs(runtime)
  const initialTokenMs = clampToken ? resolveTokenRemainingMs(callCtx, initialMs) : undefined

  if (!authorizer) {
    return {
      ...(initialTokenMs !== undefined && { maxTtlMs: initialTokenMs }),
      nowMs: initialMs
    }
  }

  const authResult = await runAuthorizer(() => authorizer(target, callCtx), callCtx.signal)
  const currentMs = nowMs(runtime)
  const tokenRemainingMs = clampToken ? resolveTokenRemainingMs(callCtx, currentMs) : undefined

  const authMaxTtlMs = isObject(authResult)
    ? resolveBoundedLifetimeMs(authResult.maxTtlMs, authResult.expiresAtMs, currentMs)
    : undefined
  const maxTtlMs = minOptional(authMaxTtlMs, tokenRemainingMs)

  return {
    ...(maxTtlMs !== undefined && { maxTtlMs }),
    nowMs: currentMs
  }
}
