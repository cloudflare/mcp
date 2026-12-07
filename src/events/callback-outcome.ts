/**
 * What became of one request ANS made to `/events/ans/{id}`, and the status
 * this server answered it with. One table decides the status, so an outcome
 * and its status can't disagree.
 */
const OUTCOME_STATUS = {
  method_not_allowed: 405,
  unknown_path: 404,
  unauthorized: 401,
  no_subscription: 204,
  expired: 204,
  stale_destination: 204,
  invalid_payload: 400,
  too_large: 413,
  mismatch: 403,
  missing_event_id: 503,
  delivered: 204,
  dropped: 204,
  subscriber_error: 503,
  unreachable: 503
} as const

type OutcomeName = keyof typeof OUTCOME_STATUS

/** The alert field that differs from the subscription's, for a `mismatch`. */
export type MismatchField = 'account_id' | 'policy_id' | 'alert_type'

/** Why the subscriber could not be reached, for an `unreachable`. */
export type TransportFailureReason = 'timeout' | 'connection_refused' | 'tls_error'

/** What the subscriber's endpoint did, for the outcomes that called it. */
export interface SubscriberAttempt {
  /** The subscriber's HTTP status, 0 when it never answered. */
  readonly subscriberStatus?: number
  /** Milliseconds the subscriber fetch took. */
  readonly latencyMs?: number
}

export type CallbackOutcome =
  | { readonly outcome: 'mismatch'; readonly detail: MismatchField }
  | { readonly outcome: 'unreachable'; readonly detail: TransportFailureReason }
  | { readonly outcome: Exclude<OutcomeName, 'mismatch' | 'unreachable'>; readonly detail?: never }

/** A callback's outcome with what the subscriber answered, when it was called. */
export type CallbackResult = CallbackOutcome & SubscriberAttempt

/** The HTTP status this server answers ANS with for an outcome. */
export function callbackStatus(result: CallbackOutcome): number {
  return OUTCOME_STATUS[result.outcome]
}
