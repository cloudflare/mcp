import { createContext, createContextKey } from './context.js'
import type { Context } from './context.js'

/**
 * Vendor-neutral caller identity and authorization metadata attached to a
 * request {@link Context}.
 *
 * Works with OAuth, API keys, external JWTs, or custom middleware. Attach it
 * with {@link withAuth} and read it with {@link authOf}.
 */
export interface AuthContext<Props = unknown> {
  /**
   * Explicit, opaque application-supplied identity for the caller.
   * Omitted unless set explicitly; never derived from `userId` or `clientId`.
   */
  readonly principal?: string
  /**
   * Granted scopes when the credential uses a scope model.
   * `undefined` means no scope model (for example, an API key); `[]` means a
   * scoped grant with zero scopes.
   */
  readonly scopes?: ReadonlyArray<string>
  /** OAuth client ID the credential was issued to, when known. */
  readonly clientId?: string
  /** User ID who approved the grant or owns the credential, when known. */
  readonly userId?: string
  /** Credential expiry time in Unix seconds, when known. */
  readonly expiresAt?: number
  /** Custom application data attached to the authenticated caller. */
  readonly props?: Props
}

const kAuth = createContextKey<AuthContext | undefined>(undefined, { description: 'auth' })

/**
 * Returns the {@link AuthContext} attached to `context`, or `undefined` if the
 * request is unauthenticated.
 */
export function authOf<Props = unknown>(context: Context): AuthContext<Props> | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Callers specify the Props type attached by their auth middleware or grant resolver.
  return context.get(kAuth) as AuthContext<Props> | undefined
}

/**
 * Attaches an {@link AuthContext} to a fresh {@link Context}.
 */
export function withAuth<Props = unknown>(auth: AuthContext<Props>): Context
/**
 * Attaches an {@link AuthContext} to an existing {@link Context} and returns it.
 */
export function withAuth<Props = unknown>(context: Context, auth: AuthContext<Props>): Context
export function withAuth<Props = unknown>(
  contextOrAuth: Context | AuthContext<Props>,
  maybeAuth?: AuthContext<Props>
): Context {
  if ('get' in contextOrAuth) {
    if (maybeAuth === undefined) {
      throw new TypeError('withAuth(context, auth) requires an AuthContext')
    }
    return contextOrAuth.set(kAuth, maybeAuth)
  }
  return createContext().set(kAuth, contextOrAuth)
}
