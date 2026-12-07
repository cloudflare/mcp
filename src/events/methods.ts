import { ProtocolError } from '@modelcontextprotocol/server'
import type { McpServer, ServerContext } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AuthProps } from '../auth/types'
import { recordMcpEventsCall, toolCallClient } from '../metrics'
import type { EventsCallError, EventsMethod, RequestClient } from '../metrics'
import { EventApiError } from './api'
import { SubscribeParams, UnsubscribeParams } from './ans-bridge'
import { CallbackError, EventNotFound, EventService, SubscriptionForbidden } from './service'
import type { EventEnvironment } from './state'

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
const SubscribeRequestParams = SubscribeParams.extend({ _meta: Meta })
const UnsubscribeRequestParams = UnsubscribeParams.extend({ _meta: Meta })

/** Error codes from the MCP Events draft (implementation-defined server range). */
const NOT_FOUND = -32_011
const FORBIDDEN = -32_012
const CALLBACK_ENDPOINT_ERROR = -32_015
const INTERNAL_ERROR = -32_603

interface ClassifiedFailure {
  error: EventsCallError
  protocol: ProtocolError
}

/**
 * Project a service failure onto the draft's JSON-RPC error, and say what it
 * was for the metrics. The one place that maps errors.
 */
function classify(error: unknown): ClassifiedFailure {
  if (error instanceof CallbackError) {
    return {
      error: { kind: 'callback_endpoint', reason: error.reason },
      protocol: new ProtocolError(CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
        reason: error.reason
      })
    }
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- The event service reports these failures through its error classes.
  if (error instanceof EventNotFound) {
    return {
      error: { kind: 'not_found' },
      protocol: new ProtocolError(NOT_FOUND, 'NotFound', { kind: 'event' })
    }
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- The event service reports these failures through its error classes.
  if (error instanceof SubscriptionForbidden) {
    return {
      error: { kind: 'forbidden' },
      protocol: new ProtocolError(FORBIDDEN, 'Forbidden', { reason: error.message })
    }
  }
  if (error instanceof EventApiError && (error.status === 401 || error.status === 403)) {
    return {
      error: { kind: 'forbidden', status: error.status },
      protocol: new ProtocolError(FORBIDDEN, 'Forbidden', { reason: error.message })
    }
  }
  if (error instanceof EventApiError) {
    return {
      error: { kind: 'api_error', status: error.status },
      protocol: new ProtocolError(INTERNAL_ERROR, error.message, { status: error.status })
    }
  }
  return {
    error: { kind: 'internal' },
    protocol: new ProtocolError(
      INTERNAL_ERROR,
      'Subscription operation failed. Retry with current credentials; partially created resources will be reused.'
    )
  }
}

/**
 * Register the MCP Events webhook methods (`events/list`, `events/subscribe`,
 * `events/unsubscribe`) and advertise the `events` capability.
 *
 * @param server - The per-request MCP server.
 * @param env - Bindings used for subscription state and the Cloudflare API.
 * @param props - The authenticated principal.
 * @param bearer - The MCP bearer token for this request.
 * @param request - What the HTTP request says about its client, for the metrics.
 */
export function registerEventMethods(
  server: McpServer,
  env: EventEnvironment,
  props: AuthProps,
  bearer: string,
  request: RequestClient
) {
  const service = new EventService(env, props, bearer)
  /** Run one method, record it with its client, and answer a failure as the draft's error. */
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
      const { error: failure, protocol } = classify(error)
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
  // The SDK's capability type does not know the draft's `events` key yet. A
  // named value skips the excess-property check; the SDK merges it as-is.
  const capabilities = { ...server.server.getCapabilities(), events: { listChanged: false } }
  server.server.registerCapabilities(capabilities)
  server.server.setRequestHandler('events/list', { params: ListParams }, async (params, ctx) => {
    const result = await operation('events/list', ctx, undefined, () => service.list(params.cursor))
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
  server.server.setRequestHandler(
    'events/subscribe',
    { params: SubscribeRequestParams },
    ({ _meta, ...params }, ctx) =>
      operation('events/subscribe', ctx, params.name, () => service.subscribe(params))
  )
  server.server.setRequestHandler(
    'events/unsubscribe',
    { params: UnsubscribeRequestParams },
    ({ _meta, ...params }, ctx) =>
      operation('events/unsubscribe', ctx, params.name, () => service.unsubscribe(params))
  )
}
