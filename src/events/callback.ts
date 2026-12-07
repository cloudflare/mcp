import { recordMcpEventsCallback } from '../metrics'
import { forwardAnsWebhook } from './ans-bridge'
import { callbackStatus } from './callback-outcome'
import type { CallbackResult } from './callback-outcome'
import { publicWebhookFetch } from './service'
import { hashSecret, openDeliverySecret, readSubscriptionRecord } from './state'
import type { EventEnvironment } from './state'

/** The subscription a callback names, when its path and secret matched one. */
interface CallbackSubscription {
  readonly id: string
  readonly alertType?: string
  readonly expiresAt?: number
}

interface ReceivedCallback {
  readonly result: CallbackResult
  readonly subscription?: CallbackSubscription
}

/**
 * Answer ANS with the outcome's status, and say what happened in the one log
 * line and the one Analytics Engine event every callback gets, with safe
 * fields only: no payload, URL or secret.
 */
function respond({ result, subscription }: ReceivedCallback): Response {
  const status = callbackStatus(result)
  console.log(
    JSON.stringify({
      event: 'mcp_events_callback',
      subscription: subscription?.id,
      outcome: result.outcome,
      detail: result.detail,
      status,
      subscriberStatus: result.subscriberStatus,
      latencyMs: result.latencyMs,
      expiresAt:
        subscription?.expiresAt === undefined
          ? undefined
          : new Date(subscription.expiresAt).toISOString()
    })
  )
  recordMcpEventsCallback({
    outcome: result.outcome,
    detail: result.detail,
    alertType: subscription?.alertType,
    subscriptionId: subscription?.id,
    status,
    subscriberStatus: result.subscriberStatus,
    latencyMs: result.latencyMs
  })
  return new Response(null, { status })
}

/**
 * Receive an ANS webhook for one subscription and forward it to the subscriber
 * as a signed MCP event.
 *
 * Delivery uses no stored credential and makes no Cloudflare API call. ANS
 * presents the destination secret, which seals the callback URL and the
 * client's signing secret; the KV record says which destination is current
 * and until when. Access was checked when the subscription was last created
 * or refreshed.
 */
export async function handleAnsCallback(
  request: Request,
  env: EventEnvironment
): Promise<Response> {
  return respond(await receiveCallback(request, env))
}

async function receiveCallback(request: Request, env: EventEnvironment): Promise<ReceivedCallback> {
  const deadline = AbortSignal.timeout(4000)
  if (request.method !== 'POST') {
    return { result: { outcome: 'method_not_allowed' } }
  }
  const match = /^\/events\/ans\/(sub_[a-f0-9]{64})$/.exec(new URL(request.url).pathname)
  if (!match) {
    return { result: { outcome: 'unknown_path' } }
  }
  const id = match[1]
  const presented = request.headers.get('cf-webhook-auth') ?? ''
  const seal = await openDeliverySecret(env, id, presented)
  if (!seal) {
    return { result: { outcome: 'unauthorized' }, subscription: { id } }
  }
  const record = await readSubscriptionRecord(env, id)
  // No record: ANS probing a new subscription's destination, or the
  // subscription expired or ended.
  if (!record) {
    return { result: { outcome: 'no_subscription' }, subscription: { id } }
  }
  const known = { id, alertType: record.alertType, expiresAt: record.expiresAt }
  if (record.expiresAt <= Date.now()) {
    return { result: { outcome: 'expired' }, subscription: known }
  }
  // A destination for another signing secret: replaced on rotation, or a new
  // destination's creation probe before the record points at it.
  if ((await hashSecret(seal.signingSecret)) !== record.signingSecretHash) {
    return { result: { outcome: 'stale_destination' }, subscription: known }
  }
  const result = await forwardAnsWebhook(request, id, {
    loadSubscription: async () => ({
      id,
      accountId: record.accountId,
      policyId: record.policyId,
      alertType: record.alertType,
      callbackUrl: seal.callbackUrl,
      signingSecret: seal.signingSecret,
      ingressSecret: presented,
      expiresAt: record.expiresAt
    }),
    eventIdentity: async (_subscription, payload) => payload.alert_correlation_id ?? '',
    now: Date.now,
    webhookFetch: (input, init) => publicWebhookFetch(input, { ...init, signal: deadline })
  })
  return { result, subscription: known }
}
