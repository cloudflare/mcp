import { z } from 'zod'
import { DERIVED_OAUTH_SCOPES, INTERNAL_OAUTH_SCOPES } from './auth/derived-oauth-scopes'
import { SCOPE_TEMPLATES } from './auth/scopes'
import { isPathParam, pathSegments, withoutPathParams } from './api-path-template'
import type { RefusalClient } from './clients'
import { isolate } from './lib/isolate'

/**
 * Which credential a request carries, as far as Cloudflare permissions go.
 *
 * - `oauth`: a token this server issued. Its scopes are the ones Cloudflare
 *   granted the connection, and `client` names the MCP client for grant steps.
 * - `direct`: a Cloudflare API token or OAuth token passed straight through.
 *   Its permissions are unknown here.
 */
export type Connection =
  | {
      readonly kind: 'oauth'
      readonly scopes: ReadonlyArray<string>
      readonly client?: RefusalClient
    }
  | { readonly kind: 'direct' }

/** A credential whose permissions this server doesn't know. */
export const DIRECT_CONNECTION: Connection = { kind: 'direct' }

/** The GraphQL Analytics API, which the spec doesn't list, as a request `authorize` reads. */
export const GRAPHQL_REQUEST = { method: 'POST', path: '/graphql' } as const

/**
 * The permission each kind of GraphQL Analytics dataset needs: `execute` and
 * the MCP Apps' readers explain and step up a refused query with these.
 */
export const GRAPHQL_PERMISSIONS = {
  zone: ['Analytics Read'],
  account: ['Account Analytics Read']
} as const

// workers-oauth-provider reports a client and scopes only for the tokens it
// issued; for an externally resolved credential it reports neither.
const IssuedTokenAuth = z.object({ clientId: z.string().min(1), scope: z.array(z.string()) })

/**
 * Parse the provider's `ctx.auth` into a {@link Connection}.
 *
 * @param auth - `ctx.auth` from workers-oauth-provider, or nothing.
 * @returns `oauth` with the granted scopes for a provider-issued token, else `direct`.
 */
export function connectionFromAuth(auth: unknown, client?: RefusalClient): Connection {
  const issued = IssuedTokenAuth.safeParse(auth)
  return issued.success
    ? { kind: 'oauth', scopes: issued.data.scope, ...(client && { client }) }
    : DIRECT_CONNECTION
}

const PermissionLabels = z.array(z.string().min(1)).min(1)

/**
 * The API token permissions an operation accepts, from its `x-api-token-group`.
 * Any one of them is enough.
 *
 * @param operation - The operation, or anything carrying its `x-api-token-group`.
 * @returns The permission names, or `undefined` when the spec lists none.
 */
export function acceptedPermissions(
  operation: { readonly 'x-api-token-group'?: unknown } | undefined
): Array<string> | undefined {
  const labels = PermissionLabels.safeParse(operation?.['x-api-token-group'])
  return labels.success ? [...new Set(labels.data)] : undefined
}

const SCOPE_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries({ ...DERIVED_OAUTH_SCOPES, ...INTERNAL_OAUTH_SCOPES }).map(([scope, { name }]) => [
    scope,
    name
  ])
)

/**
 * Whether `scope` is one this server can ask for: in the production OAuth scope catalog, or internal.
 *
 * @param scope - A scope ID.
 * @returns `true` for a catalog scope.
 */
export function isCatalogScope(scope: string): boolean {
  return SCOPE_NAMES.has(scope)
}

/** OAuth scope IDs by permission name. OAuth scopes share API token permission names. */
const SCOPES_BY_PERMISSION: ReadonlyMap<string, ReadonlyArray<string>> = (() => {
  const scopes = new Map<string, Array<string>>()
  for (const [scope, name] of SCOPE_NAMES) {
    scopes.set(name, [...(scopes.get(name) ?? []), scope])
  }
  return scopes
})()

/**
 * Spec permission names that drifted from the catalog's. `/zones` uses the
 * dashboard's "Zone > Zone > Read" style (`Zone Zone Read`, and `Zone Zone
 * Edit` and `Zone DNS Edit` for the Write permissions), and Browser Rendering
 * was renamed Browser Run, so none would otherwise match the scope that covers it.
 */
const PERMISSION_ALIASES: ReadonlyMap<string, string> = new Map([
  ['Zone Zone Read', 'Zone Read'],
  ['Zone Zone Edit', 'Zone Write'],
  ['Zone DNS Edit', 'DNS Write'],
  ['Browser Rendering Read', 'Browser Run Read'],
  ['Browser Rendering Write', 'Browser Run Write']
])

/** The catalog scopes named after a spec permission. */
function scopesForPermission(permission: string): ReadonlyArray<string> {
  return SCOPES_BY_PERMISSION.get(PERMISSION_ALIASES.get(permission) ?? permission) ?? []
}

/** One operation in {@link operationIndex}, its template split once. */
interface IndexedOperation {
  readonly template: string
  readonly parts: ReadonlyArray<string>
  /** Whether each part is a `{param}`. */
  readonly params: ReadonlyArray<boolean>
  readonly operation: unknown
}

/**
 * The operations by lower-case method and segment count, each template split
 * once. Built once per `paths` object: `execute` looks up every refused or
 * possibly filtered response, and splitting ~3,000 templates per lookup made
 * the proxy cost several milliseconds of CPU per request.
 */
const operationIndex = isolate.derived(
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The operation index accepts path tables from multiple generated specs.
  (paths: Record<string, Record<string, unknown>>): Map<string, Array<IndexedOperation>> => {
    const index = new Map<string, Array<IndexedOperation>>()
    for (const [template, item] of Object.entries(paths)) {
      const parts = template.split('/')
      const params = parts.map(isPathParam)
      for (const [verb, operation] of Object.entries(item)) {
        const key = `${verb} ${parts.length}`
        const bucket = index.get(key) ?? []
        bucket.push({ template, parts, params, operation })
        index.set(key, bucket)
      }
    }
    return index
  }
)

/**
 * Find the spec operation a request was sent to.
 *
 * @param paths - Operations by path template and lower-case method. Pass the
 *   same object each time: the lookup index is built once per object.
 * @param method - The request method.
 * @param path - The request path below the API base, such as `/zones/abc/dns_records`.
 * @returns The template and operation that match with the most literal segments.
 */
export function findOperation<Operation>(
  paths: Record<string, Record<string, Operation>>,
  method: string,
  path: string
): { template: string; operation: Operation } | undefined {
  const segments = pathSegments(path)
  const candidates = operationIndex(paths).get(`${method.toLowerCase()} ${segments.length}`) ?? []
  let best: { entry: IndexedOperation; literals: number } | undefined
  for (const entry of candidates) {
    let literals = 0
    let matches = true
    for (let index = 0; index < entry.parts.length && matches; index++) {
      if (entry.params[index]) {
        matches = segments[index] !== ''
      } else if (entry.parts[index] === segments[index]) {
        literals++
      } else {
        matches = false
      }
    }
    if (matches && (!best || literals > best.literals)) {
      best = { entry, literals }
    }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The cached operation comes from the caller's typed paths.
  return best && { template: best.entry.template, operation: best.entry.operation as Operation }
}

const MAX_LISTED = 8

function list(items: ReadonlyArray<string>): string {
  const shown = items.slice(0, MAX_LISTED).join(', ')
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown
}

function scopeLabel(scope: string): string {
  const name = SCOPE_NAMES.get(scope)
  return name ? `\`${scope}\` (${name})` : `\`${scope}\``
}

/**
 * Whether a connection may use an endpoint, as far as its permissions in the
 * spec and the connection's OAuth scopes tell.
 *
 * - `unlisted`: the spec lists no permissions for the endpoint.
 * - `direct`: the credential's permissions are unknown here.
 * - `unreachable`: no OAuth scope covers any permission the endpoint accepts.
 * - `granted`: the connection holds a scope the endpoint accepts.
 * - `missing`: it holds none. `options` would each satisfy the endpoint;
 *   `scope` is the one to ask for, unless none stands out.
 */
export type Authorization =
  | { readonly kind: 'unlisted'; readonly connection: Connection['kind'] }
  | { readonly kind: 'direct'; readonly permissions: ReadonlyArray<string> }
  | { readonly kind: 'unreachable'; readonly permissions: ReadonlyArray<string> }
  | { readonly kind: 'granted'; readonly held: ReadonlyArray<string> }
  | {
      readonly kind: 'missing'
      readonly options: ReadonlyArray<string>
      readonly scope: string | undefined
    }

const SAFE_METHODS = new Set(['GET', 'HEAD'])

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word && !['read', 'write', 'revoke', 'edit'].includes(word))
  )
}

/**
 * The scopes that satisfy `permissions` for a request to `path`: the account or
 * zone variant matching the path when one permission name is both
 * (`access.read` and `zone-access.read`, `account-logs.read` and `logs.read`).
 *
 * `path` is the request path, which always starts with `/accounts` or `/zones`.
 * Forge merges endpoints that exist for both into one
 * `/{account_or_zone}/{account_or_zone_id}/...` template. `src/spec-processor.ts`
 * and `src/forge-tools/plan.ts` split those back, but reading the request keeps
 * this correct without relying on them.
 */
function acceptedScopes(path: string, permissions: ReadonlyArray<string>): Array<string> {
  const [own, other] =
    path.split('/')[1] === 'zones' ? ['zone-', 'account-'] : ['account-', 'zone-']
  const accepted = new Set<string>()
  for (const permission of permissions) {
    const scopes = scopesForPermission(permission)
    const prefixed = scopes.filter((scope) => scope.startsWith(own))
    const variant = prefixed.length > 0 ? prefixed : scopes.filter((s) => !s.startsWith(other))
    for (const scope of variant.length === 1 ? variant : scopes) {
      accepted.add(scope)
    }
  }
  return [...accepted].sort()
}

/**
 * The one scope to ask for: read scopes for GET/HEAD and write scopes
 * otherwise, then the scope whose name shares the most words with the path.
 * Any of them satisfies the endpoint, so this only decides what the user is
 * asked to grant. A tie names none.
 */
function scopeToAskFor(
  method: string,
  path: string,
  options: ReadonlyArray<string>
): string | undefined {
  const reads = SAFE_METHODS.has(method.toUpperCase())
  // Catalog scopes end in `.read`; the internal ones in `:read`.
  const preferred = options.filter((scope) => /[.:]read$/.test(scope) === reads)
  const pool = preferred.length > 0 ? preferred : [...options]
  if (pool.length <= 1) {
    return pool[0]
  }

  const pathWords = words(withoutPathParams(path))
  const ranked = pool
    .map((scope) => ({ scope, overlap: [...words(scope)].filter((w) => pathWords.has(w)).length }))
    .sort((a, b) => b.overlap - a.overlap)
  return ranked[0].overlap > ranked[1].overlap ? ranked[0].scope : undefined
}

/** A request to a Cloudflare API endpoint. */
export interface EndpointRequest {
  /** The request method. */
  readonly method: string
  /** The request path below the API base, such as `/zones/abc/access/apps`. */
  readonly path: string
  /**
   * The endpoint's path template, such as `/{account_or_zone}/{account_or_zone_id}/access/apps`.
   * Defaults to `path` when the endpoint isn't known.
   */
  readonly template?: string
  /**
   * The permissions a step-up should ask for, when narrower than every one the
   * endpoint accepts, such as a zone ruleset phase's own product. Defaults to all.
   */
  readonly askFor?: ReadonlyArray<string>
}

/**
 * Decide whether a connection may use an endpoint.
 *
 * The request path picks the account or zone variant of a scope; the template
 * picks between alternatives by name, without IDs or resource names in the way.
 *
 * @param connection - The credential that made the request.
 * @param request - The method, request path and endpoint template.
 * @param permissions - What the endpoint accepts, from {@link acceptedPermissions}.
 * @returns The decision.
 */
export function authorize(
  connection: Connection,
  { method, path, template = path, askFor }: EndpointRequest,
  permissions: ReadonlyArray<string> | undefined
): Authorization {
  if (!permissions) {
    return { kind: 'unlisted', connection: connection.kind }
  }
  if (connection.kind === 'direct') {
    return { kind: 'direct', permissions }
  }
  const options = acceptedScopes(path, permissions)
  if (options.length === 0) {
    return { kind: 'unreachable', permissions }
  }
  const held = options.filter((scope) => connection.scopes.includes(scope))
  if (held.length > 0) {
    return { kind: 'granted', held }
  }
  const preferred = askFor && acceptedScopes(path, askFor).filter((s) => options.includes(s))
  const pool = preferred && preferred.length > 0 ? preferred : options
  return { kind: 'missing', options, scope: scopeToAskFor(method, template, pool) }
}

/** Whether Cloudflare refused the request. It answers a missing scope with 401 or 403, inconsistently. */
export function isRefusal(status: number): status is 401 | 403 {
  return status === 401 || status === 403
}

const READ_ONLY_TEMPLATE_SCOPES: ReadonlySet<string> = new Set(SCOPE_TEMPLATES['read-only'].scopes)

/** Extra context used to tailor refusal guidance to the caller's client and tool. */
export interface RefusalContext {
  /** Which client is calling, so grant instructions match what the user sees. */
  readonly client?: RefusalClient
  /** True when the refusal happened inside `execute`, where caught errors suppress any prompt. */
  readonly inExecute?: boolean
}

function howToGrantMissingScope(
  authorization: Extract<Authorization, { kind: 'missing' }>,
  context?: RefusalContext
): string {
  const client = context?.client ?? 'other'
  const billingOnly = authorization.options.every((scope) => scope in INTERNAL_OAUTH_SCOPES)
  const billingScope = authorization.scope ?? authorization.options[0]
  const readOnlyCovers = authorization.options.some((scope) => READ_ONLY_TEMPLATE_SCOPES.has(scope))
  const templateChoice = readOnlyCovers ? 'Read only or Full access' : 'Full access'
  const caughtFallback = context?.inExecute
    ? ' (for example, if execute code caught this error), let the call fail without catching the error (with no earlier writes), or'
    : ','

  if (billingOnly) {
    const manual = `open Advanced on Cloudflare’s consent screen, and add \`${billingScope}\``
    if (client === 'chatgpt') {
      return `Billing scopes are not included in Read only or Full access. In ChatGPT, remove and re-add the Cloudflare connector, ${manual}.`
    }
    const prompt =
      client === 'claude'
        ? `In Claude or Claude Code, approve the permission prompt to grant \`${billingScope}\`.`
        : client === 'codex'
          ? `Approve the permission prompt to grant \`${billingScope}\`.`
          : `Approve the permission prompt if your client shows one.`
    return `Billing scopes are not included in Read only or Full access. ${prompt} If no prompt appears${caughtFallback} reconnect, ${manual}.`
  }

  if (client === 'chatgpt') {
    return `In ChatGPT, remove and re-add the Cloudflare connector, then choose ${templateChoice} on Cloudflare’s consent screen.`
  }
  const prompt =
    client === 'claude'
      ? 'In Claude or Claude Code, approve the permission prompt to grant it.'
      : client === 'codex'
        ? 'Approve the permission prompt to grant it.'
        : 'Approve the permission prompt if your client shows one.'
  return `${prompt} If no prompt appears${caughtFallback} reconnect and choose ${templateChoice} on Cloudflare’s consent screen.`
}

/**
 * Explain why Cloudflare refused a request with 401 or 403, and what to do.
 *
 * Cloudflare reports a missing OAuth scope, an endpoint OAuth can't reach, a
 * missing role and a rejected credential all as `10000: Authentication error`
 * or `9109: Unauthorized`, with either status (Workers KV and D1 writes get
 * 401 for a missing scope). That reads like a signed-out connection, so agents
 * ask users to reconnect, which usually changes nothing.
 *
 * So the {@link authorize} decision picks the explanation. The status matters
 * only when it can't: when the spec lists no permissions, and when the
 * connection already holds an accepted scope. Then a 403 is something other
 * than the credential, usually the user's role. A 401 is ambiguous: the core
 * API gateway sends it for a rejected credential, but the edge gateway, which
 * serves KV, D1, Workers AI, Browser Rendering and Workflows, sends 401
 * `10000` for every authorization failure too.
 *
 * @param status - The HTTP status, 401 or 403.
 * @param authorization - The decision for the request, from {@link authorize}.
 * @param context - Client and tool context for per-client scope-grant instructions.
 * @returns Guidance for the agent.
 */
export function explainRefusal(
  status: 401 | 403,
  authorization: Authorization,
  context?: RefusalContext
): string {
  switch (authorization.kind) {
    case 'unlisted':
      if (status === 401) {
        return authorization.connection === 'oauth'
          ? 'Cloudflare did not accept this connection’s credentials. Reconnect to sign in again.'
          : 'Cloudflare did not accept this credential. Check that the API token is valid and has not expired.'
      }
      return 'The API spec lists no permissions for this endpoint. HTTP 403 means the credential was accepted but is not allowed to do this, so reconnecting with the same permissions will not help. Check the endpoint’s documentation.'

    case 'direct': {
      const named = authorization.permissions.map((name) => {
        const ids = scopesForPermission(name)
        return ids.length > 0 ? `${name} (${ids.map((id) => `\`${id}\``).join(' or ')})` : name
      })
      const needs = `This endpoint needs one of these permissions: ${list(named)}. Add one to the token.`
      return status === 401
        ? `${needs} If the token already has one, check that it is valid and has not expired.`
        : needs
    }

    case 'unreachable':
      return `No OAuth scope covers this endpoint, so OAuth connections cannot use it. Connect with an API token that has one of these permissions instead: ${list(authorization.permissions)}.`

    case 'missing':
      return `This connection was not granted a scope this endpoint accepts. Needs one of: ${list(authorization.options.map(scopeLabel))}. ${howToGrantMissingScope(authorization, context)}`

    case 'granted': {
      const has = `This connection already has ${list(authorization.held.map(scopeLabel))}, which this endpoint accepts`
      return status === 401
        ? `${has}. Cloudflare answers 401 both when it rejects the credential and, on routes such as Workers KV and D1, when it refuses the request for another reason: usually the user’s role on the account or zone, or a resource in an account this connection was not granted. Reconnect only if other requests fail with 401 too.`
        : `${has}, so reconnecting will not help. Cloudflare refused for another reason: usually the user’s role on the account or zone, a resource in an account this connection was not granted, or a permission the endpoint needs that the API spec does not list for it.`
    }
  }
}

/**
 * Permissions that the baseline `user:read` and `account:read` scopes, which
 * sit outside the catalog, grant for some endpoints. Measured with a connection
 * holding only those: `/accounts/{account_id}/members` and `/roles` (Account
 * Settings Read), `/memberships` and `/user/invites` (Memberships Read), and
 * `/user` (User Details Read) all answer with data. Other endpoints accepting
 * the same permissions refuse, so these never count as held for a refusal.
 */
const SOMETIMES_BASELINE_PERMISSIONS: ReadonlySet<string> = new Set([
  'Account Settings Read',
  'Memberships Read',
  'User Details Read'
])

/**
 * Whether an empty list a GET returned may only mean that Cloudflare filtered
 * out everything the connection may not see.
 *
 * Cloudflare refuses some endpoints without the permission (D1, KV, R2) but
 * filters the lists of others to what the credential may see: `GET /zones` and
 * `GET /accounts/{account_id}/workers/scripts` without a scope for them answer
 * `200` with an empty `result`. Such a list says nothing about whether there
 * are any, so it is refused instead (see `src/api-refusals.ts`).
 *
 * A list with rows is never doubted, and nor is an endpoint the baseline scopes
 * may grant, so working calls are never refused.
 *
 * @param method - The request method.
 * @param authorization - The decision for the request, from {@link authorize}.
 * @param permissions - What the endpoint accepts, from {@link acceptedPermissions}.
 * @returns `true` when an empty list proves nothing.
 */
export function emptyListProvesNothing(
  method: string,
  authorization: Authorization,
  permissions: ReadonlyArray<string> | undefined
): boolean {
  return (
    method.toUpperCase() === 'GET' &&
    authorization.kind === 'missing' &&
    !permissions?.some((permission) => SOMETIMES_BASELINE_PERMISSIONS.has(permission))
  )
}
