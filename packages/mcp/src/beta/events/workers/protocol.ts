import type { EventOccurrence, WebhookUnsubscribeReason } from '../event.js'
import type {
  CallbackErrorReason,
  RuntimeStreamTermination,
  SealedSecret,
  WebhookDeliveryStatus
} from '../runtime.js'
import type {
  WorkersEventDeliveryMessage,
  WorkersGapDeliveryMessage,
  WorkersTerminatedDeliveryMessage
} from './types.js'

const utf8Encoder = new TextEncoder()

export type HubMatchCanonicalArgs = (canonicalArgs: string, occurrence: EventOccurrence) => boolean

export type HubUnsubscribeHook = (input: {
  readonly subscriptionId: string
  readonly event: string
  readonly args: unknown
  readonly reason: WebhookUnsubscribeReason
}) => void | Promise<void>

// Private Queue metadata: never sent to the webhook receiver.
export interface HubGapJob extends WorkersGapDeliveryMessage {
  readonly generation: string
}

export interface ScopedHubHooks {
  readonly matchCanonicalArgs?: HubMatchCanonicalArgs
  readonly onUnsubscribe?: HubUnsubscribeHook
}

// oxlint-disable-next-line quality/no-unknown-returns -- The caller owns the schema and validates or ignores this opaque value.
export function parseCanonicalArgs(canonicalArgs: string): unknown {
  try {
    return JSON.parse(canonicalArgs)
  } catch {
    // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
    return {}
  }
}

export function isExpiredByMaxAge(record: HubJournalRecord, floorMs: number | undefined): boolean {
  if (floorMs === undefined) {
    return false
  }
  const parsed = Date.parse(record.occurrence.timestamp)
  return (Number.isNaN(parsed) ? record.recordedAtMs : parsed) < floorMs
}

export function filterReplayRecords(input: {
  readonly records: ReadonlyArray<HubJournalRecord>
  readonly startSeq: number
  readonly headSeq: number
  readonly initialTruncated: boolean
  readonly currentMs: number
  readonly maxAgeMs?: number
  readonly matches?: (record: HubJournalRecord) => boolean
  readonly onMatchError?: (error: unknown) => void
}): {
  readonly records: Array<HubJournalRecord>
  readonly truncated: boolean
  readonly watermarkSeq: number
} {
  const floorMs = input.maxAgeMs !== undefined ? input.currentMs - input.maxAgeMs : undefined
  const records: Array<HubJournalRecord> = []
  let truncated = input.initialTruncated
  let skippedMaxSeq = input.startSeq

  for (const record of input.records) {
    if (input.matches) {
      let matched: boolean
      try {
        matched = input.matches(record)
      } catch (error) {
        input.onMatchError?.(error)
        continue
      }
      if (!matched) {
        continue
      }
    }
    if (isExpiredByMaxAge(record, floorMs)) {
      truncated = true
      if (records.length === 0 && record.seq > skippedMaxSeq) {
        skippedMaxSeq = record.seq
      }
      continue
    }
    records.push(record)
  }

  // oxlint-disable-next-line quality/no-known-value-widening -- The RPC contract fixes the return shape across success and fallback paths.
  return {
    records,
    truncated,
    watermarkSeq: records.length > 0 ? Math.max(input.startSeq, skippedMaxSeq) : input.headSeq
  }
}

export interface HubPolicyConfig {
  readonly maxJournalSize: number
  readonly retentionMs?: number
}

export interface ExpiredSubscriptionRef {
  readonly subscriptionId: string
  readonly event: string
  readonly serverName: string
  readonly canonicalArgs: string
}

export interface HubJournalRecord {
  readonly seq: number
  readonly recordedAtMs: number
  readonly occurrence: EventOccurrence
  readonly subscriptionId?: string
}

export interface HubStreamRequest {
  readonly event: string
  readonly cursor: string | null
  readonly heartbeatMs?: number
  readonly principal?: string
  readonly authStartedAtMs?: number
  readonly canonicalArgs?: string
  readonly serverName?: string
  readonly currentMs: number
  readonly config: HubPolicyConfig
}

export type HubStreamFrame =
  | {
      readonly type: 'init'
      readonly epoch: string
      readonly headSeq: number
      readonly startSeq: number
      readonly truncated: boolean
      readonly heartbeatMs: number
      readonly replay: ReadonlyArray<HubJournalRecord>
      readonly gapJobs?: ReadonlyArray<HubGapJob>
    }
  | {
      readonly type: 'event'
      readonly seq: number
      readonly occurrence: EventOccurrence
      readonly cursor: string
    }
  | {
      readonly type: 'advance'
      readonly seq: number
    }
  | {
      readonly type: 'terminated'
      readonly termination: RuntimeStreamTermination
    }

export interface HubRpcMap {
  readonly '/publish': {
    readonly req: {
      readonly occurrence: EventOccurrence
      readonly subscriptionId?: string
      readonly currentMs: number
      readonly config?: HubPolicyConfig
    }
    readonly res: {
      readonly eventId: string
      readonly seq: number
      readonly cursor: string
      readonly deduplicated: boolean
      readonly eventJobs: ReadonlyArray<WorkersEventDeliveryMessage>
      readonly gapJobs: ReadonlyArray<HubGapJob>
      readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
    }
  }
  readonly '/poll': {
    readonly req: {
      readonly event: string
      readonly cursor: string | null
      readonly maxAgeMs?: number
      readonly maxEvents?: number
      readonly canonicalArgs?: string
      readonly serverName?: string
      readonly rawEntries?: boolean
      readonly afterSeq?: number
      readonly currentMs: number
      readonly config: HubPolicyConfig
    }
    readonly res: {
      readonly epoch: string
      readonly headSeq: number
      readonly events: ReadonlyArray<EventOccurrence>
      readonly rawEntries?: ReadonlyArray<HubJournalRecord>
      readonly filteredInHub?: boolean
      readonly cursor: string | null
      readonly truncated: boolean
      readonly hasMore: boolean
      readonly nextPollMs: number
      readonly gapJobs: ReadonlyArray<HubGapJob>
    }
  }
  readonly '/has-active-subscription': {
    readonly req: {
      readonly reserve?: boolean
      readonly subscriptionId: string
      readonly principal: string
      readonly event: string
      readonly currentMs: number
    }
    readonly res: {
      readonly active: boolean
      readonly reservation?: string
      readonly operationId?: string
      readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
    }
  }
  readonly '/verification-check': {
    readonly req: {
      readonly reservation?: string
      readonly expectedOperationId?: string
      readonly subscriptionId: string
      readonly principal: string
      readonly event: string
      readonly canonicalArgs: string
      readonly canonicalUrl: string
      readonly currentMs: number
    }
    readonly res: {
      readonly status: 'cached' | 'verify' | 'throttled' | 'stale'
      readonly wasActiveBefore: boolean
      readonly operationId?: string
      readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
    }
  }
  readonly '/verification-record': {
    readonly req: {
      readonly principal: string
      readonly canonicalUrl: string
      readonly currentMs: number
    }
    readonly res: { readonly ok: true }
  }
  readonly '/subscribe-activate': {
    readonly req: {
      readonly subscriptionId: string
      readonly operationId: string
      readonly principal: string
      readonly event: string
      readonly serverName: string
      readonly canonicalArgs: string
      readonly url: string
      readonly sealedSecret: SealedSecret
      readonly cursor: string | null
      readonly maxAgeMs?: number
      readonly expiresAtMs: number | null
      readonly currentMs: number
      readonly config: HubPolicyConfig
    }
    readonly res:
      | {
          readonly cancelled: true
          readonly stillActive: boolean
          readonly supersededByPending?: true
          readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
        }
      | {
          readonly cancelled?: false
          readonly id: string
          readonly cursor: string
          readonly truncated: boolean
          readonly refreshed: boolean
          readonly deliveryStatus?: WebhookDeliveryStatus
          readonly replayJobs: ReadonlyArray<WorkersEventDeliveryMessage>
          readonly gapJobs: ReadonlyArray<HubGapJob>
          readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
        }
  }
  readonly '/unsubscribe': {
    readonly req: {
      readonly subscriptionId: string
      readonly principal: string
      readonly event: string
      readonly canonicalArgs: string
      readonly url: string
      readonly currentMs: number
    }
    readonly res: {
      readonly removed: boolean
      readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
    }
  }
  readonly '/rollback-subscribe': {
    readonly req: {
      readonly subscriptionId: string
      readonly operationId: string
    }
    readonly res: { readonly rolledBack: boolean }
  }
  readonly '/revoke': {
    readonly req: {
      readonly principal: string
      readonly event?: string
      readonly reason?: string
      readonly currentMs: number
    }
    readonly res: {
      readonly revokedCount: number
      readonly terminatedJobs: ReadonlyArray<WorkersTerminatedDeliveryMessage>
      readonly unsubscribed: ReadonlyArray<ExpiredSubscriptionRef>
      readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
    }
  }
  readonly '/delivery-prepare': {
    readonly req: {
      readonly subscriptionId: string
      readonly event: string
      readonly eventSeq: number
      readonly webhookId: string
      readonly currentMs: number
    }
    readonly res:
      | { readonly deliver: false; readonly expired: ReadonlyArray<ExpiredSubscriptionRef> }
      | {
          readonly deliver: true
          readonly url: string
          readonly sealedSecret: SealedSecret
          readonly payloadCursor: string
          readonly occurrence: EventOccurrence
          readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
        }
  }
  readonly '/delivery-outcome': {
    readonly req: {
      readonly subscriptionId: string
      readonly eventSeq?: number
      readonly generation?: string
      readonly webhookId: string
      readonly outcome: 'ok' | 'fail' | 'retry' | 'decrypt_error'
      readonly reason?: CallbackErrorReason
      readonly exhausted?: boolean
      readonly atMs: number
    }
    readonly res: { readonly ok: true; readonly gap?: HubGapJob }
  }
  readonly '/control-prepare': {
    readonly req: {
      readonly generation: string
      readonly subscriptionId: string
      readonly event: string
      readonly currentMs: number
    }
    readonly res:
      | { readonly deliver: false; readonly expired: ReadonlyArray<ExpiredSubscriptionRef> }
      | {
          readonly deliver: true
          readonly url: string
          readonly sealedSecret: SealedSecret
          readonly latestCursor: string
          readonly expired: ReadonlyArray<ExpiredSubscriptionRef>
        }
  }
}

export function encodeSseFrame(frame: HubStreamFrame): Uint8Array {
  return utf8Encoder.encode(`data: ${JSON.stringify(frame)}\n\n`)
}
