/** JSON value from a token endpoint response. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | JsonObject

/** JSON object from a token endpoint response. */
export interface JsonObject {
  readonly [key: string]: JsonValue
}

/**
 * Client credential format for an OAuth 2.0 token endpoint.
 *
 * - `'basic'`: HTTP Basic header (`client_secret_basic`).
 * - `'body'`: `client_id` and `client_secret` in the form body (`client_secret_post`).
 * - `'none'`: public client (`client_id` in the form body, no secret, PKCE).
 */
export type AuthStyle = 'basic' | 'body' | 'none'

/** OAuth 2.0 provider endpoints and request format. */
export interface OAuth2Endpoint {
  /** Authorization endpoint URL, such as `https://github.com/login/oauth/authorize`. */
  readonly authorizationUrl: string
  /** Token endpoint URL, such as `https://github.com/login/oauth/access_token`. */
  readonly tokenUrl: string
  /**
   * Client credential format for the token endpoint.
   * Defaults to `'basic'` when `clientSecret` is set, and `'none'` otherwise.
   */
  readonly authStyle?: AuthStyle
  /** Separator between scopes in the authorization URL. Defaults to `' '`. */
  readonly scopeDelimiter?: string
  /** Sends PKCE S256 parameters when true. Defaults to `true`. */
  readonly pkce?: boolean
  /** Extra query parameters added to every authorization URL (for example, `access_type` or `audience`). */
  readonly authParams?: Readonly<Record<string, string>>
  /** Extra form fields added to every token request. */
  readonly tokenParams?: Readonly<Record<string, string>>
}

/** Configuration for {@link oauth2}. */
export interface OAuth2Config extends OAuth2Endpoint {
  /** Client ID registered with the upstream provider. */
  readonly clientId: string
  /** Client secret registered with the upstream provider. Omit for public PKCE clients. */
  readonly clientSecret?: string
  /**
   * Extra scopes requested from the upstream provider on every sign-in, such as `offline_access`.
   * MCP clients do not receive these scopes.
   */
  readonly scopes?: ReadonlyArray<string>
  /** Custom `fetch` for token endpoint calls (custom headers, retries, or tests). */
  readonly fetch?: typeof fetch
}

/** Token returned by an upstream OAuth 2.0 provider. */
export interface OAuth2Token {
  readonly accessToken: string
  /** Token scheme reported by the provider, such as `'Bearer'`. */
  readonly tokenType?: string
  readonly refreshToken?: string
  /** Access token expiry time in Unix seconds. */
  readonly expiresAt?: number
  /** Scopes returned by the token endpoint, omitted if missing or empty. */
  readonly scopes?: ReadonlyArray<string>
  /**
   * Parsed fields from the token response (such as `id_token`, `instance_url`, or `workspace_id`).
   * Available during sign-in and removed before saving the grant to KV.
   */
  readonly raw?: JsonObject
}

/** Parameters for {@link OAuth2Client.authorizeUrl}. */
export interface AuthorizeUrlInput {
  readonly redirectUri: string
  readonly state: string
  readonly scopes: ReadonlyArray<string>
  readonly codeChallenge?: string
}

/** Parameters for {@link OAuth2Client.exchange}. */
export interface ExchangeInput {
  readonly code: string
  readonly redirectUri: string
  readonly codeVerifier?: string
}

/**
 * Upstream OAuth 2.0 client. Create one with {@link oauth2}, or implement
 * this interface directly for a custom provider.
 */
export interface OAuth2Client {
  /** Sends PKCE S256 parameters when true. Defaults to `true`. */
  readonly pkce?: boolean
  authorizeUrl(input: AuthorizeUrlInput): URL
  exchange(input: ExchangeInput): Promise<OAuth2Token>
  refresh?(token: OAuth2Token): Promise<OAuth2Token>
}

/** Upstream error codes that mean the user's grant is dead and should be revoked. */
const TERMINAL_ERRORS: ReadonlySet<string> = new Set([
  'invalid_grant',
  'bad_refresh_token',
  'token_revoked',
  'account_inactive'
])

/** Error thrown when an upstream token endpoint rejects or fails a request. */
export class OAuth2Error extends Error {
  /** OAuth error code, or `'HTTP <status>'` when the provider returned no code. */
  readonly code: string
  /** HTTP status returned by the upstream token endpoint. */
  readonly status: number
  /** Value of the upstream `Retry-After` header, if present. */
  readonly retryAfter?: string
  /** True when the failure invalidates the user's grant and it should be revoked. */
  readonly terminal: boolean

  constructor(
    code: string,
    options: {
      readonly status: number
      readonly description?: string
      readonly retryAfter?: string
      readonly terminal: boolean
    }
  ) {
    super(options.description ? `${code}: ${options.description}` : code)
    this.name = 'OAuth2Error'
    this.code = code
    this.status = options.status
    if (options.retryAfter !== undefined) {
      this.retryAfter = options.retryAfter
    }
    this.terminal = options.terminal
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** Generates a PKCE verifier and its S256 challenge (RFC 7636). */
export async function pkce(): Promise<{ readonly verifier: string; readonly challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return { verifier, challenge: base64Url(new Uint8Array(digest)) }
}

/** Encodes a credential component per RFC 6749 §2.3.1 (`application/x-www-form-urlencoded`). */
export function formEscape(value: string): string {
  return new URLSearchParams([['', value]]).toString().slice(1)
}

/** Builds an HTTP Basic authorization header per RFC 6749 §2.3.1. */
export function basicAuthHeader(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${formEscape(clientId)}:${formEscape(clientSecret)}`)}`
}

/** Combines `first` and `second` without duplicates, preserving order. */
export function unionScopes(
  first: ReadonlyArray<string>,
  second: ReadonlyArray<string>
): Array<string> {
  const scopes = [...first]
  for (const scope of second) {
    if (!scopes.includes(scope)) {
      scopes.push(scope)
    }
  }
  return scopes
}

/** Returns an {@link OAuth2Client} from a plain config or existing client. */
export function toOAuth2Client(upstream: OAuth2Config | OAuth2Client): OAuth2Client {
  return 'authorizeUrl' in upstream ? upstream : oauth2(upstream)
}

/** Parses `expires_in` whether given as a JSON number or numeric string. */
export function parseExpiresIn(value: JsonValue | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return undefined
}

/** Splits a space- or comma-delimited scope string; returns `undefined` for empty strings. */
export function parseScopes(value: JsonValue | undefined): Array<string> | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const scopes = value.split(/[\s,]+/).filter(Boolean)
  return scopes.length > 0 ? scopes : undefined
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTerminalError(status: number, code: string, hasErrorCode: boolean): boolean {
  if (TERMINAL_ERRORS.has(code)) {
    return true
  }
  // A bare HTTP 400 without an OAuth `error` code keeps its historical meaning so a
  // dead refresh token still revokes, while explicit client/config errors
  // (`invalid_client`, `unauthorized_client`, HTTP 401) preserve user grants.
  return !hasErrorCode && status === 400
}

/** Parses a JSON or `application/x-www-form-urlencoded` token endpoint response body. */
export async function parseTokenBody(response: Response): Promise<JsonObject> {
  const text = await response.text()
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const entries: Record<string, JsonValue> = {}
    for (const [key, value] of new URLSearchParams(text)) {
      entries[key] = value
    }
    return entries
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    const retryAfter = response.headers.get('retry-after') ?? undefined
    throw new OAuth2Error(`HTTP ${response.status} without a JSON body`, {
      status: response.status,
      ...(retryAfter !== undefined && { retryAfter }),
      terminal: false
    })
  }
  return isJsonObject(parsed) ? parsed : {}
}

/** Converts a parsed token endpoint response into an {@link OAuth2Token} or throws {@link OAuth2Error}. */
export function tokenFromResponse(response: Response, body: JsonObject): OAuth2Token {
  const retryAfter = response.headers.get('retry-after') ?? undefined
  // GitHub and Slack may report errors with HTTP 200 and an `error` field.
  if (
    !response.ok ||
    typeof body.error === 'string' ||
    typeof body.access_token !== 'string' ||
    body.access_token.length === 0
  ) {
    const errorCode =
      typeof body.error === 'string' && body.error.length > 0 ? body.error : undefined
    const code = errorCode ?? `HTTP ${response.status}`
    const description =
      typeof body.error_description === 'string' ? body.error_description : undefined
    throw new OAuth2Error(code, {
      status: response.status,
      ...(description !== undefined && { description }),
      ...(retryAfter !== undefined && { retryAfter }),
      terminal: isTerminalError(response.status, code, errorCode !== undefined)
    })
  }
  const expiresIn = parseExpiresIn(body.expires_in)
  const tokenType =
    typeof body.token_type === 'string' && body.token_type.length > 0 ? body.token_type : undefined
  const refreshToken =
    typeof body.refresh_token === 'string' && body.refresh_token.length > 0
      ? body.refresh_token
      : undefined
  const scopes = parseScopes(body.scope)
  return {
    accessToken: body.access_token,
    ...(tokenType !== undefined && { tokenType }),
    ...(refreshToken !== undefined && { refreshToken }),
    ...(expiresIn !== undefined && { expiresAt: Math.floor(Date.now() / 1000) + expiresIn }),
    ...(scopes !== undefined && { scopes }),
    raw: body
  }
}

/**
 * Creates a standard OAuth 2.0 upstream client.
 *
 * Uses HTTP Basic auth when `clientSecret` is set and public PKCE otherwise.
 * Accepts JSON or form-encoded token responses, numeric or string `expires_in`,
 * and space- or comma-separated scopes.
 */
export function oauth2(config: OAuth2Config): OAuth2Client {
  const send = config.fetch ?? fetch
  const style: AuthStyle =
    config.authStyle ?? (config.clientSecret !== undefined ? 'basic' : 'none')
  const usePkce = config.pkce ?? true
  const delimiter = config.scopeDelimiter ?? ' '

  async function postToken(parameters: Record<string, string>): Promise<OAuth2Token> {
    const body = new URLSearchParams({ ...config.tokenParams, ...parameters })
    const headers = new Headers({
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded'
    })
    if (style === 'basic') {
      headers.set('authorization', basicAuthHeader(config.clientId, config.clientSecret ?? ''))
    } else if (style === 'body') {
      body.set('client_id', config.clientId)
      if (config.clientSecret !== undefined) {
        body.set('client_secret', config.clientSecret)
      }
    } else {
      body.set('client_id', config.clientId)
    }
    const response = await send(config.tokenUrl, { method: 'POST', headers, body })
    const parsed = await parseTokenBody(response)
    return tokenFromResponse(response, parsed)
  }

  return {
    pkce: usePkce,

    authorizeUrl({ redirectUri, state, scopes, codeChallenge }) {
      const location = new URL(config.authorizationUrl)
      location.searchParams.set('response_type', 'code')
      location.searchParams.set('client_id', config.clientId)
      location.searchParams.set('redirect_uri', redirectUri)
      location.searchParams.set('state', state)
      if (usePkce && codeChallenge !== undefined) {
        location.searchParams.set('code_challenge', codeChallenge)
        location.searchParams.set('code_challenge_method', 'S256')
      }
      const allScopes = unionScopes(scopes, config.scopes ?? [])
      if (allScopes.length > 0) {
        location.searchParams.set('scope', allScopes.join(delimiter))
      }
      if (config.authParams) {
        for (const [key, value] of Object.entries(config.authParams)) {
          location.searchParams.set(key, value)
        }
      }
      return location
    },

    exchange({ code, redirectUri, codeVerifier }) {
      return postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        ...(usePkce && codeVerifier !== undefined && { code_verifier: codeVerifier })
      })
    },

    async refresh(token) {
      if (!token.refreshToken) {
        throw new OAuth2Error('invalid_grant', {
          status: 400,
          description: 'No refresh token available',
          terminal: true
        })
      }
      const next = await postToken({
        grant_type: 'refresh_token',
        refresh_token: token.refreshToken
      })
      return {
        ...(next.refreshToken === undefined && { refreshToken: token.refreshToken }),
        ...next
      }
    }
  }
}
