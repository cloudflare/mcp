import { createContextKey } from '../context.js'
import type { HandleContext } from '../context.js'

/** Verified OAuth grant details attached to a request context. */
export interface AuthContext<Props = unknown> {
  /** Scopes granted to the access token. */
  readonly scopes: ReadonlyArray<string>
  /** OAuth client ID the token was issued to, when known. */
  readonly clientId?: string
  /** User ID who approved the grant, when known. */
  readonly userId?: string
  /** Verified token expiration as Unix seconds, if known. */
  readonly expiresAt?: number
  /** Custom grant data returned by `resolveGrant` or a token validator. */
  readonly props?: Props
}

export const kAuth = createContextKey<AuthContext | undefined>(undefined, {
  description: 'oauth auth'
})

/** Returns the verified OAuth grant for the current call, or `undefined` if unauthenticated. */
export function authOf<Props = unknown>(context: HandleContext): AuthContext<Props> | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Callers specify the Props type stored by their grant resolver or validator.
  return context.get(kAuth) as AuthContext<Props> | undefined
}
