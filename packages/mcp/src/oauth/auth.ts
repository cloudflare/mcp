import { createContextKey } from '../context.js'
import type { Context } from '../context.js'

/** Verified OAuth grant details attached to a request context. */
export interface AuthContext<Props = unknown> {
  /** Scopes granted to the access token. */
  readonly scopes: ReadonlyArray<string>
  /** OAuth client ID the token was issued to, when known. */
  readonly clientId?: string
  /** User ID who approved the grant, when known. */
  readonly userId?: string
  /** Access token expiry time in Unix seconds, when known. */
  readonly expiresAt?: number
  /** Custom grant data returned by `resolveGrant` or a token validator. */
  readonly props?: Props
}

/** Internal context key storing the verified OAuth {@link AuthContext}. */
export const kAuth = createContextKey<AuthContext | undefined>(undefined, {
  description: 'oauth auth'
})

/** Returns the verified OAuth grant for the current call, or `undefined` if unauthenticated. */
export function authOf<Props = unknown>(context: Context): AuthContext<Props> | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Callers specify the Props type stored by their grant resolver or validator.
  return context.get(kAuth) as AuthContext<Props> | undefined
}
