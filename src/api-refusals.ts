import {
  acceptedPermissions,
  authorize,
  emptyListProvesNothing,
  explainRefusal,
  findOperation,
  isCatalogScope,
  isRefusal,
  scopeLabel
} from './api-permissions'
import type { Authorization, Connection } from './api-permissions'
import type { ScopeCatalogView } from './auth/scope-catalog'
import { getPermissionPaths } from './isolate-cache'
import { permissionsToAskFor, requestPermissions } from './ruleset-permissions'
import { parseBearerChallenge } from './www-authenticate'

/**
 * Header `GlobalOutbound` sets on a refused response so the `execute` sandbox
 * can put the explanation in the error it throws. URI-encoded.
 */
export const REFUSAL_HINT_HEADER = 'X-Cloudflare-MCP-Refusal-Hint'

/** Header `GlobalOutbound` sets on a refused response naming the OAuth scope to challenge for. */
export const MISSING_SCOPE_HEADER = 'X-Cloudflare-MCP-Missing-Scope'

/** A Cloudflare API answer that refused the request, and what it tells the agent and the client. */
export interface Refusal {
  /** The status to report: Cloudflare's, or 403 for a list emptied by permission. */
  readonly status: 401 | 403
  /** Guidance for the agent. */
  readonly hint: string
  /** The OAuth scope that would let the request through, when one can be named. */
  readonly scope: string | undefined
  /** Whether Cloudflare answered with an empty list that this server refused instead. */
  readonly filtered: boolean
}

/** Why a `200` with an empty list became a 403. Stands in for Cloudflare's errors. */
export const FILTERED_LIST_ERROR =
  'Cloudflare answered 200 with an empty list, which is also how it answers a connection that may not see any of them, so this server refused the request'

/** The Cloudflare-shaped body reported in place of an empty list refused as 403. */
export function filteredListBody(): {
  success: false
  errors: Array<{ message: string }>
  messages: []
  result: null
} {
  // oxlint-disable-next-line quality/no-known-value-widening -- The replacement body keeps the common Cloudflare response envelope.
  return { success: false, errors: [{ message: FILTERED_LIST_ERROR }], messages: [], result: null }
}

/**
 * Whether a response body is an empty list: the REST envelope's `result`, or a
 * bare array from an API without the envelope.
 */
export function isEmptyList(body: unknown): boolean {
  const list =
    body !== null && typeof body === 'object' && !Array.isArray(body) && 'result' in body
      ? body.result
      : body
  return Array.isArray(list) && list.length === 0
}

/**
 * Cloudflare's error codes for a credential that may not do something:
 * `10000: Authentication error`, which most products send for a missing
 * permission or scope, and `9109: Unauthorized to access requested resource`.
 */
const AUTHORIZATION_ERROR_CODES = new Set([10_000, 9109])

/**
 * Whether a 401 or 403 is Cloudflare refusing the credential.
 *
 * A 401 always is. A 403 is too, unless every error Cloudflare sent has a code
 * other than {@link AUTHORIZATION_ERROR_CODES}: those answers are about the
 * resource or the account, not the credential, such as Zaraz's
 * `403: Forbidden: workflow is not preview` or Images' `5403` for an account
 * without the subscription. A 403 with no errors, or with one that has no code
 * (Workers' `No access to the specified resource.`), counts as a refusal.
 */
function refusesCredential(status: 401 | 403, body: unknown): boolean {
  if (status === 401) {
    return true
  }
  const errors =
    body !== null && typeof body === 'object' && 'errors' in body && Array.isArray(body.errors)
      ? body.errors
      : []
  if (errors.length === 0) {
    return true
  }
  return errors.some((error: unknown) => {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? Number(error.code)
        : Number.NaN
    return !Number.isFinite(code) || AUTHORIZATION_ERROR_CODES.has(code)
  })
}

/** Server-sent RFC 6750 challenge context, supplied only when feature-gated on for the account. */
export interface ServerChallengeContext {
  /** Cloudflare's `WWW-Authenticate` response header, if present. */
  readonly wwwAuthenticate?: string | null
  /** Credential that sent the request, used to check OAuth eligibility and held scopes. */
  readonly connection?: Connection
  /** Optional refreshed public OAuth scope catalog (defaults to bundled static catalog). */
  readonly scopeCatalog?: ScopeCatalogView
}

/**
 * Decide whether a Cloudflare API answer refused the request.
 *
 * A 401 did, and a 403 that refused the credential rather than answering about
 * the resource or the account (see {@link refusesCredential}). So did a `200` with an empty list for a GET the
 * connection holds no accepted scope for: Cloudflare filters some lists to what
 * the credential may see instead of refusing (see {@link emptyListProvesNothing}),
 * so it gets the same explanation and step-up as a 403.
 *
 * When Cloudflare sends an authoritative RFC 6750 `WWW-Authenticate` Bearer
 * challenge (and {@link serverChallenge} enables consuming it for this account),
 * `403` `error="insufficient_scope"` on an OAuth connection is terminal and never
 * falls back to static OpenAPI inference: missing catalog scopes trigger step-up
 * (gated on `isCatalogScope` because MCP's OAuth authorization server enforces
 * `ALL_SCOPES` / `ALLOWED_SCOPES` in `src/auth/oauth-handler.ts`), scopes outside
 * the catalog explain that this server cannot request them yet, and scopes the
 * connection already holds explain that reconnecting will not help. Likewise,
 * `401` `error="invalid_token"` on an OAuth connection suppresses step-up and
 * directs the user to reconnect.
 *
 * @param status - The HTTP status Cloudflare returned.
 * @param body - The parsed response body, when there is one.
 * @param method - The request method.
 * @param authorization - The decision for the request, from {@link authorize}.
 * @param permissions - What the endpoint accepts, from {@link acceptedPermissions}.
 * @param serverChallenge - Optional server-sent `WWW-Authenticate` header and connection context.
 * @returns The refusal, or `undefined` when the answer stands.
 */
export function refusalFor(
  status: number,
  body: unknown,
  method: string,
  authorization: Authorization,
  permissions: ReadonlyArray<string> | undefined,
  serverChallenge?: ServerChallengeContext
): Refusal | undefined {
  const scope = authorization.kind === 'missing' ? authorization.scope : undefined
  if (isRefusal(status)) {
    const bearer = parseBearerChallenge(serverChallenge?.wwwAuthenticate)
    if (
      status === 401 &&
      bearer?.kind === 'invalid_token' &&
      serverChallenge?.connection?.kind === 'oauth'
    ) {
      return {
        status: 401,
        hint: 'Cloudflare rejected this connection’s access token (`invalid_token`). Reconnect to sign in again.',
        scope: undefined,
        filtered: false
      }
    }
    if (
      status === 403 &&
      bearer?.kind === 'insufficient_scope' &&
      serverChallenge?.connection?.kind === 'oauth'
    ) {
      const hasCatalogScope = (candidate: string) =>
        serverChallenge.scopeCatalog
          ? serverChallenge.scopeCatalog.hasCatalogScope(candidate)
          : isCatalogScope(candidate)
      const labelForScope = (candidate: string) =>
        serverChallenge.scopeCatalog
          ? serverChallenge.scopeCatalog.scopeLabel(candidate)
          : scopeLabel(candidate)

      // MCP's OAuth authorization server enforces its supported scope catalog
      // (dynamically refreshed from Gauss `/oauth/scopes` with static fallback),
      // so never challenge for a scope outside the catalog (/authorize would
      // reject it), and never fall back to static OpenAPI inference once
      // Cloudflare has authoritatively named the scope(s).
      const unsupported = bearer.scopes.filter((candidate) => !hasCatalogScope(candidate))
      if (unsupported.length > 0) {
        const names = unsupported.map((candidate) => `\`${candidate}\``).join(', ')
        return {
          status: 403,
          hint:
            unsupported.length === 1
              ? `Cloudflare requires the ${names} scope for this endpoint, which this MCP server cannot request yet. Connect with an API token that has the required permission instead.`
              : `Cloudflare requires the ${names} scopes for this endpoint, which this MCP server cannot request yet. Connect with an API token that has the required permissions instead.`,
          scope: undefined,
          filtered: false
        }
      }
      const heldScopes = serverChallenge.connection.scopes
      const missingScopes = bearer.scopes.filter((candidate) => !heldScopes.includes(candidate))
      if (missingScopes.length === 0) {
        const labels = bearer.scopes.map(labelForScope).join(', ')
        return {
          status: 403,
          hint: `Cloudflare refused this request with \`insufficient_scope\` for ${labels}, even though this connection already holds ${bearer.scopes.length === 1 ? 'it' : 'them'}, so reconnecting will not help. Check your role or account access for this resource.`,
          scope: undefined,
          filtered: false
        }
      }
      const missingLabels = missingScopes.map(labelForScope).join(', ')
      return {
        status: 403,
        hint:
          missingScopes.length === 1
            ? `This connection is missing the ${missingLabels} scope required by Cloudflare for this endpoint. Reconnect and grant ${missingLabels}.`
            : `This connection is missing the ${missingLabels} scopes required by Cloudflare for this endpoint. Reconnect and grant ${missingLabels}.`,
        scope: missingScopes.join(' '),
        filtered: false
      }
    }
    if (!refusesCredential(status, body)) {
      return undefined
    }
    return { status, hint: explainRefusal(status, authorization), scope, filtered: false }
  }
  if (
    status >= 200 &&
    status < 300 &&
    isEmptyList(body) &&
    emptyListProvesNothing(method, authorization, permissions)
  ) {
    return { status: 403, hint: explainRefusal(403, authorization), scope, filtered: true }
  }
  return undefined
}

/** An empty list with `result_info` is a couple of hundred bytes; longer bodies aren't read. */
const MAX_EMPTY_LIST_BYTES = 4096

function isJson(response: Response): boolean {
  const type = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
  return type === 'application/json' || type.endsWith('+json')
}

/** Whether a successful response could be a list Cloudflare emptied by permission. */
function mayBeFilteredList(response: Response, connection: Connection, method: string): boolean {
  const length = Number(response.headers.get('content-length') ?? 0)
  return (
    connection.kind === 'oauth' &&
    method.toUpperCase() === 'GET' &&
    response.ok &&
    isJson(response) &&
    !(length > MAX_EMPTY_LIST_BYTES)
  )
}

// oxlint-disable-next-line quality/no-unknown-returns -- Callers narrow this arbitrary response JSON before reading it.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Review a Cloudflare API response for `execute`, which sends arbitrary
 * paths: look the endpoint up in `permissions.json`, and report a refusal the
 * way the sandbox expects it.
 *
 * A 401, or a 403 that refused the credential, keeps its status and body and
 * gains the explanation headers. Any other 403 is returned as it is. A
 * list emptied by permission becomes a 403 with {@link filteredListBody}. Any
 * other response is returned as it is. The catalog is read only for refusals
 * and for successful JSON GETs from OAuth connections. A 403's body is read to
 * decide; a successful body only once the connection is known to hold no scope
 * the endpoint accepts.
 *
 * @param response - Cloudflare's response.
 * @param connection - The credential that made the request.
 * @param method - The request method.
 * @param path - The request path below the API base.
 * @returns The response for the sandbox.
 */
export async function reviewResponse(
  response: Response,
  connection: Connection,
  method: string,
  path: string,
  options?: {
    readonly useServerChallenge?: boolean
    readonly resolveScopeCatalog?: (scopes: ReadonlyArray<string>) => Promise<ScopeCatalogView>
  }
): Promise<Response> {
  const refused = isRefusal(response.status)
  if (!refused && !mayBeFilteredList(response, connection, method)) {
    return response
  }

  const match = findOperation(getPermissionPaths(), method, path)
  // A refusal on a path the spec doesn't list is still explained, from the status alone.
  if (!match && !refused) {
    return response
  }
  const permissions = requestPermissions(method, path, acceptedPermissions(match?.operation))
  const authorization = authorize(
    connection,
    { method, path, template: match?.template, askFor: permissionsToAskFor(method, path) },
    permissions
  )

  if (refused) {
    // A 403 says in its body whether it refused the credential; a 401 always did.
    const text = response.status === 403 ? await response.text() : undefined
    const body = text === undefined ? response.body : text
    const wwwAuthenticate = options?.useServerChallenge
      ? response.headers.get('www-authenticate')
      : undefined
    let scopeCatalog: ScopeCatalogView | undefined
    if (
      options?.useServerChallenge &&
      options.resolveScopeCatalog &&
      response.status === 403 &&
      connection.kind === 'oauth'
    ) {
      const bearer = parseBearerChallenge(wwwAuthenticate)
      if (bearer?.kind === 'insufficient_scope') {
        scopeCatalog = await options.resolveScopeCatalog(bearer.scopes)
      }
    }
    const refusal = refusalFor(
      response.status,
      text === undefined ? undefined : parseJson(text),
      method,
      authorization,
      permissions,
      options?.useServerChallenge ? { wwwAuthenticate, connection, scopeCatalog } : undefined
    )
    return refusal ? withRefusalHeaders(response, body, refusal) : withBody(response, body)
  }
  if (!emptyListProvesNothing(method, authorization, permissions)) {
    return response
  }

  const text = await response.text()
  const refusal = refusalFor(response.status, parseJson(text), method, authorization, permissions)
  if (!refusal) {
    return withBody(response, text)
  }
  const refused403 = new Response(null, {
    status: refusal.status,
    headers: { 'Content-Type': 'application/json' }
  })
  return withRefusalHeaders(refused403, JSON.stringify(filteredListBody()), refusal)
}

/** `response` with `body`, whose stream was read to decide. */
function withBody(response: Response, body: BodyInit | null): Response {
  const headers = new Headers(response.headers)
  headers.delete(REFUSAL_HINT_HEADER)
  headers.delete(MISSING_SCOPE_HEADER)
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

function withRefusalHeaders(response: Response, body: BodyInit | null, refusal: Refusal): Response {
  const headers = new Headers(response.headers)
  headers.set(REFUSAL_HINT_HEADER, encodeURIComponent(refusal.hint))
  if (refusal.scope) {
    headers.set(MISSING_SCOPE_HEADER, refusal.scope)
  } else {
    headers.delete(MISSING_SCOPE_HEADER)
  }
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}
