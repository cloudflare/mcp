import { z } from 'zod'
import { env } from 'cloudflare:workers'
import type { CallToolResult } from '@modelcontextprotocol/server'
import {
  acceptedPermissions,
  authorize,
  explainRefusal,
  findOperation,
  GRAPHQL_PERMISSIONS,
  GRAPHQL_REQUEST
} from '../api-permissions'
import { refusalFor } from '../api-refusals'
import { unknownAccountHint } from '../auth/account-access'
import { endpointPermissions } from '../endpoint-permissions'
import { getPermissionPaths } from '../isolate-cache'
import { rateLimitHint } from '../rate-limit'
import { apiCallResult } from '../tools/api-call-result'
import { WWW_AUTHENTICATE_META_KEY } from '../scope-challenge'
import { truncateResponse } from '../truncate'
import { fetchWithRetry } from '../utils/fetch-retry'
import type { AppContext } from './define'

/** The most an App reads from one response. Apps show summaries, not pages of records. */
export const MAX_READ_BYTES = 1024 * 1024

/**
 * Cloudflare refused or failed a read. `result` is the tool error the direct
 * tools would give for the same request: method, path, status, Cloudflare's
 * errors, an explanation and, for a missing OAuth scope, the step-up `_meta`.
 */
export class ApiReadError extends Error {
  /**
   * @param result - The tool error.
   * @param status - The HTTP status the error reports, so a collector can tell
   *   a 404 from a refusal (401, 403, also a list emptied by permission) from
   *   a failure (429, 5xx); 0 when the request failed before Cloudflare answered.
   * @param codes - The `errors[].code` values Cloudflare sent, so a collector can tell one 404
   *   from another (`10007` no such Worker, `10222` a Worker with no versions). Codes only, never
   *   messages, so they survive `withoutErrorBody`.
   */
  constructor(
    readonly result: CallToolResult,
    readonly status: number,
    readonly codes: ReadonlyArray<number> = []
  ) {
    super('Cloudflare API read refused or failed')
  }
  /** The tool error's text. */
  get text(): string {
    const text = this.result.content.find((c) => c.type === 'text')
    return text?.type === 'text' ? text.text : this.message
  }
}

const ErrorCodes = z.object({ errors: z.array(z.unknown()) })
const ErrorCode = z.object({ code: z.number() })

/** The `errors[].code` values of a Cloudflare envelope, skipping errors without one. */
function errorCodes(body: unknown): Array<number> {
  return (ErrorCodes.safeParse(body).data?.errors ?? []).flatMap(
    (error) => ErrorCode.safeParse(error).data?.code ?? []
  )
}

/** A response larger than {@link MAX_READ_BYTES}, or not JSON. */
export class ApiReadUnsupported extends Error {}

/**
 * Whether a read's answer was one this App can't use: too large, not JSON, or
 * not the shape its schema expects. The caller turns it into its own sentence.
 */
export function isUnsupportedRead(error: unknown): boolean {
  // oxlint-disable-next-line @nkzw/no-instanceof -- Reads report these failures through their error classes.
  return error instanceof ApiReadUnsupported || error instanceof z.ZodError
}

/**
 * Whether GraphQL errors say the credential lacks the dataset's analytics
 * permission. A zone dataset names the permission; an account dataset says
 * only `authorization denied`. Kept in step with `graphqlRefusal` in
 * `src/tools/execute.ts`.
 */
export function graphqlRefused(
  messages: ReadonlyArray<string>,
  dataset: keyof typeof GRAPHQL_PERMISSIONS
): boolean {
  return dataset === 'zone'
    ? messages.some((m) => m.includes("'com.cloudflare.api.account.zone.analytics.read'"))
    : messages.some(
        (m) =>
          /^authorization denied$/i.test(m.trim()) ||
          m.includes("'com.cloudflare.api.account.analytics.read'")
      )
}

/**
 * A GraphQL response, as far as reading it needs: `data` is checked by the
 * caller's schema. `errors` is often `null`; anything but a list of errors
 * counts as none, and an error may lack a string message.
 */
const GraphqlEnvelope = z.object({
  data: z.unknown().optional(),
  errors: z.preprocess(
    (errors) => (Array.isArray(errors) ? errors : undefined),
    z.array(z.object({ message: z.unknown().optional() })).optional()
  )
})

/**
 * A JSON response body, read up to {@link MAX_READ_BYTES}. Callers parse it
 * with a schema. An error response (a refusal the edge sends as text or HTML)
 * is still reviewed, so it is read leniently: its text when it isn't JSON, and
 * null when it is over the limit.
 */
// oxlint-disable-next-line quality/no-unknown-returns -- Every caller parses the JSON body with its schema.
async function readBounded(response: Response): Promise<unknown> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader()
  const chunks: Array<Uint8Array> = []
  let bytes = 0
  if (reader) {
    for (;;) {
      const part = await reader.read()
      if (part.done) {
        break
      }
      bytes += part.value.byteLength
      if (bytes > MAX_READ_BYTES) {
        await reader.cancel()
        if (!response.ok) {
          return null
        }
        throw new ApiReadUnsupported('Response exceeded the 1 MB App read limit.')
      }
      chunks.push(part.value)
    }
  }
  const raw = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) {
    raw.set(chunk, offset)
    offset += chunk.length
  }
  const text = new TextDecoder().decode(raw)
  try {
    return JSON.parse(text)
  } catch {
    if (!response.ok) {
      return text
    }
    throw new ApiReadUnsupported('Cloudflare returned a non-JSON response.')
  }
}

/**
 * Read-only Cloudflare API access for one App call. Every read is a GET to a
 * fixed path, a POST to a documented read-only query endpoint
 * ({@link READ_ONLY_POSTS}), a POST whose body the caller has proved only
 * reads ({@link ApiReader.postRead}, D1's `/raw`), or a GraphQL Analytics
 * query (which has no mutations), sent with the request's credential from
 * this Worker: the token never reaches the App.
 */
/** A read-only query endpoint's JSON body, such as billable usage's `{ Metric, Granularity, TimePeriod }`. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Each query endpoint owns its body; the App's reader only serializes it.
export type ReadOnlyQuery = Readonly<Record<string, unknown>>

/** A request this reader sends: only JSON headers, set here. */
type ReadRequest = {
  readonly method?: 'GET' | 'POST'
  readonly headers?: Record<string, string>
  readonly body?: string
}

export interface ApiReader {
  /**
   * GET `path` below the API base and parse its body with `schema`.
   *
   * @throws {ApiReadError} for a refusal or failure, explained like the direct tools.
   * @throws {ApiReadUnsupported} for an oversized or non-JSON body.
   * @throws {z.ZodError} when the body doesn't match `schema`.
   */
  get<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>>
  /**
   * POST a body to one of the API's read-only query endpoints
   * ({@link READ_ONLY_POSTS}) and parse the response with `schema`. Any other
   * path throws before anything is sent: an App's reader never writes.
   *
   * @throws {ApiReadError} for a refusal or failure, explained like the direct tools.
   * @throws {ApiReadUnsupported} for an oversized or non-JSON body.
   * @throws {z.ZodError} when the body doesn't match `schema`.
   */
  query<S extends z.ZodType>(path: string, body: ReadOnlyQuery, schema: S): Promise<z.output<S>>
  /**
   * POST a JSON body to an endpoint that only reads with it, such as D1's
   * `/raw` with a statement the caller has proved is a read. Only the
   * endpoints the App declared (the App's `readPosts`): any other
   * throws before anything is sent. A 2xx answer comes back as it is, and so
   * does an error status the App declared as the product's own answer (D1
   * answers a SQL error with 400).
   *
   * @throws {ApiReadError} for a refusal or any other error status (5xx, 404,
   *   a 429 with how long to wait), explained like the direct tools.
   * @throws {ApiReadUnsupported} for an oversized or non-JSON body.
   */
  postRead(path: string, body: unknown): Promise<{ status: number; body: unknown }>
  /**
   * POST a GraphQL Analytics query and parse its `data` with `schema`.
   *
   * @param dataset - Which permission the query's datasets need: `account` or `zone`.
   * @throws {ApiReadError} when it returns errors, with or without data, explained as a refusal of the analytics permission when it is one.
   */
  graphql<S extends z.ZodType>(
    query: string,
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Each query owns its variables; the reader only serializes them.
    variables: Record<string, unknown>,
    dataset: keyof typeof GRAPHQL_PERMISSIONS,
    schema: S
  ): Promise<z.output<S>>
}

/**
 * The POST endpoints an App may read with: each one the API documents as a
 * read-only query that takes its filters in a body. Matched by template, so a
 * path that only starts like one is refused.
 */
export const READ_ONLY_POSTS: ReadonlyArray<string> = [
  // Billable usage and cost: "the filterable counterpart to GET on the same path".
  '/accounts/{account_id}/billable/usage'
]

/** How long a 429 asks to wait, as the direct tools tell the agent; the wait is in headers it never sees. */
function rateLimitNotes(response: Response): Array<string> {
  const hint = rateLimitHint(response.status, response.headers)
  return hint ? [hint] : []
}

/**
 * For a failed read in an account the session wasn't given, which accounts it was, as the direct
 * tools and `execute` say. An OAuth connection holds only the accounts picked on Cloudflare's consent
 * screen, and Cloudflare refuses the others with 401 `10000` (D1's database GET) or 403 `7403` (its
 * SQL), while `/user` still answers: agents read that as a broken D1 read scope (feedback board,
 * December 2026). Empty when the account is one of the session's, or the list isn't known.
 */
function accountNotes(context: AppContext, requestPath: string): Array<string> {
  const accountId = decodedSegment(/^\/accounts\/([^/]+)/.exec(requestPath)?.[1])
  const hint = accountId ? unknownAccountHint(context.props, accountId) : ''
  if (!hint) {
    return []
  }
  return context.connection.kind === 'oauth'
    ? [
        `${hint}\nThis connection can use only the accounts picked when it was authorized. To use this one, reconnect and select it on Cloudflare's consent screen.`
      ]
    : [hint]
}

/** A path segment decoded, or undefined when it is missing or its percent-escapes are malformed. */
function decodedSegment(segment: string | undefined): string | undefined {
  if (segment === undefined) {
    return undefined
  }
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

/**
 * Create the reader for one App call.
 *
 * @param context - The request's credential, connection and step-up challenge.
 * @param signal - Aborts every read when the call is cancelled.
 * @param caller - Names the App in `fetchWithRetry` logs.
 * @param options.withoutErrorBody - Leave Cloudflare's response body out of a refused or failed
 *   read's tool error, keeping its status line, explanation and wait, for an App that passes the
 *   error on but never the body.
 */
export function apiReader(
  context: AppContext,
  signal: AbortSignal,
  caller: string,
  { withoutErrorBody = false }: { withoutErrorBody?: boolean } = {}
): ApiReader {
  const base = env.CLOUDFLARE_API_BASE.replace(/\/$/, '')
  const basePath = new URL(base).pathname
  // How a refused or failed read's body appears in its tool error, for every kind of read: an
  // empty part is left out of the text. A successful read's text is never used.
  const errorBody = (body: unknown) => (withoutErrorBody ? '' : truncateResponse(body))
  const send = async (path: string, init: ReadRequest & { method: string }) => {
    try {
      return await fetchWithRetry(
        base + path,
        {
          ...init,
          redirect: 'manual',
          signal,
          headers: {
            ...init.headers,
            authorization: `Bearer ${context.props.accessToken}`,
            accept: 'application/json'
          }
        },
        { caller }
      )
    } catch (error) {
      // A cancelled call stays cancelled; anything else failed before Cloudflare answered.
      if (signal.aborted) {
        throw error
      }
      const why = error instanceof Error ? error.message : String(error)
      const text = `Cloudflare API error: ${init.method} ${new URL(base + path).pathname.slice(basePath.length)} failed before Cloudflare answered: ${why}`
      throw new ApiReadError({ isError: true, content: [{ type: 'text', text }] }, 0)
    }
  }

  /** Missing scopes from the App's other declared requests, to ask for with the refused scope. */
  function stepUpScopes(scope: string): Array<string> {
    const missing = new Set<string>()
    for (const request of context.scopeRequests ?? []) {
      const match = findOperation(getPermissionPaths(), request.method, request.template)
      if (!match) {
        continue
      }
      const { permissions, askFor } = endpointPermissions(
        request.method,
        match.template,
        acceptedPermissions(match.operation)
      )
      const authorization = authorize(
        context.connection,
        {
          method: request.method,
          path: request.template,
          template: match.template,
          askFor: request.askFor ?? askFor
        },
        permissions
      )
      if (
        authorization.kind === 'missing' &&
        authorization.scope &&
        authorization.scope !== scope
      ) {
        missing.add(authorization.scope)
      }
    }
    return [...missing]
  }

  /** Send one read and parse it, or throw the tool error the direct tools would give. */
  async function read<S extends z.ZodType>(
    method: 'GET' | 'POST',
    path: string,
    init: ReadRequest,
    schema: S
  ): Promise<z.output<S>> {
    const requestPath = new URL(base + path).pathname.slice(basePath.length)
    const match = findOperation(getPermissionPaths(), method, requestPath)
    if (method === 'POST' && !READ_ONLY_POSTS.includes(match?.template ?? '')) {
      throw new Error(`${method} ${requestPath} is not a read-only query an App may send`)
    }
    const response = await send(path, { ...init, method })
    const body = await readBounded(response)
    const { permissions, askFor } = endpointPermissions(
      method,
      requestPath,
      acceptedPermissions(match?.operation)
    )
    const call = { method, path: requestPath, askFor }
    const result = apiCallResult(
      {
        ...call,
        template: match?.template ?? requestPath,
        permissions,
        status: response.status,
        body
      },
      [...rateLimitNotes(response), ...accountNotes(context, requestPath)],
      { ...context, formatResult: errorBody, moreScopes: stepUpScopes }
    )
    if (result.isError) {
      // A list emptied by permission is reported as the refusal it is.
      const authorization = authorize(context.connection, call, permissions)
      const refusal = refusalFor(response.status, body, method, authorization, permissions)
      throw new ApiReadError(result, refusal?.status ?? response.status, errorCodes(body))
    }
    return schema.parse(body)
  }

  return {
    get: (path, schema) => read('GET', path, {}, schema),

    query: (path, body, schema) =>
      read(
        'POST',
        path,
        { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        schema
      ),

    async postRead(path, payload) {
      const requestPath = new URL(base + path).pathname.slice(basePath.length)
      const match = findOperation(getPermissionPaths(), 'POST', requestPath)
      // Before anything is sent: only the endpoints the App declared it reads with.
      const declared = match && context.readPosts?.find((post) => post.template === match.template)
      if (!match || !declared) {
        throw new Error(`POST ${requestPath} is not a read this App declared (readPosts)`)
      }
      const response = await send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
      const body = await readBounded(response)
      const { permissions, askFor } = endpointPermissions(
        'POST',
        requestPath,
        acceptedPermissions(match.operation)
      )
      // The App knows it only reads: its step-up asks for what it declared, not what a write needs.
      const call = { method: 'POST', path: requestPath, askFor: declared.askFor ?? askFor }
      const authorization = authorize(context.connection, call, permissions)
      const refused = refusalFor(response.status, body, 'POST', authorization, permissions)
      if (!refused && declared.answers?.includes(response.status)) {
        return { status: response.status, body }
      }
      const result = apiCallResult(
        { ...call, template: match.template, permissions, status: response.status, body },
        [...rateLimitNotes(response), ...accountNotes(context, requestPath)],
        { ...context, formatResult: errorBody, moreScopes: stepUpScopes }
      )
      if (result.isError) {
        throw new ApiReadError(result, refused?.status ?? response.status, errorCodes(body))
      }
      return { status: response.status, body }
    },

    async graphql(query, variables, dataset, schema) {
      const response = await send('/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables })
      })
      const body = GraphqlEnvelope.safeParse(await readBounded(response)).data
      const errors = body?.errors ?? []
      // Data with errors is partial: one alias failed (a quota, a timeout) and is missing. A
      // summary read from it would show a missing window as no traffic, so it fails as a whole.
      if (response.ok && body?.data !== null && body?.data !== undefined && !errors.length) {
        return schema.parse(body.data)
      }
      const messages = errors.flatMap((e) =>
        typeof e.message === 'string' && e.message ? [e.message] : []
      )
      // The API answers a missing permission with 200 and `data: null`, as it
      // does a quota or a bad query, so only a permission message is a refusal.
      const refused = graphqlRefused(messages, dataset)
      const authorization = refused
        ? authorize(context.connection, GRAPHQL_REQUEST, GRAPHQL_PERMISSIONS[dataset])
        : undefined
      const text = [
        `Cloudflare API error: POST /graphql returned HTTP ${response.status} with ${(body?.data ?? null) === null ? 'no data' : 'partial data'}.`,
        errorBody(messages),
        authorization && explainRefusal(403, authorization)
      ]
        .filter(Boolean)
        .join('\n\n')
      const challenge =
        authorization?.kind === 'missing' && authorization.scope
          ? context.scopeChallenge.require(
              authorization.scope,
              ...stepUpScopes(authorization.scope)
            )
          : undefined
      const result: CallToolResult = { isError: true, content: [{ type: 'text', text }] }
      if (challenge) {
        result._meta = { [WWW_AUTHENTICATE_META_KEY]: [challenge] }
      }
      // GraphQL refuses with 200 and `data: null`: reported as the 403 it explains.
      throw new ApiReadError(result, refused ? 403 : response.status)
    }
  }
}
