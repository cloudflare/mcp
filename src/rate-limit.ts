import { findOperation } from './api-permissions'
import { isPathParam, pathPrefixes, pathSegments } from './api-path-template'
import { getPermissionPaths } from './isolate-cache'
import { serverRetryDelayMs } from './utils/fetch-retry'

/**
 * Rate limits of the Cloudflare API, as its responses state them, and what
 * this server does about them.
 *
 * Each limit is a token bucket (measured against the API, see AGENTS.md):
 * `Ratelimit-Policy: "default";q=1200;w=300` is a bucket of 1,200 requests that
 * refills in 300 seconds, so 4 a second, and `Ratelimit: "default";r=1147;t=14`
 * says 1,147 are left and the bucket is full again in 14 seconds. An empty
 * bucket is a 429 for every client of the limit, the dashboard included: the
 * shared limit then asks for a 1 second wait, R2's for 300. So the aim is never
 * to empty one:
 *
 * - {@link holdOf} turns a response into a hold: how long requests under the
 *   same limit should wait. Close to empty, long enough for the bucket to
 *   refill to its reserve (pacing). On a 429, as long as Cloudflare asks.
 * - `execute` applies holds inside one run (`src/tools/execute.ts`): it waits
 *   out a short hold, sends a refused request again after it, and doesn't send
 *   a request under a long one, or once the run has waited its budget.
 *   `GlobalOutbound` retries no 429 itself: a wait there is one the run's
 *   other requests and its budget never hear of. At most
 *   {@link MOST_IN_FLIGHT} requests are in flight at once, so a hold reaches
 *   the rest before they are sent. A run that keeps sending held requests is
 *   stopped.
 * - {@link rateLimitHint} tells the agent the wait, on every tool surface.
 *   Nothing is remembered between tool calls.
 */

/**
 * Response header `GlobalOutbound` sets for the `execute` sandbox: the
 * URI-encoded JSON of a {@link RateLimitNotice}.
 */
export const RATE_LIMIT_HEADER = 'X-Cloudflare-MCP-Rate-Limit'

/** Set on a 429 the sandbox answered itself, without sending the request. */
export const NOT_SENT_HEADER = 'X-Cloudflare-MCP-Not-Sent'

/**
 * The longest hold a run waits out, and so the longest pacing wait. Under a
 * longer one the request is not sent: a user is waiting on the tool call.
 */
export const LONGEST_WAIT_MS = 5000

/**
 * The longest a run spends waiting out holds in total. The TypeScript MCP SDK
 * gives up on a tool call after 60 seconds, and a call cut off there returns
 * nothing and may stop between writes. Past this budget a held request is not
 * sent, so the call ends with an error that says how far it got.
 */
const DEFAULT_WAIT_BUDGET_MS = 30_000

let waitBudgetMs = DEFAULT_WAIT_BUDGET_MS

/** The total a run may wait out holds, in ms. */
export function getWaitBudgetMs(): number {
  return waitBudgetMs
}

/** Set the wait budget, or restore the default: for tests, which can't wait 30 seconds. */
export function setWaitBudgetMs(ms: number = DEFAULT_WAIT_BUDGET_MS): void {
  waitBudgetMs = ms
}

/**
 * The most requests a run may have answered "not sent". Code that retries a
 * held request in a loop gets its answer without any I/O, so it would spin
 * until the Worker runs out of CPU or memory (it did, in production). Past
 * this many the run is stopped; code that catches each error of a long loop
 * and carries on stays under it.
 */
export const MOST_UNSENT_REQUESTS = 1000

/**
 * The most requests of one run that wait for Cloudflare's answer at once.
 *
 * A hold only stops requests that have not been sent. Code that sends a few
 * hundred at once (`Promise.all` over R2 objects) has them all in flight before
 * the first 429 comes back, so every one is refused and counted: runs with
 * `limited=125 not_sent=0` in production, about 4,400 refusals in six minutes
 * from one client. Workers' limit of six open connections does not help: each
 * request is its own `GlobalOutbound` invocation. With this cap, at most this
 * many are refused before the rest are held.
 *
 * The number trades those refusals against how long healthy code waits: a
 * hundred requests sent together go out in five rounds. Six, the first value,
 * made a thousand reads take close to a client's 60-second timeout.
 */
export const MOST_IN_FLIGHT = 20

/** How often the sandbox sends a rate-limited request again, after waiting out its hold. */
export const MOST_RETRIES = 3

/**
 * The first wait before sending a request again after a 429 that gives none,
 * as products' own limits do (D1, KV, URL Scanner). It doubles with each retry.
 */
export const FIRST_BACKOFF_MS = 1000

/** The share of a limit's quota kept unused, for the user's other clients and requests in flight. */
const RESERVE_SHARE = 0.05

/** The limit on a user's or account token's requests to every endpoint without its own. */
const SHARED_LIMIT = 'default'

/** One limit a response was counted under. */
export interface Limit {
  /** The limit's name, such as `default` or `rtwo_gw_apigw`. */
  readonly name: string
  /** Requests left in the bucket (`r`). */
  readonly remaining: number
  /** Seconds until the bucket is full again (`t`). */
  readonly refillSeconds: number
  /** The bucket's size (`q`) and the seconds it refills in (`w`), when the policy is sent. */
  readonly policy?: { readonly quota: number; readonly windowSeconds: number }
}

/** A structured-field list of `"name";key=number` items, by name. */
function items(header: string | null): Map<string, Record<string, number>> {
  const byName = new Map<string, Record<string, number>>()
  for (const item of (header ?? '').split(',')) {
    const name = /^\s*"([^"]*)"/.exec(item)?.[1]
    if (name === undefined) {
      continue
    }
    const values: Record<string, number> = {}
    for (const [, key, value] of item.matchAll(/;\s*([a-z]+)=(\d+)/g)) {
      values[key] = Number(value)
    }
    byName.set(name, values)
  }
  return byName
}

/** The limits a response states in `Ratelimit`, with their `Ratelimit-Policy`. */
export function limitsOf(headers: Headers): Array<Limit> {
  const policies = items(headers.get('Ratelimit-Policy'))
  const limits: Array<Limit> = []
  for (const [name, { r, t }] of items(headers.get('Ratelimit'))) {
    if (r === undefined || t === undefined) {
      continue
    }
    const { q, w } = policies.get(name) ?? {}
    const policy = q && w ? { quota: q, windowSeconds: w } : undefined
    limits.push({ name, remaining: r, refillSeconds: t, policy })
  }
  return limits
}

/** How long requests under a limit should wait before the next one is sent. */
export interface Hold {
  /** The limit's name, when the response names it. */
  readonly limit?: string
  readonly waitMs: number
}

/** How long until `limit`'s bucket is back at its reserve, or 0 when it holds more. */
function pacingWaitMs({ remaining, policy }: Limit): number {
  if (!policy) {
    return 0
  }
  const reserve = Math.max(1, Math.ceil(policy.quota * RESERVE_SHARE))
  const secondsPerRequest = policy.windowSeconds / policy.quota
  return Math.max(0, reserve - remaining) * secondsPerRequest * 1000
}

/**
 * The hold a response asks for, if any.
 *
 * - A 429: as long as Cloudflare says, in `Retry-After` or the exhausted
 *   limit's `t`. A product's own 429 that gives no wait (D1, KV, URL Scanner)
 *   asks for none, and `fetchWithRetry` has already backed off for it.
 * - Any other response whose limit is below its reserve: until the bucket has
 *   refilled to it, at most {@link LONGEST_WAIT_MS}. A run then settles at the
 *   rate the bucket refills, 4 requests a second for the shared limit, without
 *   emptying it.
 */
export function holdOf(status: number, headers: Headers, now = Date.now()): Hold | undefined {
  const limits = limitsOf(headers)
  if (status === 429) {
    const waitMs = serverRetryDelayMs(headers, now)
    if (!waitMs) {
      return undefined
    }
    const exhausted = limits
      .filter((limit) => limit.remaining === 0)
      .sort((a, b) => b.refillSeconds - a.refillSeconds)
    // A 429 gives one wait. When it names the shared limit among the exhausted ones, the
    // hold must cover every request, so that limit is the one reported.
    const limit = exhausted.find(({ name }) => name === SHARED_LIMIT) ?? exhausted[0]
    return { limit: limit?.name, waitMs }
  }
  let hold: Hold | undefined
  for (const limit of limits) {
    const waitMs = Math.min(pacingWaitMs(limit), LONGEST_WAIT_MS)
    if (waitMs > (hold?.waitMs ?? 0)) {
      hold = { limit: limit.name, waitMs }
    }
  }
  return hold
}

/**
 * What to tell the agent about a 429, or undefined for any other response.
 * The wait is in headers the agent never sees, so without this it calls again
 * at once and is refused again.
 */
export function rateLimitHint(
  status: number,
  headers: Headers,
  now = Date.now()
): string | undefined {
  if (status !== 429) {
    return undefined
  }
  const hold = holdOf(status, headers, now)
  const named = hold?.limit ? ` (limit "${hold.limit}")` : ''
  return hold
    ? `Cloudflare rate limited this request${named} and asks to wait ${Math.ceil(hold.waitMs / 1000)} seconds. Do not send it again sooner: it will be refused again and count against the limit.`
    : `Cloudflare rate limited this request${named} and did not say for how long. It was already retried with backoff, so wait before sending it again and send fewer requests at a time.`
}

/**
 * The requests a hold applies to: those with `method` whose path below the API
 * base matches `pattern`, or every request when neither is set.
 */
export interface HoldScope {
  readonly method?: string
  /** The source of an anchored regular expression. */
  readonly pattern?: string
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`)
}

/**
 * The requests taken to share a limit with the request `method path`.
 *
 * A response names its limit but not the other endpoints under it, so nothing
 * is guessed: the shared limit covers every request, and any other limit
 * covers only the operation that reported it, on the same account or zone. A
 * limit that covers more costs one refused request per further operation.
 *
 * A parameter may hold slashes, as an R2 object key does, and then the path
 * has more segments than its template
 * (`/r2/buckets/{bucket_name}/objects/{object_name}`). So the operation is
 * the longest leading part of the path that is one ending in a parameter, and
 * its last parameter covers the rest of any path. A request the spec doesn't
 * list is only its own path.
 *
 * @param paths - The spec's operations by path template and method.
 * @param path - The request path below the API base.
 */
export function holdScope(
  limit: string | undefined,
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Matching a limit uses operation keys without depending on their schema payloads.
  paths: Record<string, Record<string, unknown>> | undefined,
  method: string,
  path: string
): HoldScope {
  if (limit === SHARED_LIMIT) {
    return {}
  }
  const segments = pathSegments(path)
  const scoped = segments[1] === 'accounts' || segments[1] === 'zones'
  for (const [shortening, prefix] of pathPrefixes(segments).entries()) {
    const length = segments.length - shortening
    const template = paths ? findOperation(paths, method, prefix)?.template : undefined
    if (!template || (shortening > 0 && !template.endsWith('}'))) {
      continue
    }
    const parts = template.split('/').map((part, index) => {
      // The account or zone is the request's; every other parameter is any value.
      if (scoped && index <= 2) {
        return escapeRegExp(segments[index])
      }
      if (!isPathParam(part)) {
        return escapeRegExp(part)
      }
      return index === length - 1 ? '.+' : '[^/]+'
    })
    return { method: method.toUpperCase(), pattern: `^${parts.join(String.raw`\/`)}\\/?$` }
  }
  return { method: method.toUpperCase(), pattern: `^${escapeRegExp(segments.join('/'))}\\/?$` }
}

/** What `GlobalOutbound` tells the `execute` sandbox about a response's rate limits. */
export interface RateLimitNotice extends HoldScope {
  /**
   * The hold to apply to the requests in scope. A 429 without one gave no
   * wait: the sandbox holds the requests in scope for its own backoff.
   */
  readonly hold?: Hold
  /** What to tell the agent, on a 429. */
  readonly hint?: string
}

/**
 * `response` with its {@link RateLimitNotice} in {@link RATE_LIMIT_HEADER},
 * when it asks for a hold or is a 429. Every 429 gets a scope, with or without
 * a wait. The spec is looked up only for a limit other than the shared one.
 */
export async function withRateLimitNotice(
  response: Response,
  method: string,
  path: string
): Promise<Response> {
  const hold = holdOf(response.status, response.headers)
  const hint = rateLimitHint(response.status, response.headers)
  if (!hold && !hint) {
    return response
  }
  const paths = hold?.limit === SHARED_LIMIT ? undefined : getPermissionPaths()
  const notice: RateLimitNotice = { ...holdScope(hold?.limit, paths, method, path), hold, hint }
  const headers = new Headers(response.headers)
  headers.set(RATE_LIMIT_HEADER, encodeURIComponent(JSON.stringify(notice)))
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}
