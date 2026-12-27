import { waitUntil } from 'cloudflare:workers'
import { recordMcpEventsCallback } from '../metrics'
import { recordPreviewAttempt, testReceiverEnabled } from './test-receiver'
import { forwardAnsWebhook } from './ans-bridge'
import type { NotDelivered, Subscription } from './ans-bridge'
import { callbackStatus } from './callback-outcome'
import type { CallbackResult } from './callback-outcome'
import { publicWebhookFetch } from './service'
import { hashSecret, openDeliverySecret, readSubscriptionRecord } from './state'
import type { DeliverySeal, EventEnvironment, SubscriptionRecord } from './state'

/**
 * How long a record can lag behind a change before a miss is believed. KV can
 * take a minute or more to show a write where the key was read before, a
 * missing key included. ANS waits at least 15 seconds between retries.
 */
const RECORD_CATCH_UP_MS = 5 * 60_000

interface CallbackSubscription {
  readonly id: string
  readonly alertType?: string
  readonly expiresAt?: number
}

interface ReceivedCallback {
  readonly result: CallbackResult
  readonly subscription?: CallbackSubscription
}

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
    ansStatus: status,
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
  const received = await receiveCallback(request, env)
  const { outcome } = received.result
  if (
    received.subscription &&
    (outcome === 'record_pending' || outcome === 'delivered') &&
    testReceiverEnabled(env.MCP_RESOURCE)
  ) {
    waitUntil(recordPreviewAttempt(env.OAUTH_KV, received.subscription.id, outcome))
  }
  return respond(received)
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
  let record: SubscriptionRecord | null = null
  const result = await forwardAnsWebhook(request, id, {
    loadSubscription: async () => {
      record = await readSubscriptionRecord(env, id)
      return subscriptionFor(record, seal, await hashSecret(seal.signingSecret), Date.now())
    },
    now: Date.now,
    webhookFetch: (input, init) => publicWebhookFetch(input, { ...init, signal: deadline })
  })
  return {
    result,
    subscription: callbackSubscription(id, record)
  }
}

function callbackSubscription(id: string, record: SubscriptionRecord | null): CallbackSubscription {
  return record ? { id, alertType: record.alertType, expiresAt: record.expiresAt } : { id }
}

/**
 * The subscription an alert from a destination whose seal opened goes to, or
 * why the record stops it. A record that is missing soon after the seal was
 * made, or names an older destination, may only be behind a subscribe or a
 * refresh, so ANS is asked to retry (`record_pending`) rather than told the
 * alert is done with. An expired record is final.
 */
function subscriptionFor(
  record: SubscriptionRecord | null,
  seal: DeliverySeal,
  sealHash: string,
  now: number
): Subscription | NotDelivered {
  if (!record) {
    const sealAge = now - (seal.sealedAt ?? -Infinity)
    return { outcome: sealAge < RECORD_CATCH_UP_MS ? 'record_pending' : 'no_subscription' }
  }
  // Access is checked on subscribe and every refresh, with the caller's live
  // credentials. No credential is stored for delivery, so a subscription whose
  // owner lost access lapses at expiry instead.
  if (record.expiresAt <= now) {
    return { outcome: 'expired' }
  }
  // Another signing secret: a destination newer than the record's (a rotation
  // the record hasn't caught up with), or an older one (a retry of an alert
  // ANS accepted before the rotation).
  if (sealHash !== record.signingSecretHash) {
    const newer = (seal.sealedAt ?? -Infinity) > (record.sealedAt ?? -Infinity)
    return { outcome: newer ? 'record_pending' : 'stale_destination' }
  }
  return {
    id: seal.id,
    accountId: record.accountId,
    policyId: record.policyId,
    alertType: record.alertType,
    callbackUrl: seal.callbackUrl,
    signingSecret: seal.signingSecret
  }
}
