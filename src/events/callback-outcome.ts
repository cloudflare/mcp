/**
 * What became of one request ANS made to `/events/ans/{id}`, and the status
 * this server answered it with.
 */
const OUTCOME_STATUS = {
  method_not_allowed: 405,
  unknown_path: 404,
  unauthorized: 401,
  no_subscription: 204,
  expired: 204,
  stale_destination: 204,
  destination_check: 204,
  record_pending: 503,
  invalid_payload: 400,
  too_large: 413,
  mismatch: 403,
  missing_event_id: 204,
  delivered: 204,
  dropped: 204,
  subscriber_error: 503,
  unreachable: 503
} as const

type OutcomeName = keyof typeof OUTCOME_STATUS

export type MismatchField = 'account_id' | 'policy_id' | 'alert_type'

export type TransportFailureReason = 'timeout' | 'connection_refused' | 'tls_error'

type SubscriberAnswered = 'delivered' | 'dropped' | 'subscriber_error'

export type CallbackResult =
  | {
      readonly outcome: 'mismatch'
      readonly detail: MismatchField
      readonly subscriberStatus?: never
      readonly latencyMs?: never
    }
  | {
      readonly outcome: 'unreachable'
      readonly detail: TransportFailureReason | 'other'
      readonly subscriberStatus?: never
      readonly latencyMs: number
    }
  | {
      readonly outcome: SubscriberAnswered
      readonly detail?: never
      readonly subscriberStatus: number
      readonly latencyMs: number
    }
  | {
      readonly outcome: Exclude<OutcomeName, 'mismatch' | 'unreachable' | SubscriberAnswered>
      readonly detail?: never
      readonly subscriberStatus?: never
      readonly latencyMs?: never
    }

export function callbackStatus(result: CallbackResult): number {
  return OUTCOME_STATUS[result.outcome]
}
