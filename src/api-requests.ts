import { z } from 'zod'
import { env } from 'cloudflare:workers'
import { credentialSubject } from './auth/types'
import type { AuthProps } from './auth/types'
import { SERVER_INFO } from './constants'
import { ERROR_KIND_HEADER } from './api-refusals'
import { findOperation } from './api-permissions'
import { getPermissionPaths } from './isolate-cache'
import type { PermissionPaths } from './isolate-cache'
import { NOT_SENT_HEADER } from './rate-limit'
import { productOf } from './response-validation'
import { apiFailureKind, isToolErrorKind } from './tool-errors'
import type { ToolErrorKind } from './tool-errors'
import type { ToolCallClient } from './metrics'

export const API_REQUEST_SCHEMA_VERSION = 1

export const UNMATCHED_TEMPLATE = '(unmatched)'

export interface ApiRequestSink {
  send(records: Array<ApiRequestRow>): Promise<void>
}

declare global {
  namespace Cloudflare {
    interface Env {
      API_REQUESTS?: ApiRequestSink
    }
  }
  interface Env {
    API_REQUESTS?: ApiRequestSink
  }
}

/** Plain data: it travels in GlobalOutbound props. */
export interface ApiRun {
  readonly id: string
  readonly kind: 'execute' | 'direct'
  readonly startedAt: number
  readonly client: ToolCallClient
  /** {@link callerKeyOf} of the run's credential. */
  readonly caller: string
}

export async function startApiRun(
  kind: ApiRun['kind'],
  client: ToolCallClient,
  props: AuthProps
): Promise<ApiRun> {
  return {
    id: crypto.randomUUID(),
    kind,
    startedAt: Date.now(),
    client,
    caller: await callerKeyOf(props)
  }
}

const CallerKeySecretSchema = z.object({ API_REQUEST_CALLER_KEY: z.string().min(1) })

/**
 * A key for counting distinct callers without recording who they are: the
 * first 16 bytes of HMAC-SHA256(`API_REQUEST_CALLER_KEY`, `user:<id>` or
 * `account:<id>`), as hex. The same credential subject gets the same key
 * until the secret changes. Its own secret, so it can't be matched with the
 * feedback API's caller hash. Empty while the secret is unset.
 */
export async function callerKeyOf(props: AuthProps): Promise<string> {
  const secret = CallerKeySecretSchema.safeParse(env)
  if (!secret.success) {
    return ''
  }
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret.data.API_REQUEST_CALLER_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(credentialSubject(props)))
  return Array.from(new Uint8Array(signature).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
}

/**
 * The Basin stream accepts a row that doesn't match `src/api-requests.schema.json`
 * and drops it later, so this type and that file change together.
 */
export interface ApiRequestRow {
  v: number
  /** When the request arrived at the host, as an RFC 3339 timestamp. */
  ts: string
  run_id: string
  run_kind: ApiRun['kind']
  /** {@link callerKeyOf}: the same for every request of one credential, empty without the secret. */
  caller: string
  /** Milliseconds from the run's start to the request's arrival at the host. */
  t_ms: number
  method: string
  template: string
  product: string
  /** The HTTP status Cloudflare answered with, or 0 when it gave no answer: a request that wasn't sent. */
  status: number
  not_sent: boolean
  /** Empty for a success. */
  error_kind: ToolErrorKind | ''
  /** Milliseconds from arrival at the host to its answer. */
  duration_ms: number
  harness: string
  harness_version: string
  user_agent: string
  protocol: string
  tool_mode: string
  connection: string
  server_version: string
}

export interface ApiRequestOutcome {
  readonly status: number
  readonly notSent: boolean
  readonly errorKind?: ToolErrorKind
  readonly arrivedAt: number
  readonly answeredAt: number
}

export type ApiRequestIdentity =
  | { readonly method: string; readonly template: string }
  | { readonly method: string; readonly apiPath: string | undefined }

export function apiPathOf(url: string, apiBase: string): string | undefined {
  const base = new URL(apiBase)
  const requested = new URL(url)
  const basePath = base.pathname.replace(/\/$/, '')
  if (
    requested.origin !== base.origin ||
    (requested.pathname !== basePath && !requested.pathname.startsWith(`${basePath}/`))
  ) {
    return undefined
  }
  return requested.pathname.slice(basePath.length)
}

export function outcomeOf(
  response: Response,
  arrivedAt: number,
  answeredAt: number
): ApiRequestOutcome {
  const kind = response.headers.get(ERROR_KIND_HEADER)
  return {
    status: response.status,
    notSent: response.headers.has(NOT_SENT_HEADER),
    ...(isToolErrorKind(kind) && { errorKind: kind }),
    arrivedAt,
    answeredAt
  }
}

/** The GraphQL Analytics API, which the OpenAPI spec does not list. */
const GRAPHQL_TEMPLATE = '/graphql'

/** Trailing parameters whose values contain `/`: R2 object keys and Workers AI model names. */
const SLASHED_PARAMS = new Set(['{object_key}', '{model_name}'])

/**
 * The template of a path that ends in a slashed parameter: drop segments off
 * the end until a template ending in one matches the rest, as `holdScope` does.
 */
function slashedTemplateOf(
  paths: PermissionPaths,
  method: string,
  path: string
): string | undefined {
  const segments = path.split('/')
  for (let length = segments.length - 1; length >= 2; length--) {
    const template = findOperation(paths, method, segments.slice(0, length).join('/'))?.template
    if (template && SLASHED_PARAMS.has(template.split('/').at(-1) ?? '')) {
      return template
    }
  }
  return undefined
}

function templateOf(method: string, apiPath: string): string | undefined {
  const paths = getPermissionPaths()
  const path = apiPath.replace(/\/+$/, '')
  return (
    findOperation(paths, method, path)?.template ??
    (path === GRAPHQL_TEMPLATE ? GRAPHQL_TEMPLATE : slashedTemplateOf(paths, method, path))
  )
}

export function apiRequestRow(
  run: ApiRun,
  request: ApiRequestIdentity,
  outcome: ApiRequestOutcome
): ApiRequestRow {
  const method = request.method.toUpperCase()
  const template =
    'template' in request
      ? request.template
      : ((request.apiPath === undefined ? undefined : templateOf(method, request.apiPath)) ??
        UNMATCHED_TEMPLATE)
  const matched = template !== UNMATCHED_TEMPLATE
  const { client } = run
  return {
    v: API_REQUEST_SCHEMA_VERSION,
    ts: new Date(outcome.arrivedAt).toISOString(),
    run_id: run.id,
    run_kind: run.kind,
    caller: run.caller,
    t_ms: outcome.arrivedAt - run.startedAt,
    method,
    template,
    product: matched ? productOf(template) : UNMATCHED_TEMPLATE,
    status: outcome.notSent ? 0 : outcome.status,
    not_sent: outcome.notSent,
    error_kind: outcome.errorKind ?? (outcome.status >= 400 ? apiFailureKind(outcome.status) : ''),
    duration_ms: outcome.answeredAt - outcome.arrivedAt,
    harness: client.name ?? '',
    harness_version: client.version ?? '',
    user_agent: client.userAgent ?? '',
    protocol: client.protocol,
    tool_mode: client.mode,
    connection: client.connection,
    server_version: SERVER_INFO.version
  }
}

export function recordApiRequest(
  ctx: { waitUntil(promise: Promise<unknown>): void },
  sink: ApiRequestSink | undefined,
  buildRow: () => ApiRequestRow
): void {
  if (!sink) {
    return
  }
  let row: ApiRequestRow
  try {
    row = buildRow()
  } catch (error) {
    logRecordFailure('build', error)
    return
  }
  const sendFailed = (error: unknown) => logRecordFailure('send', error, row)
  try {
    ctx.waitUntil(sink.send([row]).catch(sendFailed))
  } catch (error) {
    sendFailed(error)
  }
}

/** The error's name only, never its message; a failed send also names the row, which holds no values. */
function logRecordFailure(stage: 'build' | 'send', error: unknown, row?: ApiRequestRow): void {
  console.warn(
    JSON.stringify({
      message: 'api_request_record_failed',
      stage,
      error: error instanceof Error ? error.name : 'unknown',
      ...(row && {
        run_id: row.run_id,
        run_kind: row.run_kind,
        method: row.method,
        template: row.template
      })
    })
  )
}
