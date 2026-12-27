import { ProtocolError } from '@modelcontextprotocol/server'
import type { McpServer, ServerContext } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { Connection } from '../api-permissions'
import type { AuthProps } from '../auth/types'
import type { ClientBehavior } from '../clients'
import { recordMcpEventsCall, toolCallClient } from '../metrics'
import type { EventsCallError, EventsMethod, RequestClient } from '../metrics'
import { WWW_AUTHENTICATE_META_KEY } from '../scope-challenge'
import type { ScopeChallenge } from '../scope-challenge'
import { EventApiError } from './api'
import { SubscribeParams, UnsubscribeParams } from './ans-bridge'
import { PAGES_DEPLOYMENT, PAGES_DESCRIPTOR, pagesPollErrorMessage } from './pages-poll'
import { ISSUE_CREATED, ISSUE_DESCRIPTOR, issuePollErrorMessage } from './poll'
import { DeliveryModeUnsupported, InvalidPollParams, PollParams } from './poll-common'
import { CallbackError, EventNotFound, EventService, SubscriptionForbidden } from './service'
import type { EventEnvironment } from './state'
import { eventsStepUp } from './step-up'

const Meta = z.record(z.string(), z.unknown()).optional()

// Built once per isolate: the server, and so these methods, are registered for every request.
const ListParams = z
  .object({
    cursor: z
      .string()
      .regex(/^[1-9][0-9]{0,3}$/)
      .optional(),
    _meta: Meta
  })
  .strict()
const POLL_EVENTS = {
  [ISSUE_CREATED]: { descriptor: ISSUE_DESCRIPTOR, errorMessage: issuePollErrorMessage },
  [PAGES_DEPLOYMENT]: { descriptor: PAGES_DESCRIPTOR, errorMessage: pagesPollErrorMessage }
} as const
const POLL_EVENT_NAMES = [ISSUE_CREATED, PAGES_DEPLOYMENT] as const
const POLL_EVENT_DESCRIPTORS = POLL_EVENT_NAMES.map((name) => POLL_EVENTS[name].descriptor)
const isPollEvent = (name: string): name is (typeof POLL_EVENT_NAMES)[number] =>
  Object.hasOwn(POLL_EVENTS, name)

// Subscribing to a poll-only event is Unsupported whatever its arguments, which are its own and
// not the webhook's. Webhook names keep the strict webhook schemas.
const PollEventRequest = z.looseObject({ name: z.enum(POLL_EVENT_NAMES), _meta: Meta })
const SubscribeRequestParams = z.union([PollEventRequest, SubscribeParams.extend({ _meta: Meta })])
const UnsubscribeRequestParams = z.union([
  PollEventRequest,
  UnsubscribeParams.extend({ _meta: Meta })
])

const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events'

const EVENT_ERROR_CODES = {
  spec: {
    notFound: -32_023,
    forbidden: -32_024,
    unsupported: -32_026,
    callbackEndpointError: -32_027
  },
  draft: {
    notFound: -32_011,
    forbidden: -32_012,
    unsupported: -32_014,
    callbackEndpointError: -32_015
  }
} as const satisfies Record<
  ClientBehavior['eventErrorCodes'],
  Record<'notFound' | 'forbidden' | 'unsupported' | 'callbackEndpointError', number>
>
const INVALID_PARAMS = -32_602
const INTERNAL_ERROR = -32_603

type EventErrorCodes = (typeof EVENT_ERROR_CODES)[ClientBehavior['eventErrorCodes']]

interface ClassifiedFailure {
  error: EventsCallError
  protocol: ProtocolError
}

/**
 * Project a service failure onto the client's JSON-RPC error codes.
 *
 * A refusal carries its step-up `challenge` in the error's data, under the key
 * tool results use, for clients that don't take the HTTP `403`.
 */
function classify(
  method: EventsMethod,
  error: unknown,
  codes: EventErrorCodes,
  challenge: string | undefined,
  pollEvent: string | undefined
): ClassifiedFailure {
  const polling = method === 'events/poll'
  const pollMessage = (status: number | undefined) =>
    pollEvent !== undefined && isPollEvent(pollEvent)
      ? POLL_EVENTS[pollEvent].errorMessage(status)
      : 'Polling failed. Poll again with the same cursor.'
  // oxlint-disable-next-line @nkzw/no-instanceof -- The poll reports these failures through its error classes.
  if (error instanceof DeliveryModeUnsupported) {
    return {
      error: { kind: 'unsupported' },
      protocol: new ProtocolError(codes.unsupported, 'Unsupported', {
        feature: 'deliveryMode',
        value: error.mode
      })
    }
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- The poll reports these failures through its error classes.
  if (error instanceof InvalidPollParams) {
    return {
      error: { kind: 'invalid_params' },
      protocol: new ProtocolError(INVALID_PARAMS, error.message)
    }
  }
  if (error instanceof CallbackError) {
    return {
      error: { kind: 'callback_endpoint', reason: error.reason },
      protocol: new ProtocolError(codes.callbackEndpointError, 'CallbackEndpointError', {
        reason: error.reason
      })
    }
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- The event service reports these failures through its error classes.
  if (error instanceof EventNotFound) {
    return {
      error: { kind: 'not_found' },
      protocol: new ProtocolError(codes.notFound, 'NotFound', { kind: 'event' })
    }
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- The event service reports these failures through its error classes.
  if (error instanceof SubscriptionForbidden) {
    return {
      error: { kind: 'forbidden' },
      protocol: new ProtocolError(codes.forbidden, 'Forbidden', { reason: error.message })
    }
  }
  if (error instanceof EventApiError && (error.status === 401 || error.status === 403)) {
    return {
      error: { kind: 'forbidden', status: error.status },
      protocol: new ProtocolError(codes.forbidden, 'Forbidden', {
        reason: polling ? pollMessage(error.status) : error.message,
        ...(challenge && { [WWW_AUTHENTICATE_META_KEY]: [challenge] })
      })
    }
  }
  if (error instanceof EventApiError) {
    return {
      error: { kind: 'api_error', status: error.status },
      protocol: new ProtocolError(
        INTERNAL_ERROR,
        polling ? pollMessage(error.status) : error.message,
        { status: error.status }
      )
    }
  }
  return {
    error: { kind: 'internal' },
    protocol: new ProtocolError(
      INTERNAL_ERROR,
      polling
        ? pollMessage(undefined)
        : 'Subscription operation failed. Retry with current credentials; partially created resources will be reused.'
    )
  }
}

export interface EventContext {
  readonly env: EventEnvironment
  readonly bearer: string
  readonly lookupErrorCodes: () => Promise<ClientBehavior['eventErrorCodes']>
}

export interface EventStepUp {
  readonly connection: Connection
  readonly scopeChallenge: ScopeChallenge
}

/** Subscribing is for webhook events; the poll-only event answers Unsupported. */
function webhookOnly<T>(name: string, run: () => Promise<T>): Promise<T> {
  return isPollEvent(name) ? Promise.reject(new DeliveryModeUnsupported('webhook')) : run()
}

/**
 * Register the MCP Events methods (`events/list`, `events/poll`,
 * `events/subscribe`, `events/unsubscribe`) and advertise the extension.
 *
 * @param server - The per-request MCP server.
 * @param events - The request's bindings, bearer token and client error codes.
 * @param props - The authenticated principal.
 * @param request - What the HTTP request says about its client, for the metrics.
 * @param stepUp - The request's connection and step-up challenge.
 */
export function registerEventMethods(
  server: McpServer,
  { env, bearer, lookupErrorCodes }: EventContext,
  props: AuthProps,
  request: RequestClient,
  { connection, scopeChallenge }: EventStepUp
) {
  const service = new EventService(env, props, bearer)
  const operation = async <T>(
    method: EventsMethod,
    ctx: ServerContext,
    eventName: string | undefined,
    run: () => Promise<T>
  ): Promise<T> => {
    const client = toolCallClient(request, ctx)
    let result: T
    try {
      result = await run()
    } catch (error) {
      const challenge =
        error instanceof EventApiError && error.refused
          ? eventsStepUp(method, error.status, error.refused, connection, scopeChallenge)
          : undefined
      const { error: failure, protocol } = classify(
        method,
        error,
        EVENT_ERROR_CODES[await lookupErrorCodes()],
        challenge,
        eventName
      )
      recordMcpEventsCall(props, {
        method,
        client,
        eventName,
        failure: { error: failure, code: protocol.code }
      })
      throw protocol
    }
    recordMcpEventsCall(props, { method, client, eventName })
    return result
  }
  // The catalogue is fixed per deployment, so no notifications/events/list_changed.
  // ChatGPT reads the earlier draft's top-level `events` key, so it is
  // declared next to the extension. The SDK's capability type
  // does not know `events`: a named value skips the excess-property check,
  // and the SDK merges it as-is.
  const settings = { listChanged: false }
  const capabilities = { events: settings, extensions: { [EVENTS_EXTENSION_ID]: settings } }
  server.server.registerCapabilities(capabilities)
  server.server.setRequestHandler('events/list', { params: ListParams }, async (params, ctx) => {
    const result = await operation('events/list', ctx, undefined, async () => {
      const webhook = await service.list(params.cursor)
      // Poll events are static and need no ANS access, so the first page always lists them.
      return params.cursor === undefined
        ? { ...webhook, events: [...webhook.events, ...POLL_EVENT_DESCRIPTORS] }
        : webhook
    })
    console.log(
      JSON.stringify({
        event: 'mcp_events_list',
        principal: props.type,
        events: result.events.length,
        nextCursor: 'nextCursor' in result
      })
    )
    return result
  })
  server.server.setRequestHandler('events/poll', { params: PollParams }, (params, ctx) =>
    operation('events/poll', ctx, isPollEvent(params.name) ? params.name : undefined, () =>
      service.poll(params)
    )
  )
  server.server.setRequestHandler(
    'events/subscribe',
    { params: SubscribeRequestParams },
    ({ _meta, ...params }, ctx) =>
      operation('events/subscribe', ctx, params.name, () =>
        webhookOnly(params.name, () => service.subscribe(params))
      )
  )
  server.server.setRequestHandler(
    'events/unsubscribe',
    { params: UnsubscribeRequestParams },
    ({ _meta, ...params }, ctx) =>
      operation('events/unsubscribe', ctx, params.name, () =>
        webhookOnly(params.name, () => service.unsubscribe(params))
      )
  )
}
