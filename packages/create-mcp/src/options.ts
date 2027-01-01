import { basename, resolve } from 'node:path'

/** The authentication flows a new project can start with. */
export const AUTH_FLOWS = ['none', 'oauth', 'bearer'] as const
export type AuthFlow = (typeof AUTH_FLOWS)[number]

export const AUTH_FLOW_LABELS: Readonly<Record<AuthFlow, string>> = {
  none: 'None: a public server',
  oauth: 'OAuth: users sign in with your OAuth 2.0 provider',
  bearer: 'Bearer token: clients send their own API token, forwarded to the API'
}

export const PACKAGE_MANAGERS = ['pnpm', 'npm', 'yarn', 'bun'] as const
export type PackageManager = (typeof PACKAGE_MANAGERS)[number]

/** The upstream OAuth 2.0 provider, for the `oauth` flow. Unset URLs are left for SETUP.md. */
export interface OAuthSettings {
  readonly authorizeUrl: string | undefined
  readonly tokenUrl: string | undefined
  readonly scopes: ReadonlyArray<string>
}

/** Every choice that shapes a new project. */
export interface ProjectOptions {
  /** The directory to create, as given. */
  readonly directory: string
  /** The Worker's name, which the MCP server reports too. */
  readonly name: string
  /** A path or http(s) URL of an OpenAPI document, or `undefined` for none. */
  readonly openapi: string | undefined
  /** The API's base URL, if known. */
  readonly baseUrl: string | undefined
  readonly auth: AuthFlow
  /** Set for the `oauth` flow only. */
  readonly oauth: OAuthSettings | undefined
  readonly packageManager: PackageManager
  readonly install: boolean
  /** Write into a directory that isn't empty. */
  readonly force: boolean
}

/** Choices passed as flags; any of them may be missing. */
export interface Flags {
  readonly directory?: string
  readonly name?: string
  /** A path, a URL, or `none`. */
  readonly openapi?: string
  readonly baseUrl?: string
  readonly auth?: string
  readonly oauthAuthorizeUrl?: string
  readonly oauthTokenUrl?: string
  readonly oauthScopes?: string
  readonly packageManager?: string
  readonly install?: boolean
  readonly force?: boolean
}

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Why `name` can't name a Worker, or `undefined` when it can. */
export function nameProblem(name: string): string | undefined {
  return WORKER_NAME.test(name)
    ? undefined
    : 'Use 1-63 lowercase letters, digits and dashes, starting and ending with a letter or digit'
}

/** A Worker name from a directory: its last segment, lowercased, with other characters as dashes. */
export function nameFromDirectory(directory: string): string {
  const name = basename(resolve(directory))
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replaceAll(/^-|-$/g, '')
    .slice(0, 63)
    .replace(/-$/, '')
  return name === '' ? 'mcp-server' : name
}

/** Why `value` isn't an absolute http(s) URL, or `undefined` when it is. */
export function urlProblem(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return `${value} is not a URL`
  }
  return url.protocol === 'https:' || url.protocol === 'http:'
    ? undefined
    : `${value} is not an http(s) URL`
}

export function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

/** Scopes from a comma- or space-separated list, without duplicates. */
export function parseScopes(value: string | undefined): Array<string> {
  return [...new Set((value ?? '').split(/[\s,]+/).filter((scope) => scope !== ''))]
}

export function isAuthFlow(value: string): value is AuthFlow {
  return (AUTH_FLOWS as ReadonlyArray<string>).includes(value)
}

export function isPackageManager(value: string): value is PackageManager {
  return (PACKAGE_MANAGERS as ReadonlyArray<string>).includes(value)
}

/** The package manager running this command, from `npm_config_user_agent`, else pnpm. */
export function detectPackageManager(userAgent: string | undefined): PackageManager {
  const name = userAgent?.split('/', 1)[0]
  return name !== undefined && isPackageManager(name) ? name : 'pnpm'
}

/** What's wrong with the flags, whichever mode reads them. */
export function flagProblems(flags: Flags): Array<string> {
  const problems: Array<string> = []
  if (flags.name !== undefined) {
    const problem = nameProblem(flags.name)
    if (problem) {
      problems.push(`--name ${flags.name}: ${problem}`)
    }
  }
  if (flags.auth !== undefined && !isAuthFlow(flags.auth)) {
    problems.push(`--auth ${flags.auth}: use one of ${AUTH_FLOWS.join(', ')}`)
  }
  if (flags.packageManager !== undefined && !isPackageManager(flags.packageManager)) {
    problems.push(
      `--package-manager ${flags.packageManager}: use one of ${PACKAGE_MANAGERS.join(', ')}`
    )
  }
  for (const [flag, value] of [
    ['--base-url', flags.baseUrl],
    ['--oauth-authorize-url', flags.oauthAuthorizeUrl],
    ['--oauth-token-url', flags.oauthTokenUrl]
  ] as const) {
    const problem = value === undefined ? undefined : urlProblem(value)
    if (problem) {
      problems.push(`${flag}: ${problem}`)
    }
  }
  if (flags.openapi !== undefined && isUrl(flags.openapi)) {
    const problem = urlProblem(flags.openapi)
    if (problem) {
      problems.push(`--openapi: ${problem}`)
    }
  }
  const oauthFlags = [flags.oauthAuthorizeUrl, flags.oauthTokenUrl, flags.oauthScopes]
  if (flags.auth !== 'oauth' && oauthFlags.some((value) => value !== undefined)) {
    problems.push('--oauth-* flags need --auth oauth')
  }
  return problems
}

export type Resolution =
  | { readonly ok: true; readonly options: ProjectOptions }
  | { readonly ok: false; readonly problems: ReadonlyArray<string> }

/**
 * Options for agent mode, which asks nothing: the directory, `--openapi` and
 * `--auth` must be passed, so an agent decides them rather than inheriting a
 * default. Everything else has one.
 */
export function resolveAgentOptions(flags: Flags, userAgent: string | undefined): Resolution {
  const problems = flagProblems(flags)
  if (flags.directory === undefined) {
    problems.push('Pass the directory to create, such as `my-mcp-server`')
  }
  if (flags.openapi === undefined) {
    problems.push(
      '--openapi is required: a path or URL of an OpenAPI 3.x or Swagger 2.0 document, or `none`'
    )
  }
  if (flags.auth === undefined) {
    problems.push(`--auth is required: one of ${AUTH_FLOWS.join(', ')}`)
  }
  const { directory, openapi, auth } = flags
  const packageManager = flags.packageManager ?? detectPackageManager(userAgent)
  if (
    problems.length > 0 ||
    directory === undefined ||
    openapi === undefined ||
    auth === undefined ||
    !isAuthFlow(auth) ||
    !isPackageManager(packageManager)
  ) {
    return { ok: false, problems }
  }
  return {
    ok: true,
    options: {
      directory,
      name: flags.name ?? nameFromDirectory(directory),
      openapi: openapi === 'none' ? undefined : openapi,
      baseUrl: flags.baseUrl,
      auth,
      oauth:
        auth === 'oauth'
          ? {
              authorizeUrl: flags.oauthAuthorizeUrl,
              tokenUrl: flags.oauthTokenUrl,
              scopes: parseScopes(flags.oauthScopes)
            }
          : undefined,
      packageManager,
      install: flags.install ?? true,
      force: flags.force ?? false
    }
  }
}
