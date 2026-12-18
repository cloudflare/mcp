import { insufficientScope } from '@cloudflare/workers-oauth-provider'
import type { OAuthResourceAuth } from '@cloudflare/workers-oauth-provider'
import { REQUIRED_SCOPES } from './auth/scopes'

/** Scopes every connection needs. A challenge names them too; `offline_access` isn't a resource scope. */
const BASELINE_SCOPES = REQUIRED_SCOPES.filter((scope) => scope !== 'offline_access')

const CONJUNCTION = new Intl.ListFormat('en', { type: 'conjunction' })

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
  readonly #missingScopes = new Set<string>()
  #response: Response | undefined

  /**
   * @param auth - The verified provider-issued token, or `undefined` for credentials that can't step up.
   */
  constructor(auth: OAuthResourceAuth | undefined) {
    this.#auth = auth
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
    for (const s of missing) {
      this.#missingScopes.add(s)
    }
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

  /** The missing scopes recorded by {@link require}, in order of first mention. */
  get missingScopes(): ReadonlyArray<string> {
    return [...this.#missingScopes]
  }
}
