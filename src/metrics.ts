/**
 * MCP metrics tracking via Analytics Engine.
 *
 * Mirrors the schema used by the per-product Cloudflare MCP servers
 * (`@repo/mcp-observability` in cloudflare/mcp-server-cloudflare) so that
 * datapoints written here land in the shared `mcp-metrics-*` dataset alongside
 * the other servers and are picked up by existing dashboards/queries.
 *
 * Positional layout (must not change — the dataset columns are positional):
 *   index1  = event type (`tool_call` | `auth_user` | `response_schema_mismatch` |
 *             `mcp_events_call` | `mcp_events_callback` | `mcp_app_event`)
 *   blob1   = MCP server name      (reserved, injected by the tracker)
 *   blob2   = MCP server version   (reserved, injected by the tracker)
 *   blob3   = userId
 *   blob4   = toolName (tool_call, response_schema_mismatch) | errorMessage (auth_user)
 *   double1 = errorCode (tool_call; always 0 for response_schema_mismatch;
 *             grantedScopeCount for successful auth_user)
 *
 * `auth_user` (successful OAuth callback, see `src/auth/step-up-recovery.ts`) adds:
 *   blob5   = OAuth client label (`chatgpt`, `codex`, or sanitized clientName;
 *             never raw OAuth client ID)
 *   blob6   = grant kind (`minimal` | `read-only` | `full-access` | `custom`)
 *   blob7   = comma-joined sorted scopes added (vs the refused grant's scopes
 *             when linked to a recent refusal, else vs required baseline; cut
 *             at 128 chars with `,+N`), null when none were added
 *   blob8   = step-up recovery outcome (`none` | `recovered` | `not_recovered`)
 *   blob9   = the linked refusal's `tool_call` client name (`blob5`), else null
 *   blob10  = the linked refusal's missing scope(s), else null
 *   blob11  = how the linked step-up challenge was delivered (`http` | `tool`),
 *             else null
 *   double1 = number of scopes granted (excluding `offline_access`)
 *   double2 = number of scopes added (vs refused grant when linked, else vs baseline)
 *   double3 = seconds elapsed since the linked refusal, else 0
 * Failed `auth_user` events leave blob5–blob11 and doubles out.
 *
 * `tool_call` adds who made the call (see {@link ToolCallClient}), so usage can
 * be broken down by harness:
 *   blob5   = client name: the 2026-07-28 `_meta` clientInfo name, else the
 *             User-Agent's product name
 *   blob6   = client version, from the same source as blob5
 *   blob7   = User-Agent's first product token (`claude-code/2.1.0`)
 *   blob8   = protocol version: the 2026-07-28 envelope's, else the 2025-era
 *             `MCP-Protocol-Version` header's (`2025-06-18`), else `2025`.
 *             Upstream's `mcp_request` event records an era instead
 *             (`legacy` | `modern`); a cross-server query maps the two.
 *   blob9   = tool mode (`codemode` | `direct`)
 *   blob10  = connection kind (`oauth` | `direct`)
 * A failed call also says why (see `src/tool-errors.ts`):
 *   blob11  = error kind (`refused_missing_scope`, `api_5xx`, `code_error`, …)
 *   double2 = HTTP status of the Cloudflare API answer that failed it, else 0.
 *             A refusal Cloudflare sent as a 200 (a list emptied by
 *             permission, a GraphQL `data: null`) is recorded as the 403 this
 *             server reports it as.
 * A successful call leaves both out. Events written before these fields
 * existed leave them empty. The OAuth client ID is left out: a registered one
 * is a stable per-installation ID, and blob5–blob7 already name the client.
 *
 * `response_schema_mismatch` (a direct-tool response that doesn't match its
 * OpenAPI response schema, see `src/response-validation.ts`) adds:
 *   blob5   = HTTP method (`GET`)
 *   blob6   = OpenAPI path template (`/zones/{zone_id}/dns_records`)
 *   blob7   = product (path segment after `{account_id}`/`{zone_id}`, else the first)
 *   blob8   = generated forge tool whose response schema was used
 *   blob9   = response key whose schema was used (`200`, `4XX`, `default`)
 *   blob10  = first violation's keyword (`type`, `required`, `enum`, …)
 *   blob11  = first violation's schema location
 *             (`#/components/schemas/<name>/…` or `#/responses/<key>/schema/…`)
 *   blob12  = first violation's instance path, indices and undeclared keys as `*`
 *   blob13  = OpenAPI revision the generated schemas came from
 *             (`cloudflare/api-schemas@<commit>`; `openapi@<commit>` before, the
 *             Forge release of the same api-schemas commit)
 *   double2 = HTTP status
 *   double3 = number of violations
 *   double4 = sample interval (1 / RESPONSE_VALIDATION_SAMPLE_RATE); weight counts by it
 *   double5 = 1 if double3 counts every violation, 0 if it is a lower bound
 *             (arrays past 25 items unchecked, or too large to count)
 * No blob holds a response value: those are customer data.
 *
 * `mcp_events_call` (one per `events/list`, `events/subscribe` and
 * `events/unsubscribe` request, see `src/events/methods.ts`) takes the
 * `tool_call` slots, with the method as the name:
 *   blob3   = userId (user tokens only)
 *   blob4   = method (`events/list` | `events/subscribe` | `events/unsubscribe`)
 *   blob5–blob10 = the client, exactly as `tool_call` (null where unknown)
 *   blob11  = error kind (`not_found`, `forbidden`, `callback_endpoint`,
 *             `api_error`, `internal`, see {@link EventsCallError}), null on success
 *   blob12  = the callback failure reason, for `callback_endpoint` only
 *             (`connection_refused`, `timeout`, `tls_error`, `http_4xx`,
 *             `http_5xx`, `challenge_failed`)
 *   blob13  = event name (`cloudflare.alert.…`, up to 128 characters) for
 *             subscribe and unsubscribe, null for list
 *   double1 = JSON-RPC error code sent (the extension's `-32023`, `-32024`, `-32027`,
 *             ChatGPT's `-32011`, `-32012`, `-32015`, or `-32603`), 0 on success
 *   double2 = HTTP status of the Cloudflare API answer that failed it, else 0
 * Params the SDK rejects before the handler runs are not recorded.
 *
 * `mcp_events_callback` (one per request ANS makes to `/events/ans/{id}`, see
 * `src/events/callback.ts`) has no user:
 *   blob3   = null
 *   blob4   = outcome (`delivered`, `mismatch`, `unreachable`, …, see
 *             `src/events/callback-outcome.ts`)
 *   blob5   = outcome detail: the field that differs for `mismatch`
 *             (`account_id` | `policy_id` | `alert_type`), the transport
 *             reason for `unreachable` (`timeout` | `connection_refused` |
 *             `tls_error`, or `other` for a throw that isn't a network
 *             failure), else null
 *   blob6   = alert type from the subscription record, when known
 *   blob7   = subscription id (`sub_…`, a hash), when the path matched
 *   double1 = HTTP status this server answered ANS with
 *   double2 = HTTP status the subscriber answered with, else 0
 *   double3 = milliseconds the subscriber fetch took, else 0
 * No blob holds a payload, callback URL or secret.
 *
 * `mcp_app_event` (one per MCP App usage event `POST /apps/events` accepts, see
 * `src/mcp-apps/usage-events.ts`) has no user, and every blob is a value the
 * event was checked against (`src/mcp-apps/app-shell/usage-event-fields.ts`):
 *   blob3   = null
 *   blob4   = the App's tool name (`d1_studio`, `workers_diagram`, `dns_records`)
 *   blob5   = action (`view`, `retry`, `open_link`, `send_message`,
 *             `display_mode`, `call_tool`, `control`)
 *   blob6   = detail: the tool for `call_tool`, the mode asked for with
 *             `display_mode`, the App's control for `control`, else null
 *   blob7   = outcome (`result`, `malformed`, `error` for `view`; `ok`, `error`
 *             for `call_tool`), else null
 *   blob8   = host family (`chatgpt`, `claude`, `vscode`, `cursor`, `other`)
 *   blob9   = display mode (`inline`, `fullscreen`, `pip`), when known
 *   blob10  = theme (`light`, `dark`), when known
 *   blob11  = width band (`<400`, `400-599`, `600-899`, `900+`), when known
 *   blob12  = language subtag (`en`), when known
 *   blob13  = the view's ID: a random UUID the card made when it mounted, so
 *             distinct cards can be counted. It identifies no one.
 *   double1 = sample interval (1 / APP_EVENTS_SAMPLE_RATE); weight counts by it
 * The same events go to Sparrow; this copy is what the admin dashboard reads.
 *
 * Note: this server is stateless (a fresh McpServer per request) so it does not
 * emit `session_start` events the way the Durable-Object-backed Cloudflare MCP
 * servers do. MCP 2026-07-28 has no protocol session or initialize handshake;
 * the 2025 compatibility path also retains no initialization state between
 * requests. There is no `session_start` to carry client info, so each
 * `tool_call` carries it instead (blob5–blob10).
 */

import { env } from 'cloudflare:workers'
import {
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/server'
import type { McpServer, ServerContext } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AuthProps } from './auth/types'
import type { AuthUserGrant } from './auth/step-up-recovery'
import type { CallbackFailureReason } from './events/ans-bridge'
import type { CallbackResult } from './events/callback-outcome'
import { SERVER_INFO } from './constants'
import type { ServerInfo } from './constants'
import { toolErrorOf } from './tool-errors'
import type { CheckedUsageEvent } from './mcp-apps/usage-events'
import type { ToolError } from './tool-errors'

export enum MetricsEventIndexId {
  AUTH_USER = 'auth_user',
  TOOL_CALL = 'tool_call',
  RESPONSE_SCHEMA_MISMATCH = 'response_schema_mismatch',
  MCP_EVENTS_CALL = 'mcp_events_call',
  MCP_EVENTS_CALLBACK = 'mcp_events_callback',
  MCP_APP_EVENT = 'mcp_app_event'
}

type Range1To20 =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16
  | 17
  | 18
  | 19
  | 20

// blob1 and blob2 are reserved for server name and version
type Blobs = { [key in `blob${Range1To20}`]?: string | null }
type Doubles = { [key in `double${Range1To20}`]?: number }

export class MetricsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MetricsError'
  }
}

/**
 * Each event type is stored with a different index id and maps an ergonomic
 * event object to an AnalyticsEngineDataPoint.
 */
export abstract class MetricsEvent {
  private _serverInfo: ServerInfo | undefined

  set serverInfo(serverInfo: ServerInfo) {
    this._serverInfo = serverInfo
  }

  get serverInfo(): ServerInfo {
    if (!this._serverInfo) {
      throw new MetricsError('Server info not set')
    }
    return this._serverInfo
  }

  abstract toDataPoint(): AnalyticsEngineDataPoint

  /**
   * Map a named blob object to a positional array. blob1/blob2 are reserved for
   * the MCP server name/version and are filled in here.
   */
  mapBlobs(blobs: Blobs): Array<string | null> {
    if (blobs.blob1 || blobs.blob2) {
      throw new MetricsError(
        'Failed to map blobs, blob1 and blob2 are reserved for MCP server info'
      )
    }
    blobs.blob1 = this.serverInfo.name
    blobs.blob2 = this.serverInfo.version
    const blobsArray: Array<string | null> = Array.from({ length: Object.keys(blobs).length })
    for (const [key, value] of Object.entries(blobs)) {
      const match = key.match(/^blob(\d+)$/)
      if (match === null || match.length < 2) {
        throw new MetricsError('Failed to map blobs, invalid key')
      }
      const index = Number.parseInt(match[1], 10)
      if (Number.isNaN(index)) {
        throw new MetricsError('Failed to map blobs, invalid index')
      }
      if (index - 1 >= blobsArray.length) {
        throw new MetricsError('Failed to map blobs, missing blob')
      }
      blobsArray[index - 1] = value ?? null
    }
    return blobsArray
  }

  mapDoubles(doubles: Doubles): Array<number> {
    const doublesArray: Array<number> = Array.from({ length: Object.keys(doubles).length })
    for (const [key, value] of Object.entries(doubles)) {
      const match = key.match(/^double(\d+)$/)
      if (match === null || match.length < 2) {
        throw new MetricsError('Failed to map doubles, invalid key')
      }
      const index = Number.parseInt(match[1], 10)
      if (Number.isNaN(index)) {
        throw new MetricsError('Failed to map doubles, invalid index')
      }
      if (index - 1 >= doublesArray.length) {
        throw new MetricsError('Failed to map doubles, missing double')
      }
      doublesArray[index - 1] = value
    }
    return doublesArray
  }
}

/** Who made a tool call: the client, its protocol, the tool mode and the credential. */
export interface ToolCallClient {
  readonly name?: string
  readonly version?: string
  readonly userAgent?: string
  readonly protocol: string
  readonly mode: 'codemode' | 'direct'
  readonly connection: 'oauth' | 'direct'
}

export class ToolCall extends MetricsEvent {
  constructor(
    private toolCall: {
      userId?: string
      toolName: string
      errorCode?: number
      client?: ToolCallClient
      /** Why the call failed; a failed call without it is recorded as `other`. */
      error?: ToolError
    }
  ) {
    super()
  }

  toDataPoint(): AnalyticsEngineDataPoint {
    const { client, error } = this.toolCall
    const failed: ToolError | undefined =
      error ?? (this.toolCall.errorCode === undefined ? undefined : { kind: 'other' })
    return {
      indexes: [MetricsEventIndexId.TOOL_CALL],
      blobs: this.mapBlobs({
        blob3: this.toolCall.userId,
        blob4: this.toolCall.toolName,
        // Blobs are positional: a failure without a client still fills blob5-blob10.
        ...((client || failed) && {
          blob5: client?.name,
          blob6: client?.version,
          blob7: client?.userAgent,
          blob8: client?.protocol,
          blob9: client?.mode,
          blob10: client?.connection
        }),
        ...(failed && { blob11: failed.kind })
      }),
      doubles: this.mapDoubles({
        double1: this.toolCall.errorCode,
        ...(failed && { double2: failed.status ?? 0 })
      })
    }
  }
}

export class AuthUser extends MetricsEvent {
  constructor(
    private authUser: {
      userId?: string
      errorMessage?: string
      grant?: AuthUserGrant
    }
  ) {
    super()
  }

  toDataPoint(): AnalyticsEngineDataPoint {
    const { grant } = this.authUser
    return {
      indexes: [MetricsEventIndexId.AUTH_USER],
      blobs: this.mapBlobs({
        blob3: this.authUser.userId,
        blob4: this.authUser.errorMessage,
        ...(grant && {
          blob5: grant.client,
          blob6: grant.grantKind,
          blob7: grant.addedScopes,
          blob8: grant.recovery,
          blob9: grant.refusalClient,
          blob10: grant.refusalScope,
          blob11: grant.challengeDelivery
        })
      }),
      ...(grant && {
        doubles: this.mapDoubles({
          double1: grant.grantedScopeCount,
          double2: grant.addedScopeCount,
          double3: grant.recoverySeconds
        })
      })
    }
  }
}

export interface ResponseSchemaMismatchFields {
  userId?: string
  toolName: string
  method: string
  pathTemplate: string
  product: string
  /** The generated forge tool whose response schema was used. */
  forgeTool: string
  responseKey: string
  /** The OpenAPI revision the schema came from, or `null` when unknown. */
  specRevision: string | null
  status: number
  errorCount: number
  /** Whether `errorCount` is every violation rather than a lower bound. */
  counted: boolean
  sampleInterval: number
  first: { keyword: string; schemaLocation: string; instancePath: string }
}

export class ResponseSchemaMismatch extends MetricsEvent {
  constructor(private mismatch: ResponseSchemaMismatchFields) {
    super()
  }

  toDataPoint(): AnalyticsEngineDataPoint {
    const { mismatch } = this
    return {
      indexes: [MetricsEventIndexId.RESPONSE_SCHEMA_MISMATCH],
      blobs: this.mapBlobs({
        blob3: mismatch.userId,
        blob4: mismatch.toolName,
        blob5: mismatch.method,
        blob6: mismatch.pathTemplate,
        blob7: mismatch.product,
        blob8: mismatch.forgeTool,
        blob9: mismatch.responseKey,
        blob10: mismatch.first.keyword,
        blob11: mismatch.first.schemaLocation,
        blob12: mismatch.first.instancePath,
        blob13: mismatch.specRevision
      }),
      doubles: this.mapDoubles({
        double1: 0,
        double2: mismatch.status,
        double3: mismatch.errorCount,
        double4: mismatch.sampleInterval,
        double5: mismatch.counted ? 1 : 0
      })
    }
  }
}

export type EventsMethod = 'events/list' | 'events/subscribe' | 'events/unsubscribe'

export type EventsCallError =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden'; readonly status?: number }
  | { readonly kind: 'callback_endpoint'; readonly reason: CallbackFailureReason }
  | { readonly kind: 'api_error'; readonly status: number }
  | { readonly kind: 'internal' }

export interface McpEventsCallFields {
  userId?: string
  method: EventsMethod
  client?: ToolCallClient
  eventName?: string
  failure?: { readonly error: EventsCallError; readonly code: number }
}

const MAX_EVENT_NAME = 128

export class McpEventsCall extends MetricsEvent {
  constructor(private call: McpEventsCallFields) {
    super()
  }

  toDataPoint(): AnalyticsEngineDataPoint {
    const { call } = this
    const { client, failure } = call
    const error = failure?.error
    return {
      indexes: [MetricsEventIndexId.MCP_EVENTS_CALL],
      blobs: this.mapBlobs({
        blob3: call.userId,
        blob4: call.method,
        blob5: client?.name,
        blob6: client?.version,
        blob7: client?.userAgent,
        blob8: client?.protocol,
        blob9: client?.mode,
        blob10: client?.connection,
        blob11: error?.kind,
        blob12: error?.kind === 'callback_endpoint' ? error.reason : undefined,
        blob13: call.eventName?.slice(0, MAX_EVENT_NAME)
      }),
      doubles: this.mapDoubles({
        double1: failure?.code ?? 0,
        double2: error && 'status' in error ? (error.status ?? 0) : 0
      })
    }
  }
}

export interface McpEventsCallbackFields {
  outcome: CallbackResult['outcome']
  detail?: CallbackResult['detail']
  alertType?: string
  subscriptionId?: string
  ansStatus: number
  subscriberStatus?: number
  latencyMs?: number
}

export class McpEventsCallback extends MetricsEvent {
  constructor(private callback: McpEventsCallbackFields) {
    super()
  }

  toDataPoint(): AnalyticsEngineDataPoint {
    const { callback } = this
    return {
      indexes: [MetricsEventIndexId.MCP_EVENTS_CALLBACK],
      blobs: this.mapBlobs({
        blob3: null,
        blob4: callback.outcome,
        blob5: callback.detail,
        blob6: callback.alertType,
        blob7: callback.subscriptionId
      }),
      doubles: this.mapDoubles({
        double1: callback.ansStatus,
        double2: callback.subscriberStatus ?? 0,
        double3: callback.latencyMs ?? 0
      })
    }
  }
}

export interface McpAppEventFields {
  /** The view's random ID (`USAGE_VIEW_ID`). */
  readonly view: string
  readonly event: CheckedUsageEvent
  /** `usageEventDetail(event)`: the tool, the display mode asked for or the control. */
  readonly detail: string | undefined
  /** 1 / the share of views that send events. */
  readonly sampleInterval: number
}

export class McpAppEvent extends MetricsEvent {
  constructor(private appEvent: McpAppEventFields) {
    super()
  }

  toDataPoint(): AnalyticsEngineDataPoint {
    const { event, detail, view, sampleInterval } = this.appEvent
    return {
      indexes: [MetricsEventIndexId.MCP_APP_EVENT],
      blobs: this.mapBlobs({
        blob3: null,
        blob4: event.app,
        blob5: event.action,
        blob6: detail,
        blob7: event.outcome,
        blob8: event.host,
        blob9: event.display,
        blob10: event.theme,
        blob11: event.width,
        blob12: event.language,
        blob13: view
      }),
      doubles: this.mapDoubles({ double1: sampleInterval })
    }
  }
}

/**
 * Wraps the Analytics Engine binding. Tolerates a missing binding (e.g. in
 * tests or local dev where MCP_METRICS isn't configured) by becoming a no-op.
 */
export class MetricsTracker {
  constructor(
    private wae: AnalyticsEngineDataset | undefined,
    private serverInfo: ServerInfo
  ) {}

  logEvent(event: MetricsEvent): void {
    if (!this.wae) {
      return
    }
    try {
      event.serverInfo = this.serverInfo
      this.wae.writeDataPoint(event.toDataPoint())
    } catch (error) {
      console.error(`Failed to log metrics event, ${String(error)}`)
    }
  }
}

/**
 * Resolve the userId to attribute metrics to. Only user tokens carry a user
 * identity; account tokens have no user, so blob3 is left undefined — matching
 * the other Cloudflare MCP servers (`props.type === 'user_token' ? ... : undefined`).
 */
function userIdFromProps(props?: AuthProps): string | undefined {
  return props?.type === 'user_token' ? props.user.id : undefined
}

/**
 * What the HTTP request says about its client, the same for every tool call in
 * it. Built once per request in `src/mcp-handler.ts`.
 */
export interface RequestClient {
  readonly mode: ToolCallClient['mode']
  readonly connection: ToolCallClient['connection']
  /** The User-Agent's first product token, from {@link userAgentProduct}. */
  readonly userAgent?: string
  /** The `MCP-Protocol-Version` header, from {@link protocolVersionHeader}. */
  readonly protocolVersion?: string
}

const MAX_CLIENT_FIELD = 128

/**
 * The protocol version a 2025-era request names in its `MCP-Protocol-Version`
 * header, which clients send on every request after `initialize` since
 * 2025-06-18. Only a version the SDK supports is kept: it refuses any other.
 */
export function protocolVersionHeader(value: string | null | undefined): string | undefined {
  const version = value?.trim()
  return version && SUPPORTED_PROTOCOL_VERSIONS.includes(version) ? version : undefined
}

// Loose on purpose: clientField() drops anything that isn't a usable string.
// Optional, since Zod 4 requires a key typed z.unknown() to be present.
const ClientInfo = z.object({ name: z.unknown().optional(), version: z.unknown().optional() })

function clientField(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, MAX_CLIENT_FIELD) : undefined
}

/**
 * The first product token of a User-Agent (`claude-code/2.1.0 (darwin)` →
 * `claude-code/2.1.0`). The rest, such as the OS and platform, is left out.
 */
export function userAgentProduct(userAgent: string | null | undefined): string | undefined {
  return clientField(userAgent?.trim().split(/\s+/, 1)[0])
}

/**
 * A User-Agent product token's name and version, split at the first `/`
 * (`foo/1.0/beta` is `foo` at `1.0/beta`). A version with no name is dropped,
 * so blob6 never names a version blob5 doesn't name a client for.
 */
function userAgentNameAndVersion(
  product: string | undefined
): Pick<ToolCallClient, 'name' | 'version'> {
  if (!product) {
    return {}
  }
  const slash = product.indexOf('/')
  const name = clientField(slash === -1 ? product : product.slice(0, slash))
  if (!name) {
    return {}
  }
  return { name, version: slash === -1 ? undefined : clientField(product.slice(slash + 1)) }
}

/**
 * Who made one tool call. A 2026-07-28 request names its client and protocol
 * in its `_meta` envelope. A 2025-era request names its client only in
 * `initialize`, which is a request of its own here, so its User-Agent stands
 * in, and its protocol in the `MCP-Protocol-Version` header. A request with
 * neither is recorded as `2025`.
 */
export function toolCallClient(request: RequestClient, ctx?: ServerContext): ToolCallClient {
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The SDK envelope type omits the client info and protocol keys read below.
  const envelope: Record<string, unknown> | undefined = ctx?.mcpReq?.envelope
  const parsedInfo = ClientInfo.safeParse(envelope?.[CLIENT_INFO_META_KEY])
  const info = parsedInfo.success ? parsedInfo.data : undefined
  const protocol =
    clientField(envelope?.[PROTOCOL_VERSION_META_KEY]) ?? request.protocolVersion ?? '2025'
  const name = clientField(info?.name)
  const ua = userAgentNameAndVersion(request.userAgent)
  return {
    name: name ?? ua.name,
    version: name ? clientField(info?.version) : ua.version,
    userAgent: request.userAgent,
    protocol,
    mode: request.mode,
    connection: request.connection
  }
}

/**
 * The client name (`blob5` on `tool_call`) for a parsed JSON-RPC body and HTTP User-Agent.
 * Mirrors {@link toolCallClient} for callers outside the SDK tool callback, such as recording a
 * step-up refusal after `handleAuthenticatedMcpRequest`.
 */
export function requestClientName(
  body: unknown,
  userAgent: string | null | undefined
): string | undefined {
  const params =
    body !== null && typeof body === 'object' && 'params' in body ? body.params : undefined
  const meta =
    params !== null && typeof params === 'object' && '_meta' in params ? params._meta : undefined
  const rawInfo =
    meta !== null && typeof meta === 'object' && CLIENT_INFO_META_KEY in meta
      ? // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Narrowed to a non-null object containing the key.
        (meta as Record<string, unknown>)[CLIENT_INFO_META_KEY]
      : undefined
  const parsedInfo = ClientInfo.safeParse(rawInfo)
  const name = parsedInfo.success ? clientField(parsedInfo.data.name) : undefined
  return name ?? userAgentNameAndVersion(userAgentProduct(userAgent)).name
}

/** Record one tool call, and why its result failed, from a low-level protocol handler. */
export function recordToolCall(
  props: AuthProps,
  toolName: string,
  result: unknown,
  client?: ToolCallClient
): void {
  const metrics = new MetricsTracker(env.MCP_METRICS, SERVER_INFO)
  const error = toolErrorOf(result)
  metrics.logEvent(
    new ToolCall({
      toolName,
      userId: userIdFromProps(props),
      errorCode: error ? -1 : undefined,
      client,
      error
    })
  )
}

/** Record one direct-tool response that didn't match its OpenAPI response schema. */
export function recordResponseSchemaMismatch(
  props: AuthProps,
  mismatch: Omit<ResponseSchemaMismatchFields, 'userId'>
): void {
  const metrics = new MetricsTracker(env.MCP_METRICS, SERVER_INFO)
  metrics.logEvent(new ResponseSchemaMismatch({ ...mismatch, userId: userIdFromProps(props) }))
}

export function recordMcpEventsCall(
  props: AuthProps,
  call: Omit<McpEventsCallFields, 'userId'>
): void {
  new MetricsTracker(env.MCP_METRICS, SERVER_INFO).logEvent(
    new McpEventsCall({ ...call, userId: userIdFromProps(props) })
  )
}

export function recordMcpEventsCallback(callback: McpEventsCallbackFields): void {
  new MetricsTracker(env.MCP_METRICS, SERVER_INFO).logEvent(new McpEventsCallback(callback))
}

/** Record the MCP App usage events one view sent that passed the check, one datapoint each. */
export function recordMcpAppEvents(
  wae: AnalyticsEngineDataset | undefined,
  view: string,
  events: ReadonlyArray<{ readonly event: CheckedUsageEvent; readonly detail: string | undefined }>,
  sampleRate: number
): void {
  const metrics = new MetricsTracker(wae, SERVER_INFO)
  // A rate of 0 turns no view on, so no event arrives with it; guard the division anyway.
  const sampleInterval = sampleRate > 0 ? 1 / sampleRate : 1
  for (const { event, detail } of events) {
    metrics.logEvent(new McpAppEvent({ view, event, detail, sampleInterval }))
  }
}

// Only `mcpReq` is read from the context, so it is all this checks.
function isServerContext(value: unknown): value is ServerContext {
  return (
    value !== null &&
    typeof value === 'object' &&
    'mcpReq' in value &&
    value.mcpReq !== null &&
    typeof value.mcpReq === 'object'
  )
}

function errorCodeOf(error: unknown): number {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = error.code
    if (typeof code === 'number') {
      return code
    }
  }
  return -1
}

/**
 * Wire Analytics Engine metrics into a server instance: log a `tool_call` for
 * every tool invocation (with an `errorCode` and error kind on failure). Monkey-patches
 * `registerTool` so every tool registered after this call is tracked
 * identically. Tolerant of a missing MCP_METRICS binding (becomes a no-op).
 *
 * Note: unlike the Durable-Object-backed Cloudflare MCP servers, this server is
 * stateless (a fresh McpServer per request), so there is no meaningful
 * `session_start` to log. Modern MCP has no initialize handshake, and the
 * stateless 2025 fallback retains no client lifecycle between requests. Each
 * `tool_call` names its client instead, from `request` and the call's context.
 */
export function attachMetrics(server: McpServer, props?: AuthProps, request?: RequestClient): void {
  const metrics = new MetricsTracker(env.MCP_METRICS, SERVER_INFO)
  const userId = userIdFromProps(props)

  // The SDK passes the call's context last: `(args, ctx)`, or `(ctx)` for a tool without input.
  const clientOf = (cbArgs: Array<unknown>): ToolCallClient | undefined => {
    if (!request) {
      return undefined
    }
    const ctx = cbArgs.at(-1)
    return toolCallClient(request, isServerContext(ctx) ? ctx : undefined)
  }

  const log = (
    name: string,
    cbArgs: Array<unknown>,
    errorCode: number | undefined,
    error: ToolError | undefined
  ) =>
    metrics.logEvent(
      new ToolCall({ toolName: name, userId, errorCode, client: clientOf(cbArgs), error })
    )

  // Our tool callbacks signal failure by returning `{ isError: true }` rather
  // than throwing, so inspect the resolved result as well as the thrown path.
  const logResult = (name: string, cbArgs: Array<unknown>, result: unknown) => {
    const error = toolErrorOf(result)
    log(name, cbArgs, error ? -1 : undefined, error)
  }
  const logThrown = (name: string, cbArgs: Array<unknown>, error: unknown) =>
    log(name, cbArgs, errorCodeOf(error), { kind: 'internal' })

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The metrics wrapper preserves the SDK's runtime registration contract.
  const originalRegisterTool = server.registerTool.bind(server) as (
    ...args: Array<unknown>
  ) => ReturnType<McpServer['registerTool']>

  server.registerTool = (name: string, ...rest: Array<unknown>) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The metrics wrapper preserves the SDK's runtime registration contract.
    const config = rest[0] as { title?: string; annotations?: { title?: string } } | undefined
    // Mirror any tool.title into annotations.title so clients consistently see
    // a display label regardless of which field they prefer.
    if (config?.title && config.annotations && config.annotations.title === undefined) {
      config.annotations.title = config.title
    }

    const lastIndex = rest.length - 1
    // oxlint-disable-next-line quality/no-unknown-returns, typescript/no-unsafe-type-assertion -- The metrics wrapper forwards the SDK callback result unchanged.
    const cb = rest[lastIndex] as (...cbArgs: Array<unknown>) => unknown
    rest[lastIndex] = (...cbArgs: Array<unknown>) => {
      try {
        const out = cb(...cbArgs)
        // oxlint-disable-next-line @nkzw/no-instanceof -- Preserve the SDK callback's synchronous and promise results.
        if (out instanceof Promise) {
          return out
            .then((r: unknown) => {
              logResult(name, cbArgs, r)
              return r
            })
            .catch((error: unknown) => {
              logThrown(name, cbArgs, error)
              throw error
            })
        }
        logResult(name, cbArgs, out)
        return out
      } catch (error) {
        logThrown(name, cbArgs, error)
        throw error
      }
    }
    return originalRegisterTool(name, ...rest)
  }
}
