import { cancel, confirm, isCancel, log, select, spinner, text } from '@clack/prompts'
import { resolve } from 'node:path'
import { loadOpenApi } from './openapi.js'
import type { OpenApiDocument } from './openapi.js'
import {
  AUTH_FLOWS,
  AUTH_FLOW_LABELS,
  PACKAGE_MANAGERS,
  detectPackageManager,
  isAuthFlow,
  isPackageManager,
  isUrl,
  nameFromDirectory,
  parseScopes,
  urlProblem
} from './options.js'
import type { AuthFlow, Flags, OAuthSettings, PackageManager, ProjectOptions } from './options.js'
import { isEmptyDirectory } from './write.js'

/** Thrown when the user cancels a prompt. */
export class Cancelled extends Error {
  override readonly name = 'Cancelled'

  constructor() {
    super('Cancelled')
  }
}

export function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'Cancelled'
}

/** A prompt's answer. Throws {@link Cancelled} when the user cancelled it. */
function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) {
    cancel('Cancelled. Nothing was written.')
    throw new Cancelled()
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Prompts answer a value or the cancel symbol, which isCancel ruled out.
  return value as Exclude<T, symbol>
}

function optionalUrl(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : urlProblem(value.trim())
}

function trimmed(value: string): string | undefined {
  return value.trim() === '' ? undefined : value.trim()
}

export interface PromptContext {
  readonly cwd: string
  readonly userAgent: string | undefined
}

/**
 * Asks for every choice the flags leave out, starting with the API's
 * specification and authentication. Throws {@link Cancelled} if the user
 * cancels.
 */
export async function promptOptions(
  flags: Flags,
  context: PromptContext
): Promise<{ readonly options: ProjectOptions; readonly document: OpenApiDocument | undefined }> {
  const directory =
    flags.directory ??
    answer(
      await text({
        message: 'Where should the project go?',
        placeholder: 'my-mcp-server',
        defaultValue: 'my-mcp-server'
      })
    )
  let force = flags.force ?? false
  if (!force && !(await isEmptyDirectory(resolve(context.cwd, directory)))) {
    force = answer(
      await confirm({
        message: `${directory} isn't empty. Write the project into it anyway?`,
        initialValue: false
      })
    )
    if (!force) {
      cancel('Cancelled. Nothing was written.')
      throw new Cancelled()
    }
  }

  const document = await promptDocument(flags.openapi, context.cwd)

  let baseUrl = flags.baseUrl
  if (baseUrl === undefined && document) {
    baseUrl = trimmed(
      answer(
        await text({
          message: "The API's base URL (leave empty to set it later)",
          placeholder: 'https://api.example.com/v1',
          initialValue: document.baseUrl ?? '',
          validate: optionalUrl
        })
      )
    )
  }

  const auth: AuthFlow =
    flags.auth !== undefined && isAuthFlow(flags.auth)
      ? flags.auth
      : answer(
          await select<AuthFlow>({
            message: 'How should users authenticate?',
            options: AUTH_FLOWS.map((flow) => ({ value: flow, label: AUTH_FLOW_LABELS[flow] })),
            initialValue: 'oauth'
          })
        )

  const oauth = auth === 'oauth' ? await promptOAuth(flags) : undefined

  const detected = detectPackageManager(context.userAgent)
  const packageManager: PackageManager =
    flags.packageManager !== undefined && isPackageManager(flags.packageManager)
      ? flags.packageManager
      : answer(
          await select<PackageManager>({
            message: 'Which package manager?',
            options: PACKAGE_MANAGERS.map((name) => ({ value: name, label: name })),
            initialValue: detected
          })
        )

  const install =
    flags.install ??
    answer(await confirm({ message: 'Install dependencies now?', initialValue: true }))

  return {
    options: {
      directory,
      name: flags.name ?? nameFromDirectory(directory),
      openapi: document?.source,
      baseUrl,
      auth,
      oauth,
      packageManager,
      install,
      force
    },
    document
  }
}

async function promptDocument(
  flag: string | undefined,
  cwd: string
): Promise<OpenApiDocument | undefined> {
  if (flag === 'none') {
    return undefined
  }
  let source = flag
  if (source === undefined) {
    const hasDocument = answer(
      await select({
        message: 'Does your API have an OpenAPI (or Swagger) document?',
        options: [
          { value: true, label: 'Yes', hint: 'each operation becomes a tool' },
          { value: false, label: "No, I'll write the tools by hand" }
        ],
        initialValue: true
      })
    )
    if (!hasDocument) {
      return undefined
    }
  }
  for (;;) {
    source ??= answer(
      await text({
        message: 'Path or URL of the OpenAPI document',
        placeholder: './openapi.yaml or https://api.example.com/openapi.json',
        validate: (value) =>
          value === undefined || value.trim() === ''
            ? 'Enter a path or URL'
            : isUrl(value.trim())
              ? urlProblem(value.trim())
              : undefined
      })
    ).trim()
    const progress = spinner()
    progress.start(`Reading ${source}`)
    try {
      const document = await loadOpenApi(source, cwd)
      progress.stop(`Read ${source}`)
      return document
    } catch (error) {
      progress.error(`Couldn't use ${source}`)
      log.error(error instanceof Error ? error.message : String(error))
      source = undefined
    }
  }
}

async function promptOAuth(flags: Flags): Promise<OAuthSettings> {
  log.info(
    "Your OAuth 2.0 provider's endpoints and scopes. Leave any empty to fill in later: SETUP.md lists them."
  )
  const authorizeUrl =
    flags.oauthAuthorizeUrl ??
    trimmed(
      answer(
        await text({
          message: 'Authorization endpoint',
          placeholder: 'https://auth.example.com/oauth/authorize',
          validate: optionalUrl
        })
      )
    )
  const tokenUrl =
    flags.oauthTokenUrl ??
    trimmed(
      answer(
        await text({
          message: 'Token endpoint',
          placeholder: 'https://auth.example.com/oauth/token',
          validate: optionalUrl
        })
      )
    )
  const scopes = parseScopes(
    flags.oauthScopes ??
      answer(
        await text({
          message: 'Scopes MCP clients can request (comma-separated)',
          placeholder: 'read, write'
        })
      )
  )
  return { authorizeUrl, tokenUrl, scopes }
}
