/**
 * Beta MCP Events API (`io.modelcontextprotocol/events`).
 *
 * @beta Both the MCP Events wire spec (`modelcontextprotocol/ext-events`) and
 * this TypeScript API are Beta and may change with breaking updates.
 * @module
 */

export { eventsOf } from './context.js'
export { event } from './event.js'
export type {
  DirectPollDelivery,
  DirectPollDeliveryOptions,
  DirectPollHandler,
  DirectPollOccurrence,
  DirectPollRequest,
  DirectPollResult,
  DirectPullEventSpec,
  DirectPushDelivery,
  DirectPushDeliveryOptions,
  DirectPushEventItem,
  DirectPushHandler,
  DirectPushItem,
  DirectPushProgressItem,
  DirectPushRequest,
  DirectPushResult,
  EventAuthorizeResult,
  EventDeliveryMode,
  EventMatchInput,
  EventMatcher,
  EventOccurrence,
  EventSpec,
  InferInput,
  InferOutput,
  MatchedEvent,
  PollAuthorizeInput,
  PollAuthorizer,
  PublishDeliveryOptions,
  PublishEventSpec,
  PublishOccurrence,
  PublishOptions,
  PublishPollDelivery,
  PublishPollDeliveryOptions,
  PublishResult,
  PushAuthorizeInput,
  PushAuthorizeResult,
  PushAuthorizer,
  PushDelivery,
  PushDeliveryOptions,
  WebhookAuthorizeInput,
  WebhookAuthorizeResult,
  WebhookAuthorizer,
  WebhookDelivery,
  WebhookDeliveryOptions,
  WebhookUnsubscribeReason
} from './event.js'
export { createEventsExtension } from './extension.js'
export type {
  CreateEventsExtensionOptions,
  EventCallInfo,
  EventCallObserver,
  EventsExtension,
  EventsExtensionRequestOptions
} from './extension.js'
export { EVENTS_EXTENSION_ID, EventError, EventErrorCode } from './runtime.js'
export type { EventErrorKind } from './runtime.js'
export type { EventRuntime, RevokeOptions, RevokeResult, ServerEvents } from './runtime.js'
export { DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES } from './shared.js'
