// Keep fixture factories in the test that defines their inputs.
/* oxlint-disable unicorn/consistent-function-scoping */
// These protocol fixtures read heterogeneous JSON-RPC envelopes and deliberately
// submit invalid values. Assertions check the wire shape for each scenario.
/* oxlint-disable quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion */
// @ts-expect-error The public Events entrypoint must not export RuntimeBoundEvent.
import type { RuntimeBoundEvent as NoRuntimeBoundEvent } from '../../src/beta/events/index.js'
import { describe, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import type { ServerExtension, StandardSchemaWithJSON } from '@modelcontextprotocol/server'
import { createContext, createServer } from '../../src/index.js'
import type { HandleContext } from '../../src/index.js'
import {
  DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES,
  createEventsExtension,
  defineEvent,
  eventsOf
} from '../../src/beta/events/index.js'
import type {
  DirectPollOccurrence,
  DirectPollResult,
  DirectPullEventSpec,
  EventAuthorizeResult,
  EventCallInfo,
  EventCallObserver,
  EventOccurrence,
  PollAuthorizeInput,
  PublishEventSpec,
  PublishOccurrence,
  PushAuthorizeInput,
  PushAuthorizeResult,
  PushAuthorizer,
  PushDelivery,
  PushDeliveryOptions,
  ServerEvents,
  WebhookAuthorizeAction,
  WebhookAuthorizeInput,
  WebhookAuthorizeResult,
  WebhookAuthorizer,
  WebhookDelivery,
  WebhookDeliveryOptions,
  WebhookUnsubscribeReason
} from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { createEventHub, workersEventRuntime } from '../../src/beta/events/workers/index.js'
import { workersSecretCipher } from '../../src/beta/events/workers/cipher.js'
import { workersPublicEgress } from '../../src/beta/events/workers/egress.js'
import type { EventRuntime } from '../../src/beta/events/index.js'
import type {
  RuntimeStreamInput,
  SecretCipher,
  WebhookEgress
} from '../../src/beta/events/runtime.js'
import type {
  CallbackErrorReason,
  CreateEventHubOptions,
  WebhookDeliveryInfo,
  WorkersEventRuntime,
  WorkersEventRuntimeOptions,
  WorkersQueueMessage
} from '../../src/beta/events/workers/index.js'
import type {
  WorkersDurableObjectNamespace,
  WorkersDurableObjectState,
  WorkersEventDeliveryMessage,
  WorkersMessageBatch,
  WorkersQueue,
  WorkersTerminatedDeliveryMessage
} from '../../src/beta/events/workers/types.js'

describe('MCP Events Beta — compile-time type guardrails', () => {
  it('infers Standard Schema InferInput on publish and InferOutput on matches and delivery.poll.authorize', () => {
    const inputSchema = z.object({
      orderId: z.string(),
      minPriority: z.coerce.number().default(1)
    })
    const payloadSchema = z.object({
      orderId: z.string(),
      status: z.enum(['placed', 'paid']),
      priority: z.number().default(1)
    })

    const OrderUpdated = defineEvent({
      name: 'order.updated',
      inputSchema,
      payloadSchema,
      matches: ({ args, event }) => {
        expectTypeOf(args).toEqualTypeOf<{ orderId: string; minPriority: number }>()
        expectTypeOf(event.data).toEqualTypeOf<{
          orderId: string
          status: 'placed' | 'paid'
          priority: number
        }>()
        return args.orderId === event.data.orderId && event.data.priority >= args.minPriority
      },
      delivery: {
        poll: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ orderId: string; minPriority: number }>()
            return true
          }
        }
      }
    })

    expectTypeOf(OrderUpdated).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const server = createServer({ name: 't', version: '1', events: [OrderUpdated] })

    // publish accepts InferInput: defaulted `priority` may be omitted!
    const validPublish = () =>
      server.events.publish(OrderUpdated, {
        eventId: 'order_1:v1',
        data: { orderId: 'order_1', status: 'paid' }
      })
    expectTypeOf(validPublish).toBeFunction()

    // publish rejects invalid enum / missing required field
    const invalidPublish = () => {
      void server.events.publish(OrderUpdated, {
        // @ts-expect-error status must be 'placed' | 'paid'
        data: { orderId: 'order_1', status: 'shipped' }
      })
    }
    expectTypeOf(invalidPublish).toBeFunction()

    // Top-level authorize is rejected on defineEvent
    const rejectTopLevelAuthorize = () =>
      defineEvent({
        name: 'bad.top.auth',
        payloadSchema,
        // @ts-expect-error top-level authorize is not supported; configure authorize on delivery.poll
        authorize: () => true,
        delivery: { poll: true }
      })
    expectTypeOf(rejectTopLevelAuthorize).toBeFunction()

    // EventAuthorizeResult allows { allow: true }, { allow: false, reason? }, boolean — rejects maxTtlMs & reason on allow: true
    const okAllow: EventAuthorizeResult = { allow: true }
    const okDeny: EventAuthorizeResult = { allow: false, reason: 'Denied' }
    expectTypeOf(okAllow).toExtend<EventAuthorizeResult>()
    expectTypeOf(okDeny).toExtend<EventAuthorizeResult>()

    const rejectMaxTtl: EventAuthorizeResult = {
      allow: true,
      // @ts-expect-error maxTtlMs is not allowed on poll EventAuthorizeResult
      maxTtlMs: 60_000
    }
    const rejectAllowWithReason: EventAuthorizeResult = {
      allow: true,
      // @ts-expect-error reason is only allowed when allow is false
      reason: 'cannot explain allow'
    }
    expectTypeOf(rejectMaxTtl).toExtend<EventAuthorizeResult>()
    expectTypeOf(rejectAllowWithReason).toExtend<EventAuthorizeResult>()
  })

  it('infers plain JSON Schema outputs as Record<string, unknown> and accepts objects / TypeScript interfaces on publish and direct-pull', () => {
    interface OrderPayload {
      orderId: string
      status: 'placed' | 'paid'
    }

    interface OrderFilterArgs {
      orderId: string
    }

    const JsonEvent = defineEvent({
      name: 'json.event',
      inputSchema: { type: 'object', properties: { topic: { type: 'string' } } },
      payloadSchema: {
        type: 'object',
        properties: { topic: { type: 'string' }, count: { type: 'number' } }
      },
      matches: ({ args, event }) => {
        expectTypeOf(args).toEqualTypeOf<Record<string, unknown>>()
        expectTypeOf(event.data).toEqualTypeOf<Record<string, unknown>>()
        return args.topic === event.data.topic
      },
      delivery: { poll: true }
    })

    const server = createServer({ name: 't', version: '1', events: [JsonEvent] })
    const ok = () => server.events.publish(JsonEvent, { data: { topic: 'news', count: 3 } })
    expectTypeOf(ok).toBeFunction()

    // TypeScript `interface` without an index signature works cleanly with plain JSON Schema publish & direct-pull
    const orderPayload: OrderPayload = { orderId: 'ord_1', status: 'paid' }
    const okInterfacePublish = () => server.events.publish(JsonEvent, { data: orderPayload })
    expectTypeOf(okInterfacePublish).toBeFunction()

    const DirectJsonOrder = defineEvent({
      name: 'order.direct.json',
      payloadSchema: {
        type: 'object',
        properties: { orderId: { type: 'string' }, status: { type: 'string' } }
      },
      delivery: {
        poll: async () => ({
          events: [{ eventId: '1', data: orderPayload }],
          cursor: null
        })
      }
    })
    expectTypeOf(DirectJsonOrder).toExtend<DirectPullEventSpec>()

    // TypeScript `interface` works cleanly with a Standard Schema typed to an interface as well
    const interfaceStandardSchema = {} as StandardSchemaWithJSON<OrderPayload, OrderPayload>
    const InterfaceStandardEvent = defineEvent({
      name: 'order.interface.std',
      payloadSchema: interfaceStandardSchema,
      delivery: { poll: true }
    })
    const stdServer = createServer({ name: 't', version: '1', events: [InterfaceStandardEvent] })
    const okInterfaceStdPublish = () =>
      stdServer.events.publish(InterfaceStandardEvent, { data: orderPayload })
    expectTypeOf(okInterfaceStdPublish).toBeFunction()

    // Generic event containers accept `interface` payloads and assign cleanly to default-parameterized types
    const occ: EventOccurrence<OrderPayload> = {
      eventId: 'e1',
      name: 'order.updated',
      timestamp: '2026-12-08T00:00:00.000Z',
      data: orderPayload
    }
    const baseOcc: EventOccurrence = occ
    const pubOcc: PublishOccurrence<OrderPayload> = { data: orderPayload }
    const basePubOcc: PublishOccurrence = pubOcc
    const directOcc: DirectPollOccurrence<OrderPayload> = { data: orderPayload }
    const baseDirectOcc: DirectPollOccurrence = directOcc
    const directRes: DirectPollResult<OrderPayload> = { events: [directOcc], cursor: null }
    const baseDirectRes: DirectPollResult = directRes
    const pollAuthInput: PollAuthorizeInput<OrderFilterArgs> = { args: { orderId: 'ord_1' } }
    const basePollAuthInput: PollAuthorizeInput = pollAuthInput
    const pushAuthInput: PushAuthorizeInput<OrderFilterArgs> = { args: { orderId: 'ord_1' } }
    const basePushAuthInput: PushAuthorizeInput = pushAuthInput
    expectTypeOf(baseOcc).toEqualTypeOf<EventOccurrence>()
    expectTypeOf(basePubOcc).toEqualTypeOf<PublishOccurrence>()
    expectTypeOf(baseDirectOcc).toEqualTypeOf<DirectPollOccurrence>()
    expectTypeOf(baseDirectRes).toEqualTypeOf<DirectPollResult>()
    expectTypeOf(basePollAuthInput).toEqualTypeOf<PollAuthorizeInput>()
    expectTypeOf(basePushAuthInput).toEqualTypeOf<PushAuthorizeInput>()

    const bad = () => {
      // @ts-expect-error plain JSON Schema data must be an object, not string
      void server.events.publish(JsonEvent, { data: 'not-an-object' })
    }
    expectTypeOf(bad).toBeFunction()
  })

  it('requires matches whenever inputSchema is set on publish-fed events (and allows omitting it when inputSchema is omitted or undefined)', () => {
    // Omitted inputSchema -> matches is optional
    const noInput = defineEvent({
      name: 'ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })
    expectTypeOf(noInput).toExtend<PublishEventSpec>()

    // Explicit inputSchema: undefined -> matches is optional
    const undefinedInput = defineEvent({
      name: 'ping.undef',
      inputSchema: undefined,
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: {
        poll: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
            return true
          }
        }
      }
    })
    expectTypeOf(undefinedInput).toExtend<PublishEventSpec>()

    // Standard Schema inputSchema WITHOUT matches -> compile-time error
    const missingMatchesZod = () =>
      defineEvent({
        name: 'bad.zod',
        // @ts-expect-error matches is required when inputSchema is set on a publish-fed event
        inputSchema: z.object({ id: z.string() }),
        payloadSchema: z.object({ id: z.string() }),
        delivery: { poll: true }
      })
    expectTypeOf(missingMatchesZod).toBeFunction()

    // Standard Schema inputSchema + delivery.poll object authorize WITHOUT matches -> compile-time error
    const missingMatchesAuth = () =>
      defineEvent({
        name: 'bad.auth.matches',
        // @ts-expect-error matches is required when inputSchema is set on a publish-fed event
        inputSchema: z.object({ id: z.string() }),
        payloadSchema: z.object({ id: z.string() }),
        delivery: { poll: { authorize: () => true } }
      })
    expectTypeOf(missingMatchesAuth).toBeFunction()

    // Plain JSON Schema inputSchema WITHOUT matches -> compile-time error
    const missingMatchesJson = () =>
      defineEvent({
        name: 'bad.json',
        // @ts-expect-error matches is required when inputSchema is set on a publish-fed event
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        payloadSchema: { type: 'object', properties: { id: { type: 'string' } } },
        delivery: { poll: true }
      })
    expectTypeOf(missingMatchesJson).toBeFunction()
  })

  it('enforces pure direct-pull exclusivity with matches and rejects pure direct-pull (function or { handler, authorize }) in server.events.publish', () => {
    const RepoActivity = defineEvent({
      name: 'repo.activity',
      inputSchema: z.object({ owner: z.string(), repo: z.string() }),
      payloadSchema: z.object({ id: z.string(), actor: z.string() }),
      delivery: {
        poll: async ({ args, cursor, maxEvents }) => {
          expectTypeOf(args).toEqualTypeOf<{ owner: string; repo: string }>()
          expectTypeOf(cursor).toEqualTypeOf<string | null>()
          expectTypeOf(maxEvents).toEqualTypeOf<number | undefined>()
          return {
            events: [{ eventId: '1', data: { id: '1', actor: 'octocat' } }],
            cursor: 'c1'
          }
        }
      }
    })

    const RepoActivityWithAuth = defineEvent({
      name: 'repo.activity.auth',
      inputSchema: z.object({ owner: z.string(), repo: z.string() }),
      payloadSchema: z.object({ id: z.string(), actor: z.string() }),
      delivery: {
        poll: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ owner: string; repo: string }>()
            return true
          },
          handler: async ({ args, cursor }) => {
            expectTypeOf(args).toEqualTypeOf<{ owner: string; repo: string }>()
            expectTypeOf(cursor).toEqualTypeOf<string | null>()
            return {
              events: [{ eventId: '1', data: { id: '1', actor: 'octocat' } }],
              cursor: 'c1'
            }
          }
        }
      }
    })

    // Explicit push: false / webhook: false remains pure direct-pull
    const ExplicitFalsePull = defineEvent({
      name: 'repo.activity.false',
      inputSchema: z.object({ owner: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: async ({ args }) => {
          expectTypeOf(args).toEqualTypeOf<{ owner: string }>()
          return { events: [{ data: { id: '1' } }], cursor: null }
        },
        push: false,
        webhook: false
      }
    })
    expectTypeOf(RepoActivity).toExtend<DirectPullEventSpec>()
    expectTypeOf(RepoActivityWithAuth).toExtend<DirectPullEventSpec>()
    expectTypeOf(ExplicitFalsePull).toExtend<DirectPullEventSpec>()

    const server = createServer({
      name: 't',
      version: '1',
      events: [RepoActivity, RepoActivityWithAuth, ExplicitFalsePull]
    })

    const rejectPublishPull = () => {
      // @ts-expect-error direct-pull events cannot be passed to server.events.publish
      void server.events.publish(RepoActivity, { data: { id: '1', actor: 'octocat' } })
      // @ts-expect-error pure direct-pull events with push: false / webhook: false cannot be published
      void server.events.publish(ExplicitFalsePull, { data: { id: '1' } })
    }
    expectTypeOf(rejectPublishPull).toBeFunction()

    const rejectPublishPullObject = () => {
      // @ts-expect-error direct-pull events with { handler, authorize } cannot be passed to server.events.publish
      void server.events.publish(RepoActivityWithAuth, { data: { id: '1', actor: 'octocat' } })
    }
    expectTypeOf(rejectPublishPullObject).toBeFunction()
    const rejectPullWithMatches = () =>
      defineEvent({
        name: 'bad.pull.matches',
        // @ts-expect-error pure direct-pull events cannot specify matches
        inputSchema: z.object({ owner: z.string() }),
        payloadSchema: z.object({ id: z.string() }),
        matches: () => true,
        // @ts-expect-error pure direct-pull events cannot specify matches
        delivery: {
          poll: async () => ({ events: [], cursor: null })
        }
      })
    expectTypeOf(rejectPullWithMatches).toBeFunction()

    const rejectPullWithUndefinedPush = () =>
      defineEvent({
        name: 'bad.pull.undef.push',
        payloadSchema: z.object({ id: z.string() }),
        // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional push
        delivery: {
          poll: async () => ({ events: [], cursor: null }),
          push: undefined
        }
      })
    expectTypeOf(rejectPullWithUndefinedPush).toBeFunction()

    const rejectPullWithUndefinedWebhook = () =>
      defineEvent({
        name: 'bad.pull.undef.webhook',
        payloadSchema: z.object({ id: z.string() }),
        // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional webhook
        delivery: {
          poll: async () => ({ events: [], cursor: null }),
          webhook: undefined
        }
      })
    expectTypeOf(rejectPullWithUndefinedWebhook).toBeFunction()
  })

  it('exposes clean createEventsExtension handleRequest signatures and EventCallObserver on onCall / onEventCall', () => {
    const Ping = defineEvent({
      name: 'ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })

    const observer: EventCallObserver = (info, ctx) => {
      expectTypeOf(info).toEqualTypeOf<EventCallInfo>()
      expectTypeOf(ctx).toEqualTypeOf<HandleContext>()
    }

    const ext = createEventsExtension({ events: [Ping], onCall: observer })
    const serverWithObserver = createServer({
      name: 'obs',
      version: '1',
      events: [Ping],
      onEventCall: observer
    })
    expectTypeOf(serverWithObserver.events).toEqualTypeOf<ServerEvents>()

    const req = new Request('http://localhost/mcp', { method: 'POST' })
    const handled = ext.handleRequest(
      req,
      { context: createContext() },
      (serverExt, forwardedReq) => {
        expectTypeOf(serverExt).toEqualTypeOf<ServerExtension>()
        expectTypeOf(forwardedReq).toEqualTypeOf<Request>()
        return new Response('ok')
      }
    )
    expectTypeOf(handled).toEqualTypeOf<Promise<Response>>()

    const handledTwoArg = ext.handleRequest(req, (serverExt, forwardedReq) => {
      expectTypeOf(serverExt).toEqualTypeOf<ServerExtension>()
      expectTypeOf(forwardedReq).toEqualTypeOf<Request>()
      return Promise.resolve(new Response('ok'))
    })
    expectTypeOf(handledTwoArg).toEqualTypeOf<Promise<Response>>()

    const handledNoOpts = ext.handleRequest(req, undefined, () =>
      Promise.resolve(new Response('ok'))
    )
    expectTypeOf(handledNoOpts).toEqualTypeOf<Promise<Response>>()

    const rejectUndefinedContextValues = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional context
      ext.handleRequest(req, { context: undefined }, () => new Response('ok'))
    expectTypeOf(rejectUndefinedContextValues).toBeFunction()

    const rejectRemovedHelpers = () => {
      // @ts-expect-error .extension was removed in favor of handleRequest
      void ext.extension
      // @ts-expect-error .forRequest was removed in favor of handleRequest
      void ext.forRequest
    }
    expectTypeOf(rejectRemovedHelpers).toBeFunction()
  })

  it('respects exactOptionalPropertyTypes for omitted vs undefined optional fields', () => {
    const Ping = defineEvent({
      name: 'ping',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { poll: true }
    })

    const server = createServer({ name: 't', version: '1', events: [Ping] })

    // Omitted optional fields pass
    const ok1 = () => server.events.publish(Ping, { data: { ok: true } })
    const ok2 = () => memoryEventRuntime({})
    expectTypeOf(ok1).toBeFunction()
    expectTypeOf(ok2).toBeFunction()

    // Explicit undefined on optional string/number fields fails under exactOptionalPropertyTypes
    const badTitle = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional title?: string
      defineEvent({
        name: 'bad.title',
        title: undefined,
        payloadSchema: z.object({ ok: z.boolean() }),
        delivery: { poll: true }
      })
    expectTypeOf(badTitle).toBeFunction()

    const badSubId = () =>
      server.events.publish(
        Ping,
        { data: { ok: true } },
        // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional subscriptionId?: string
        { subscriptionId: undefined }
      )
    expectTypeOf(badSubId).toBeFunction()

    const badRuntimeOption = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxJournalSize?: number
      memoryEventRuntime({ maxJournalSize: undefined })
    expectTypeOf(badRuntimeOption).toBeFunction()

    const badRetentionOption = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional retentionMs?: number
      memoryEventRuntime({ retentionMs: undefined })
    expectTypeOf(badRetentionOption).toBeFunction()

    const badMaxPayloadOption = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxPayloadBytes?: number
      memoryEventRuntime({ maxPayloadBytes: undefined })
    expectTypeOf(badMaxPayloadOption).toBeFunction()

    const badMaxRetryOption = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxRetryAttempts?: number
      memoryEventRuntime({ maxRetryAttempts: undefined })
    expectTypeOf(badMaxRetryOption).toBeFunction()

    const badServerNameOption = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional serverName?: string
      memoryEventRuntime({ serverName: undefined })
    expectTypeOf(badServerNameOption).toBeFunction()

    const badNowOption = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional now?: () => number
      memoryEventRuntime({ now: undefined })
    expectTypeOf(badNowOption).toBeFunction()

    const rejectRemovedTuningKnobs = () => {
      // @ts-expect-error defaultHeartbeatMs is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ defaultHeartbeatMs: 5000 })
      // @ts-expect-error defaultNextPollMs is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ defaultNextPollMs: 5000 })
      // @ts-expect-error defaultMaxEvents is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ defaultMaxEvents: 50 })
      // @ts-expect-error deliveryTimeoutMs is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ deliveryTimeoutMs: 1000 })
      // @ts-expect-error retryBaseDelayMs is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ retryBaseDelayMs: 500 })
      // @ts-expect-error verificationCacheTtlMs is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ verificationCacheTtlMs: 60_000 })
      // @ts-expect-error verificationThrottle is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ verificationThrottle: { maxAttempts: 5, windowMs: 60_000 } })
      // @ts-expect-error secretCipher is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ secretCipher: {} })
      // @ts-expect-error egress is not a public MemoryEventRuntimeOptions knob
      memoryEventRuntime({ egress: {} })
    }
    expectTypeOf(rejectRemovedTuningKnobs).toBeFunction()

    const badUndefinedPush = () =>
      defineEvent({
        name: 'bad.push.undef',
        payloadSchema: z.object({ ok: z.boolean() }),
        // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional push?: boolean
        delivery: { poll: true, push: undefined }
      })
    expectTypeOf(badUndefinedPush).toBeFunction()

    const badUndefinedPoll = () =>
      defineEvent({
        name: 'bad.poll.undef',
        payloadSchema: z.object({ ok: z.boolean() }),
        // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional poll?: boolean
        delivery: { poll: undefined, push: true }
      })
    expectTypeOf(badUndefinedPoll).toBeFunction()
  })

  it('supports push-only and poll+push delivery while rejecting empty delivery', () => {
    const pushOnly = defineEvent({
      name: 'push.only',
      payloadSchema: z.object({ id: z.string() }),
      delivery: { push: true }
    })
    expectTypeOf(pushOnly).toExtend<PublishEventSpec>()

    const pollAndPush = defineEvent({
      name: 'poll.and.push',
      inputSchema: z.object({ id: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      matches: ({ args, event }) => args.id === event.data.id,
      delivery: { poll: true, push: true }
    })
    expectTypeOf(pollAndPush).toExtend<PublishEventSpec>()

    const server = createServer({ name: 't', version: '1', events: [pushOnly, pollAndPush] })
    const validPublish = () => server.events.publish(pushOnly, { data: { id: '1' } })
    expectTypeOf(validPublish).toBeFunction()

    const rejectEmptyDelivery = () =>
      defineEvent({
        name: 'bad.empty.delivery',
        payloadSchema: z.object({ id: z.string() }),
        // @ts-expect-error at least one delivery mode must be enabled
        delivery: {}
      })
    expectTypeOf(rejectEmptyDelivery).toBeFunction()

    const rejectAllFalseDelivery = () =>
      defineEvent({
        name: 'bad.false.delivery',
        payloadSchema: z.object({ id: z.string() }),
        // @ts-expect-error at least one delivery mode must be true
        delivery: { poll: false, push: false }
      })
    expectTypeOf(rejectAllFalseDelivery).toBeFunction()

    // Per-delivery push authorization infers validated inputSchema output and supports maxDurationMs / expiresAtMs
    const pushAuth: PushAuthorizer<{ id: string }> = ({ args }) => {
      expectTypeOf(args).toEqualTypeOf<{ id: string }>()
      return { allow: true, maxDurationMs: 60_000, expiresAtMs: Date.now() + 60_000 }
    }
    const pushOpts: PushDeliveryOptions<{ id: string }> = { authorize: pushAuth }
    const pushDelivery: PushDelivery<{ id: string }> = pushOpts
    expectTypeOf(pushDelivery).toExtend<PushDelivery<{ id: string }>>()

    const okPushAllow: PushAuthorizeResult = { allow: true, maxDurationMs: 5000 }
    const okPushExpiry: PushAuthorizeResult = { allow: true, expiresAtMs: 1_800_000_000_000 }
    const okPushDeny: PushAuthorizeResult = { allow: false, reason: 'expired' }
    expectTypeOf(okPushAllow).toExtend<PushAuthorizeResult>()
    expectTypeOf(okPushExpiry).toExtend<PushAuthorizeResult>()
    expectTypeOf(okPushDeny).toExtend<PushAuthorizeResult>()

    const rejectPushDenyWithDuration: PushAuthorizeResult = {
      allow: false,
      // @ts-expect-error maxDurationMs is not allowed when allow is false
      maxDurationMs: 5000
    }
    const rejectPushDenyWithExpiry: PushAuthorizeResult = {
      allow: false,
      // @ts-expect-error expiresAtMs is not allowed when allow is false
      expiresAtMs: 1_800_000_000_000
    }
    const rejectPushAllowWithReason: PushAuthorizeResult = {
      allow: true,
      // @ts-expect-error reason is only allowed when allow is false
      reason: 'nope'
    }
    expectTypeOf(rejectPushDenyWithDuration).toExtend<PushAuthorizeResult>()
    expectTypeOf(rejectPushDenyWithExpiry).toExtend<PushAuthorizeResult>()
    expectTypeOf(rejectPushAllowWithReason).toExtend<PushAuthorizeResult>()

    const pushWithAuth = defineEvent({
      name: 'push.with.auth',
      inputSchema: z.object({ id: z.string(), minLevel: z.coerce.number().default(1) }),
      payloadSchema: z.object({ id: z.string() }),
      matches: ({ args, event }) => args.id === event.data.id,
      delivery: {
        poll: false,
        push: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ id: string; minLevel: number }>()
            return true
          }
        }
      }
    })
    expectTypeOf(pushWithAuth).toExtend<PublishEventSpec>()

    const pollAndPushAuth = defineEvent({
      name: 'poll.push.auth',
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
            return true
          }
        },
        push: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
            return { allow: false, reason: 'nope' }
          }
        }
      }
    })
    expectTypeOf(pollAndPushAuth).toExtend<PublishEventSpec>()

    const typedPollAndPushAuth = defineEvent({
      name: 'poll.push.typed.auth',
      inputSchema: z.object({ topic: z.string(), level: z.coerce.number().default(1) }),
      payloadSchema: z.object({ topic: z.string(), body: z.string() }),
      matches: ({ args, event }) => {
        expectTypeOf(args).toEqualTypeOf<{ topic: string; level: number }>()
        expectTypeOf(event.data).toEqualTypeOf<{ topic: string; body: string }>()
        return args.topic === event.data.topic
      },
      delivery: {
        poll: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ topic: string; level: number }>()
            return true
          }
        },
        push: {
          authorize: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ topic: string; level: number }>()
            return { allow: true }
          }
        }
      }
    })
    expectTypeOf(typedPollAndPushAuth).toExtend<PublishEventSpec>()

    const rejectPushMissingMatches = () =>
      defineEvent({
        name: 'bad.push.matches',
        // @ts-expect-error matches is required when inputSchema is set on a publish-fed event
        inputSchema: z.object({ id: z.string() }),
        payloadSchema: z.object({ id: z.string() }),
        delivery: { push: { authorize: () => true } }
      })
    expectTypeOf(rejectPushMissingMatches).toBeFunction()

    const rejectTopLevelAuthOnPush = () =>
      defineEvent({
        name: 'bad.push.top.auth',
        payloadSchema: z.object({ id: z.string() }),
        // @ts-expect-error top-level authorize is not supported; configure authorize on delivery.push
        authorize: () => true,
        delivery: { push: true }
      })
    expectTypeOf(rejectTopLevelAuthOnPush).toBeFunction()

    const hybridPullWithPushOptions = defineEvent({
      name: 'hybrid.pull.push.opts',
      payloadSchema: z.object({ id: z.string() }),
      delivery: {
        poll: async () => ({ events: [], cursor: null }),
        push: { authorize: () => true }
      }
    })
    expectTypeOf(hybridPullWithPushOptions).toExtend<PublishEventSpec>()
  })

  it('supports webhook: true and typed WebhookDeliveryOptions while preserving exactOptionalPropertyTypes', () => {
    const inputSchema = z.object({
      accountId: z.string(),
      threshold: z.coerce.number().default(10)
    })
    const payloadSchema = z.object({
      accountId: z.string(),
      value: z.number()
    })

    const webhookOnlyBool = defineEvent({
      name: 'webhook.bool',
      payloadSchema,
      delivery: { webhook: true }
    })
    expectTypeOf(webhookOnlyBool).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const webhookWithHooks = defineEvent({
      name: 'webhook.hooks',
      inputSchema,
      payloadSchema,
      matches: ({ args, event }) =>
        args.accountId === event.data.accountId && event.data.value >= args.threshold,
      delivery: {
        poll: true,
        push: true,
        webhook: {
          maxTtlMs: 3_600_000,
          defaultTtlMs: 1_800_000,
          onSubscribe: ({ subscriptionId, args, isRefresh }, ctx) => {
            expectTypeOf(subscriptionId).toEqualTypeOf<string>()
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; threshold: number }>()
            expectTypeOf(isRefresh).toEqualTypeOf<boolean>()
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
            expectTypeOf(eventsOf(ctx)).toEqualTypeOf<ServerEvents>()
          },
          onUnsubscribe: ({ subscriptionId, event, args, reason }, ctx) => {
            expectTypeOf(subscriptionId).toEqualTypeOf<string>()
            expectTypeOf(event).toEqualTypeOf<string>()
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; threshold: number }>()
            expectTypeOf(reason).toEqualTypeOf<WebhookUnsubscribeReason>()
            expectTypeOf(reason).toEqualTypeOf<'unsubscribe' | 'expired' | 'revoked'>()
            expectTypeOf(ctx).toEqualTypeOf<HandleContext | undefined>()
          }
        }
      }
    })
    expectTypeOf(webhookWithHooks).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const webhookNoInput = defineEvent({
      name: 'webhook.noinput',
      payloadSchema,
      delivery: {
        webhook: {
          maxTtlMs: null,
          authorize: ({ args, action }, ctx) => {
            expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
            expectTypeOf(action).toEqualTypeOf<WebhookAuthorizeAction>()
            expectTypeOf(action).toEqualTypeOf<'subscribe' | 'refresh' | 'unsubscribe'>()
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
            if (action === 'subscribe') {
              return { allow: false, reason: 'Subscriptions disabled' }
            }
            return { allow: true, maxTtlMs: 60_000 }
          },
          onSubscribe: ({ args, isRefresh }) => {
            expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
            expectTypeOf(isRefresh).toEqualTypeOf<boolean>()
          },
          onUnsubscribe: ({ args, reason }) => {
            expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
            expectTypeOf(reason).toEqualTypeOf<'unsubscribe' | 'expired' | 'revoked'>()
          }
        }
      }
    })
    expectTypeOf(webhookNoInput).toExtend<PublishEventSpec<typeof payloadSchema>>()

    // Named webhook authorization helper types are exported and accept TS interfaces without index signatures.
    interface WebhookFilter {
      accountId: string
    }
    const namedWebhookAuth: WebhookAuthorizer<WebhookFilter> = (
      input: WebhookAuthorizeInput<WebhookFilter>
    ): WebhookAuthorizeResult => {
      expectTypeOf(input.args).toEqualTypeOf<WebhookFilter>()
      expectTypeOf(input.action).toEqualTypeOf<'subscribe' | 'refresh' | 'unsubscribe'>()
      expectTypeOf(input.subscriptionId).toEqualTypeOf<string>()
      expectTypeOf(input.url).toEqualTypeOf<string>()
      return { allow: true, maxTtlMs: 60_000, expiresAtMs: Date.now() + 60_000 }
    }
    const namedWebhookOpts: WebhookDeliveryOptions<WebhookFilter> = { authorize: namedWebhookAuth }
    expectTypeOf(namedWebhookOpts).toExtend<WebhookDeliveryOptions<WebhookFilter>>()

    const webhookAllowExpiry: WebhookAuthorizeResult = {
      allow: true,
      expiresAtMs: 1_800_000_000_000
    }
    expectTypeOf(webhookAllowExpiry).toExtend<WebhookAuthorizeResult>()

    const rejectDenyWithMaxTtl = () =>
      defineEvent({
        name: 'bad.deny.maxttl',
        payloadSchema,
        delivery: {
          webhook: {
            // @ts-expect-error maxTtlMs is not permitted when allow is false
            authorize: () => ({ allow: false, maxTtlMs: 5000 })
          }
        }
      })
    expectTypeOf(rejectDenyWithMaxTtl).toBeFunction()

    const rejectDenyWithExpiresAt = () =>
      defineEvent({
        name: 'bad.deny.expiresat',
        payloadSchema,
        delivery: {
          webhook: {
            // @ts-expect-error expiresAtMs is not permitted when allow is false
            authorize: () => ({ allow: false, expiresAtMs: 1_800_000_000_000 })
          }
        }
      })
    expectTypeOf(rejectDenyWithExpiresAt).toBeFunction()

    const rejectAllowWithReason = () =>
      defineEvent({
        name: 'bad.allow.reason',
        payloadSchema,
        delivery: {
          webhook: {
            // @ts-expect-error reason is not permitted when allow is true
            authorize: () => ({ allow: true, reason: 'not allowed on allow: true' })
          }
        }
      })
    expectTypeOf(rejectAllowWithReason).toBeFunction()

    const rejectMaxTtlOnPollAuth = (): EventAuthorizeResult => ({
      allow: true,
      // @ts-expect-error maxTtlMs is only supported on WebhookAuthorizeResult, not EventAuthorizeResult
      maxTtlMs: 60_000
    })
    expectTypeOf(rejectMaxTtlOnPollAuth).toBeFunction()

    const rejectDenyWithResponse = (): EventAuthorizeResult => ({
      allow: false,
      // @ts-expect-error response is not permitted on EventAuthorizeResult (throw Response / stepUp instead)
      response: new Response('denied', { status: 403 })
    })
    expectTypeOf(rejectDenyWithResponse).toBeFunction()

    const rejectAllowNoExpiry = () =>
      defineEvent({
        name: 'bad.allowNoExpiry',
        payloadSchema,
        delivery: {
          webhook: {
            maxTtlMs: null,
            // @ts-expect-error allowNoExpiry was removed in favor of maxTtlMs: null
            allowNoExpiry: true
          }
        }
      })
    expectTypeOf(rejectAllowNoExpiry).toBeFunction()

    expectTypeOf(DEFAULT_MAX_WEBHOOK_PAYLOAD_BYTES).toEqualTypeOf<number>()

    const ext = createEventsExtension({ events: [webhookWithHooks] })
    const publishViaExt = () =>
      ext.events.publish(webhookWithHooks, { data: { accountId: 'a1', value: 12 } })
    expectTypeOf(publishViaExt).toBeFunction()

    const rejectUndefinedExtRuntime = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional eventRuntime
      createEventsExtension({ events: [webhookWithHooks], eventRuntime: undefined })
    expectTypeOf(rejectUndefinedExtRuntime).toBeFunction()

    const rejectWebhookFalseOnly = () =>
      defineEvent({
        name: 'bad.webhook.false',
        payloadSchema,
        // @ts-expect-error webhook: false alone does not enable any delivery mode
        delivery: { webhook: false }
      })
    expectTypeOf(rejectWebhookFalseOnly).toBeFunction()

    const rejectAllThreeFalse = () =>
      defineEvent({
        name: 'bad.all.false',
        payloadSchema,
        // @ts-expect-error at least one delivery mode must be enabled
        delivery: { poll: false, push: false, webhook: false }
      })
    expectTypeOf(rejectAllThreeFalse).toBeFunction()

    const rejectUndefinedWebhook = () =>
      defineEvent({
        name: 'bad.webhook.undef',
        payloadSchema,
        // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional webhook
        delivery: { poll: true, webhook: undefined }
      })
    expectTypeOf(rejectUndefinedWebhook).toBeFunction()

    const rejectUndefinedMaxTtl = () =>
      defineEvent({
        name: 'bad.webhook.maxttl.undef',
        payloadSchema,
        delivery: {
          // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxTtlMs?: number | null
          webhook: {
            maxTtlMs: undefined
          }
        }
      })
    expectTypeOf(rejectUndefinedMaxTtl).toBeFunction()

    const rejectUndefinedOnWebhook = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional onWebhook
      memoryEventRuntime({ onWebhook: undefined })
    expectTypeOf(rejectUndefinedOnWebhook).toBeFunction()
  })

  it('supports hybrid events ({ poll: fn, webhook } and { poll: fn, push: true, webhook }) with full inference, matches enforcement, and publish()', () => {
    const inputSchema = z.object({
      accountId: z.string(),
      minLevel: z.coerce.number().default(1)
    })
    const payloadSchema = z.object({
      accountId: z.string(),
      level: z.number().default(1),
      message: z.string()
    })

    const hybridWebhook = defineEvent({
      name: 'hybrid.webhook',
      inputSchema,
      payloadSchema,
      matches: ({ args, event }) => {
        expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
        expectTypeOf(event.data).toEqualTypeOf<{
          accountId: string
          level: number
          message: string
        }>()
        return args.accountId === event.data.accountId && event.data.level >= args.minLevel
      },
      delivery: {
        poll: {
          authorize: ({ args }, ctx) => {
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
            return true
          },
          handler: async ({ args, cursor, maxEvents, maxAgeMs }, ctx) => {
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
            expectTypeOf(cursor).toEqualTypeOf<string | null>()
            expectTypeOf(maxEvents).toEqualTypeOf<number | undefined>()
            expectTypeOf(maxAgeMs).toEqualTypeOf<number | undefined>()
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
            return {
              // InferInput<Payload> allows omitting defaulted `level`
              events: [{ eventId: 'p1', data: { accountId: args.accountId, message: 'hi' } }],
              cursor: 'c1'
            }
          }
        },
        webhook: {
          maxTtlMs: 60_000,
          authorize: ({ args, action }, ctx) => {
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
            expectTypeOf(action).toEqualTypeOf<'subscribe' | 'refresh' | 'unsubscribe'>()
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
            return { allow: true, maxTtlMs: 60_000 }
          },
          onSubscribe: ({ subscriptionId, args, isRefresh }, ctx) => {
            expectTypeOf(subscriptionId).toEqualTypeOf<string>()
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
            expectTypeOf(isRefresh).toEqualTypeOf<boolean>()
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
          },
          onUnsubscribe: ({ subscriptionId, event, args, reason }, ctx) => {
            expectTypeOf(subscriptionId).toEqualTypeOf<string>()
            expectTypeOf(event).toEqualTypeOf<string>()
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
            expectTypeOf(reason).toEqualTypeOf<WebhookUnsubscribeReason>()
            expectTypeOf(ctx).toEqualTypeOf<HandleContext | undefined>()
          }
        }
      }
    })
    expectTypeOf(hybridWebhook).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const hybridAllThree = defineEvent({
      name: 'hybrid.all',
      inputSchema,
      payloadSchema,
      matches: ({ args, event }) => args.accountId === event.data.accountId,
      delivery: {
        poll: async ({ args }) => {
          expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
          return {
            events: [{ data: { accountId: args.accountId, message: 'live' } }],
            cursor: null
          }
        },
        push: true,
        webhook: {
          onSubscribe: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
          },
          onUnsubscribe: ({ args }) => {
            expectTypeOf(args).toEqualTypeOf<{ accountId: string; minLevel: number }>()
          }
        }
      }
    })
    expectTypeOf(hybridAllThree).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const hybridPushOnlyNoInput = defineEvent({
      name: 'hybrid.push.noinput',
      payloadSchema,
      delivery: {
        poll: async ({ args }) => {
          expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
          return { events: [], cursor: null }
        },
        push: true
      }
    })
    expectTypeOf(hybridPushOnlyNoInput).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const hybridWebhookNoInput = defineEvent({
      name: 'hybrid.webhook.noinput',
      payloadSchema,
      delivery: {
        poll: async ({ args }) => {
          expectTypeOf(args).toEqualTypeOf<Record<string, never>>()
          return { events: [], cursor: null }
        },
        webhook: true
      }
    })
    expectTypeOf(hybridWebhookNoInput).toExtend<PublishEventSpec<typeof payloadSchema>>()

    const server = createServer({
      name: 't',
      version: '1',
      events: [hybridWebhook, hybridAllThree, hybridPushOnlyNoInput, hybridWebhookNoInput]
    })

    // Hybrid events are accepted by server.events.publish(...) with InferInput<Payload>
    const validPublish = () =>
      server.events.publish(hybridWebhook, {
        eventId: 'evt_1',
        data: { accountId: 'acct_1', message: 'hello' }
      })
    expectTypeOf(validPublish).toBeFunction()

    const invalidPublish = () => {
      void server.events.publish(hybridWebhook, {
        // @ts-expect-error missing required `message` field on payload
        data: { accountId: 'acct_1' }
      })
    }
    expectTypeOf(invalidPublish).toBeFunction()

    // Hybrid events with inputSchema MUST provide matches
    const rejectHybridWebhookWithoutMatches = () =>
      defineEvent({
        name: 'bad.hybrid.webhook.nomatches',
        // @ts-expect-error matches is required when inputSchema is set on a hybrid event
        inputSchema,
        payloadSchema,
        delivery: {
          poll: async () => ({ events: [], cursor: null }),
          webhook: true
        }
      })
    expectTypeOf(rejectHybridWebhookWithoutMatches).toBeFunction()

    const rejectHybridPushWithoutMatches = () =>
      defineEvent({
        name: 'bad.hybrid.push.nomatches',
        // @ts-expect-error matches is required when inputSchema is set on a hybrid event
        inputSchema,
        payloadSchema,
        delivery: {
          poll: async () => ({ events: [], cursor: null }),
          push: true
        }
      })
    expectTypeOf(rejectHybridPushWithoutMatches).toBeFunction()

    const rejectHybridPollInvalidPayload = () =>
      defineEvent({
        name: 'bad.hybrid.poll.payload',
        payloadSchema,
        delivery: {
          // @ts-expect-error poll handler event data must satisfy InferInput<Payload>
          poll: async () => ({
            events: [{ data: { accountId: 'a1' } }],
            cursor: null
          }),
          webhook: true
        }
      })
    expectTypeOf(rejectHybridPollInvalidPayload).toBeFunction()

    // WebhookAuthorizer defaults Args to Record<string, unknown> and WebhookDelivery is exported symmetrically
    const defaultWebhookAuth: WebhookAuthorizer = ({ args, action }) => {
      expectTypeOf(args).toEqualTypeOf<Record<string, unknown>>()
      expectTypeOf(action).toEqualTypeOf<WebhookAuthorizeAction>()
      return true
    }
    const webhookDeliveryTrue: WebhookDelivery = true
    const webhookDeliveryOpts: WebhookDelivery = { authorize: defaultWebhookAuth }
    expectTypeOf<typeof webhookDeliveryTrue>().toExtend<WebhookDelivery>()
    expectTypeOf<typeof webhookDeliveryOpts>().toExtend<WebhookDelivery>()
    expectTypeOf<WebhookDelivery>().toEqualTypeOf<true | WebhookDeliveryOptions>()
  })

  it('types lean WorkersEventRuntimeOptions (11 options), lazy factory wiring, WebhookDeliveryInfo, CreateEventHubOptions (1 option), and internal adapters under exactOptionalPropertyTypes', () => {
    expectTypeOf<NoRuntimeBoundEvent>().toBeAny()

    // Verify exact lean key sets for WorkersEventRuntimeOptions and CreateEventHubOptions
    expectTypeOf<keyof WorkersEventRuntimeOptions>().toEqualTypeOf<
      | 'hub'
      | 'queue'
      | 'secretKey'
      | 'strictlyPublicFetch'
      | 'userAgent'
      | 'serverName'
      | 'maxJournalSize'
      | 'retentionMs'
      | 'maxPayloadBytes'
      | 'maxRetryAttempts'
      | 'onDelivery'
    >()
    expectTypeOf<keyof WebhookDeliveryInfo>().toEqualTypeOf<
      | 'kind'
      | 'event'
      | 'subscriptionId'
      | 'webhookId'
      | 'attempt'
      | 'outcome'
      | 'reason'
      | 'status'
    >()
    expectTypeOf<keyof CreateEventHubOptions>().toEqualTypeOf<'events'>()

    const hub: WorkersDurableObjectNamespace<string> = {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response() })
    }
    const queue: WorkersQueue<WorkersQueueMessage> = {
      send: async () => {}
    }

    const pollOnlyRuntime = workersEventRuntime({ hub })
    expectTypeOf(pollOnlyRuntime).toExtend<WorkersEventRuntime>()
    expectTypeOf(pollOnlyRuntime).toExtend<EventRuntime>()

    const fullRuntime = workersEventRuntime({
      hub,
      queue,
      secretKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      strictlyPublicFetch: true,
      userAgent: 'my-worker/1.0',
      serverName: 'my-worker-server',
      maxJournalSize: 500,
      retentionMs: 60_000,
      maxPayloadBytes: 128 * 1024,
      maxRetryAttempts: 4,
      onDelivery: (info) => {
        expectTypeOf(info).toEqualTypeOf<WebhookDeliveryInfo>()
        expectTypeOf(info.kind).toEqualTypeOf<'event' | 'gap' | 'terminated'>()
        expectTypeOf(info.outcome).toEqualTypeOf<'delivered' | 'retry' | 'failed'>()
        expectTypeOf(info.reason).toEqualTypeOf<CallbackErrorReason | undefined>()
      }
    })
    expectTypeOf(fullRuntime).toExtend<WorkersEventRuntime>()
    expectTypeOf(fullRuntime.serverName).toEqualTypeOf<string | undefined>()

    // Lazy factory form accepts () => WorkersEventRuntimeOptions
    const lazyRuntime = workersEventRuntime(() => ({
      hub,
      queue,
      secretKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      strictlyPublicFetch: true
    }))
    expectTypeOf(lazyRuntime).toExtend<WorkersEventRuntime>()
    expectTypeOf(lazyRuntime).toExtend<EventRuntime>()

    // queue() accepts untyped MessageBatch<unknown> (matching Cloudflare Workers default export)
    const acceptUnknownBatch = (batch: WorkersMessageBatch<unknown>) => fullRuntime.queue(batch)
    expectTypeOf(acceptUnknownBatch).toBeFunction()

    // queue() also accepts typed MessageBatch<WorkersQueueMessage>
    const acceptTypedBatch = (batch: WorkersMessageBatch<WorkersQueueMessage>) =>
      fullRuntime.queue(batch)
    expectTypeOf(acceptTypedBatch).toBeFunction()

    // Internal workersPublicEgress & workersSecretCipher return standard adapter interfaces
    const egress = workersPublicEgress({ strictlyPublicFetch: true })
    expectTypeOf(egress).toEqualTypeOf<WebhookEgress>()

    const egressWithUa = workersPublicEgress({
      strictlyPublicFetch: true,
      userAgent: 'my-worker/1.0'
    })
    expectTypeOf(egressWithUa).toEqualTypeOf<WebhookEgress>()

    const rejectUndefinedUserAgent = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional userAgent
      workersPublicEgress({ strictlyPublicFetch: true, userAgent: undefined })
    expectTypeOf(rejectUndefinedUserAgent).toBeFunction()

    // WorkersEventDeliveryMessage carries only a lightweight journal pointer (no embedded occurrence payload)
    expectTypeOf<'occurrence'>().not.toExtend<keyof WorkersEventDeliveryMessage>()

    // WorkersTerminatedDeliveryMessage does not carry untrusted AAD
    expectTypeOf<'aad'>().not.toExtend<keyof WorkersTerminatedDeliveryMessage>()

    // createEventHub accepts { events } and returns a Durable Object class constructible with (state, env)
    type CustomEnv = { readonly KV: string }
    const sampleHubEvent = defineEvent({
      name: 'sample.hub.ev',
      payloadSchema: z.object({ ok: z.boolean() }),
      delivery: { webhook: true }
    })
    const hubOpts: CreateEventHubOptions = {
      events: [sampleHubEvent]
    }
    const CustomHub = createEventHub<CustomEnv>(hubOpts)
    expectTypeOf(CustomHub).toBeConstructibleWith({} as WorkersDurableObjectState, { KV: 'ns' })

    const rejectUndefinedHubEvents = () =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional events
      createEventHub({ events: undefined })
    expectTypeOf(rejectUndefinedHubEvents).toBeFunction()

    const rejectRemovedHubOptions = () => {
      // @ts-expect-error onUnsubscribe was unified onto defineEvent.delivery.webhook.onUnsubscribe
      createEventHub({ onUnsubscribe: () => {} })
      // @ts-expect-error now is not a public CreateEventHubOptions knob
      createEventHub({ now: () => 0 })
    }
    expectTypeOf(rejectRemovedHubOptions).toBeFunction()

    const cipher = workersSecretCipher({
      key: new Uint8Array(32)
    })
    expectTypeOf(cipher).toEqualTypeOf<SecretCipher>()

    // RuntimeStreamInput accepts optional onClose callback and rejects explicit undefined
    const acceptOnClose = (input: RuntimeStreamInput) => input.onClose
    expectTypeOf(acceptOnClose).toBeFunction()

    const rejectRemovedCipherRotation = () => {
      // @ts-expect-error kid multi-key rotation was removed
      workersSecretCipher({ key: new Uint8Array(32), kid: 'v1' })
      // @ts-expect-error previousKeys multi-key rotation was removed
      workersSecretCipher({ key: new Uint8Array(32), previousKeys: {} })
      workersSecretCipher({
        key: new Uint8Array(32),
        // @ts-expect-error legacyKey multi-key rotation was removed
        legacyKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
      })
    }
    expectTypeOf(rejectRemovedCipherRotation).toBeFunction()

    const rejectUndefinedOnClose = (signal: AbortSignal): RuntimeStreamInput =>
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional onClose
      ({
        event: 'e',
        cursor: null,
        signal,
        onEvent: () => {},
        onTerminated: () => {},
        onClose: undefined
      })
    expectTypeOf(rejectUndefinedOnClose).toBeFunction()

    // exactOptionalPropertyTypes rejects explicit undefined on optional WorkersEventRuntimeOptions fields
    const rejectUndefinedRuntimeOptions = () => {
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional queue
      workersEventRuntime({ hub, queue: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional secretKey
      workersEventRuntime({ hub, secretKey: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional strictlyPublicFetch
      workersEventRuntime({ hub, strictlyPublicFetch: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional userAgent
      workersEventRuntime({ hub, userAgent: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional serverName
      workersEventRuntime({ hub, serverName: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxJournalSize
      workersEventRuntime({ hub, maxJournalSize: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional retentionMs
      workersEventRuntime({ hub, retentionMs: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxPayloadBytes
      workersEventRuntime({ hub, maxPayloadBytes: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional maxRetryAttempts
      workersEventRuntime({ hub, maxRetryAttempts: undefined })
      // @ts-expect-error exactOptionalPropertyTypes rejects undefined for optional onDelivery
      workersEventRuntime({ hub, onDelivery: undefined })
    }
    expectTypeOf(rejectUndefinedRuntimeOptions).toBeFunction()

    // Removed speculative/tuning options are rejected at compile time
    const rejectRemovedWorkersOptions = () => {
      // @ts-expect-error partitionKey is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, partitionKey: (name: string) => name })
      // @ts-expect-error secretCipher is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, secretCipher: cipher })
      // @ts-expect-error egress is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, egress })
      // @ts-expect-error now is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, now: () => 0 })
      // @ts-expect-error defaultMaxEvents is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, defaultMaxEvents: 50 })
      // @ts-expect-error defaultNextPollMs is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, defaultNextPollMs: 5000 })
      // @ts-expect-error defaultHeartbeatMs is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, defaultHeartbeatMs: 5000 })
      // @ts-expect-error deliveryTimeoutMs is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, deliveryTimeoutMs: 1000 })
      // @ts-expect-error retryBaseDelayMs is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, retryBaseDelayMs: 500 })
      // @ts-expect-error verificationCacheTtlMs is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, verificationCacheTtlMs: 60_000 })
      // @ts-expect-error verificationThrottle is not a public WorkersEventRuntimeOptions knob
      workersEventRuntime({ hub, verificationThrottle: { maxAttempts: 5, windowMs: 60_000 } })
    }
    expectTypeOf(rejectRemovedWorkersOptions).toBeFunction()
  })
})
