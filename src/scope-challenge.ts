import { insufficientScope } from '@cloudflare/workers-oauth-provider'
import type { OAuthResourceAuth } from '@cloudflare/workers-oauth-provider'
import { z } from 'zod'
import { REQUIRED_SCOPES } from './auth/scopes'

/** Scopes every connection needs. A challenge names them too; `offline_access` isn't a resource scope. */
const BASELINE_SCOPES = REQUIRED_SCOPES.filter((scope) => scope !== 'offline_access')

const CONJUNCTION = new Intl.ListFormat('en', { type: 'conjunction' })

const SCOPE_CHALLENGE_PREFIX = 'oauth:scope-challenge:v1'
/** Keep challenged-scope memory long enough to cover a step-up round-trip and retries, but expire so future sessions can retry after role/client changes. */
export const SCOPE_CHALLENGE_TTL_SECONDS = 600

const ChallengedScopesRecord = z.object({
  scopes: z.array(z.string().min(1))
})

/** The OAuth client + user identity used to track challenged scopes across step-up tokens. */
export interface ScopeChallengeSubject {
  readonly clientId: string
  readonly userId: string
}

/** KV binding and subject identity for tracking unfulfilled step-up challenges across requests. */
export interface ScopeChallengeTracker extends ScopeChallengeSubject {
  readonly kv: KVNamespace
}

function challengedScopesKey(subject: ScopeChallengeSubject): string {
  return `${SCOPE_CHALLENGE_PREFIX}:${subject.clientId}:${subject.userId}`
}

async function readChallengedScopes(kv: KVNamespace, key: string): Promise<Array<string>> {
  const parsed = ChallengedScopesRecord.safeParse(await kv.get(key, 'json'))
  return parsed.success ? parsed.data.scopes : []
}

/**
 * Record a step-up challenge for `scope` unless one was already issued recently
 * for the same OAuth client and user without being granted.
 *
 * Returns `true` when the caller should issue the `insufficient_scope`
 * challenge, or `false` when `scope` was already challenged and still is not
 * held (so re-challenging would trap the user in a loop).
 *
 * Fails open (`true`) on KV read/write errors so transient storage failures do
 * not block legitimate first-time step-ups.
 */
export async function claimScopeChallenge(
  kv: KVNamespace,
  subject: ScopeChallengeSubject,
  scope: string
): Promise<boolean> {
  const key = challengedScopesKey(subject)
  try {
    const existing = await readChallengedScopes(kv, key)
    if (existing.includes(scope)) {
      return false
    }
    await kv.put(key, JSON.stringify({ scopes: [...existing, scope] }), {
      expirationTtl: SCOPE_CHALLENGE_TTL_SECONDS
    })
    return true
  } catch (error) {
    console.warn('Scope challenge tracker: failed to record challenge in KV', error)
    return true
  }
}

/**
 * Forget previously challenged scopes that have now been granted to the user on
 * this client, so a later reconnect without them can trigger a fresh step-up.
 */
export async function clearGrantedScopeChallenges(
  kv: KVNamespace,
  subject: ScopeChallengeSubject,
  granted: ReadonlyArray<string>
): Promise<void> {
  if (granted.length === 0) {
    return
  }
  const key = challengedScopesKey(subject)
  try {
    const existing = await readChallengedScopes(kv, key)
    if (existing.length === 0) {
      return
    }
    const grantedSet = new Set(granted)
    const remaining = existing.filter((scope) => !grantedSet.has(scope))
    if (remaining.length === existing.length) {
      return
    }
    if (remaining.length === 0) {
      await kv.delete(key)
    } else {
      await kv.put(key, JSON.stringify({ scopes: remaining }), {
        expirationTtl: SCOPE_CHALLENGE_TTL_SECONDS
      })
    }
  } catch (error) {
    console.warn('Scope challenge tracker: failed to clear granted scopes in KV', error)
  }
}

/** Message appended when a step-up challenge for `scope` was already issued and still not granted. */
export function ungrantedScopeMessage(scope: string): string {
  return `This connection already requested the \`${scope}\` scope in a previous authorization challenge, and it still was not granted. Re-authorizing again will not help. Your MCP client may not have requested it, your Cloudflare user may lack the role to grant it on this account, or it may have been deselected during consent. Grant \`${scope}\` manually, connect with a Cloudflare API token that has this permission, or manage this resource in the Cloudflare dashboard.`
}

/** The `_meta` key clients with `scopeChallenge: 'tool'` read a challenge from (see `src/clients.ts`). */
export const WWW_AUTHENTICATE_META_KEY = 'mcp/www_authenticate'

/**
 * The `insufficient_scope` step-up challenge for one MCP request.
 *
 * A tool whose Cloudflare request was refused for a missing OAuth scope
 * records it here and puts the challenge in its result's `_meta`, or an events
 * method in its error's `data`. The handler then answers with the HTTP `403`
 * instead, unless the client's behavior in `src/clients.ts` says it reads tool
 * result challenges. Only calls that can be retried safely record a scope.
 */
export class ScopeChallenge {
  readonly #auth: OAuthResourceAuth | undefined
  readonly #tracker: ScopeChallengeTracker | undefined
  #response: Response | undefined

  /**
   * @param auth - The verified provider-issued token, or `undefined` for credentials that can't step up.
   * @param tracker - Optional KV-backed tracker to avoid re-challenging ungranted scopes.
   */
  constructor(auth: OAuthResourceAuth | undefined, tracker?: ScopeChallengeTracker) {
    this.#auth = auth
    this.#tracker = tracker
  }

  /**
   * Check and record that this connection is about to be challenged for `scope`.
   *
   * Returns `false` when the same client + user was already challenged for
   * `scope` recently and still does not hold it.
   */
  async claim(scope: string): Promise<boolean> {
    if (!this.#auth || !this.#tracker) {
      return true
    }
    return claimScopeChallenge(this.#tracker.kv, this.#tracker, scope)
  }

  /**
   * Record that this request needs `scope`, and any `more` scopes.
   *
   * The challenge names every scope the connection already holds as well as
   * the missing ones. The spec makes accumulating scopes the client's job, but
   * Codex re-authorizes with exactly the challenged scopes, and Claude asks
   * servers to list everything the user still needs. Because a new grant
   * replaces the old one, naming only the missing scope would drop the rest.
   * Naming several missing scopes lets an operation that needs them all ask
   * the user once.
   *
   * @param scope - The missing OAuth scope.
   * @param more - Further missing scopes.
   * @returns The `WWW-Authenticate` value, for the tool result's `_meta`, or
   *   `undefined` when the credential can't step up.
   */
  require(scope: string, ...more: ReadonlyArray<string>): string | undefined {
    if (!this.#auth) {
      return undefined
    }
    const held = this.#auth.scope.filter((granted) => granted !== 'offline_access')
    const missing = [scope, ...more]
    const response = insufficientScope(
      this.#auth,
      [...BASELINE_SCOPES, ...held, ...missing],
      `This operation needs the ${CONJUNCTION.format(missing)} ${missing.length === 1 ? 'scope' : 'scopes'}`
    )
    this.#response ??= response
    return response.headers.get('WWW-Authenticate') ?? undefined
  }

  /** The `403 insufficient_scope` response, once a tool call has required a scope. */
  get response(): Response | undefined {
    return this.#response
  }
}
