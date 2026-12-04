import { SERVER_INFO } from './constants'
import { ERROR_KIND_HEADER } from './api-refusals'
import { findOperation } from './api-permissions'
import { getPermissionPaths } from './isolate-cache'
import type { PermissionPaths } from './isolate-cache'
import { isolate } from './lib/isolate'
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
}

export function startApiRun(kind: ApiRun['kind'], client: ToolCallClient): ApiRun {
  return { id: crypto.randomUUID(), kind, startedAt: Date.now(), client }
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
  /** Milliseconds from the run's start to the request's arrival at the host. */
  t_ms: number
  method: string
  template: string
  product: string
  /** The HTTP status Cloudflare answered with, or 0 when it gave no answer: a request that wasn't sent. */
  status: number
  not_sent: boolean
  /** A {@link ToolErrorKind}, or an empty string for a success. */
  error_kind: string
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

type SlashedTemplate = {
  template: string
  parts: ReadonlyArray<string>
  methods: ReadonlySet<string>
}

const slashedTemplates = isolate.derived((paths: PermissionPaths): ReadonlyArray<SlashedTemplate> =>
  Object.entries(paths).flatMap(([template, item]) => {
    const parts = template.split('/')
    return SLASHED_PARAMS.has(parts.at(-1) ?? '')
      ? [{ template, parts, methods: new Set(Object.keys(item)) }]
      : []
  })
)

const isParam = (part: string): boolean => /^\{[^}]+\}$/.test(part)

function slashedTemplateOf(
  paths: PermissionPaths,
  method: string,
  path: string
): string | undefined {
  const segments = path.split('/')
  let best: { template: string; literals: number } | undefined
  for (const { template, parts, methods } of slashedTemplates(paths)) {
    if (!methods.has(method) || segments.length <= parts.length) {
      continue
    }
    let literals = 0
    const matches = parts.every((part, index) => {
      if (isParam(part)) {
        return segments[index] !== ''
      }
      if (part !== segments[index]) {
        return false
      }
      literals++
      return true
    })
    if (matches && (!best || literals > best.literals)) {
      best = { template, literals }
    }
  }
  return best?.template
}

function templateOf(method: string, apiPath: string): string | undefined {
  const paths = getPermissionPaths()
  const path = apiPath.replace(/\/+$/, '')
  return (
    findOperation(paths, method, path)?.template ??
    (path === GRAPHQL_TEMPLATE
      ? GRAPHQL_TEMPLATE
      : slashedTemplateOf(paths, method.toLowerCase(), path))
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
  try {
    ctx.waitUntil(sink.send([buildRow()]).catch(logRecordFailure))
  } catch (error) {
    logRecordFailure(error)
  }
}

function logRecordFailure(error: unknown): void {
  console.warn(
    JSON.stringify({
      message: 'api_request_record_failed',
      error: error instanceof Error ? error.name : 'unknown'
    })
  )
}
