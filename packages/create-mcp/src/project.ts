import type { OpenApiDocument } from './openapi.js'
import type { ProjectOptions } from './options.js'
import { renderApi } from './templates/api.js'
import { renderCloudflareConfig } from './templates/cloudflare-config.js'
import {
  renderDevVarsExample,
  renderGitignore,
  renderPnpmWorkspace,
  renderTsconfig
} from './templates/files.js'
import { renderPackageJson } from './templates/package-json.js'
import { renderReadme } from './templates/readme.js'
import { renderServer } from './templates/server.js'
import { renderSetup } from './templates/setup.js'
import { renderServerTest, renderWorkerTest } from './templates/test.js'
import { renderViteConfig, renderVitestConfig } from './templates/vite-config.js'
import { renderWorker } from './templates/worker.js'
import { nameTools } from './tool-names.js'
import type { ToolNaming } from './tool-names.js'

/** Placeholders written for values the scaffold wasn't given. SETUP.md lists each one left in. */
export const PLACEHOLDERS = {
  baseUrl: 'https://api.example.com',
  authorizeUrl: 'https://auth.example.com/oauth/authorize',
  tokenUrl: 'https://auth.example.com/oauth/token'
} as const

/** Past this many tools, SETUP.md asks to choose some: clients send every tool's definition to the model. */
const MANY_TOOLS = 40

/** A new project: the options, the OpenAPI document it serves, and the values derived from them. */
export interface Project {
  readonly options: ProjectOptions
  readonly document: OpenApiDocument | undefined
  /** How the document's operations are named. Set when there is a document. */
  readonly naming: ToolNaming | undefined
  /** The API's base URL: passed, read from the document, or the placeholder when a document needs one. */
  readonly baseUrl: string | undefined
  /** The choices left to SETUP.md, as sentences. */
  readonly openItems: ReadonlyArray<string>
}

export interface ProjectFile {
  /** Relative to the project's root, with `/` separators. */
  readonly path: string
  readonly contents: string
}

export function describeProject(
  options: ProjectOptions,
  document: OpenApiDocument | undefined
): Project {
  const knownBaseUrl = options.baseUrl ?? document?.baseUrl
  const baseUrl = knownBaseUrl ?? (document ? PLACEHOLDERS.baseUrl : undefined)
  const openItems: Array<string> = []
  if (document && knownBaseUrl === undefined) {
    openItems.push(
      `The API's base URL: \`API_BASE_URL\` in \`cloudflare.config.ts\` is the placeholder ${PLACEHOLDERS.baseUrl}.`
    )
  }
  if (document?.baseUrlInferred && options.baseUrl === undefined) {
    openItems.push(
      `The API's base URL: the document names no absolute one, so \`API_BASE_URL\` in \`cloudflare.config.ts\` is a guess from where it was downloaded, ${baseUrl}.`
    )
  }
  const naming = document && nameTools(document.operations)
  if (document) {
    openItems.push(...documentOpenItems(document, naming))
  }
  if (options.oauth) {
    if (options.oauth.authorizeUrl === undefined || options.oauth.tokenUrl === undefined) {
      openItems.push(
        "The OAuth provider's endpoints: `OAUTH_AUTHORIZATION_URL` and `OAUTH_TOKEN_URL` in `cloudflare.config.ts` hold placeholders."
      )
    }
    if (options.oauth.scopes.length === 0) {
      openItems.push(
        'The OAuth scopes MCP clients can request: `scopes` in `src/index.ts` is empty.'
      )
    }
    openItems.push(
      'An OAuth client registered with the provider, for local development and for production (see step 3).'
    )
  }
  return { options, document, naming, baseUrl, openItems }
}

function documentOpenItems(
  document: OpenApiDocument,
  naming: ToolNaming | undefined
): Array<string> {
  const { externalRefs, operations } = document
  const openItems: Array<string> = []
  if (externalRefs.length > 0) {
    openItems.push(
      `Files the document refers to, which weren't copied: ${listed(externalRefs)}. The build fails on them, so bundle the document into one file, such as with \`npx @redocly/cli bundle\`, and replace \`src/${document.fileName}\` with it.`
    )
  }
  for (const [name, endpoints] of naming?.duplicates ?? []) {
    openItems.push(
      `Tools with the same name, which the server refuses: \`${name}\` is ${endpoints.join(' and ')}. Tell them apart with \`toolName\` or \`filter\` in \`vite.config.ts\`.`
    )
  }
  if (operations.length === 0 && externalRefs.length === 0) {
    openItems.push('The OpenAPI document: it has no operations, so it adds no tools.')
  }
  if (operations.length > MANY_TOOLS) {
    openItems.push(
      `Which operations become tools: the document has ${operations.length}, and models choose worse from long lists. Pick the ones users need with \`filter\` in \`vite.config.ts\`.`
    )
  }
  return openItems
}

function listed(items: ReadonlyArray<string>): string {
  const shown = items.slice(0, 5).map((item) => `\`${item}\``)
  return items.length > shown.length
    ? `${shown.join(', ')} and ${items.length - shown.length} more`
    : shown.join(', ')
}

/** Every file of a new project. Pure: nothing is read or written. */
export function renderProject(project: Project): Array<ProjectFile> {
  const files: Array<ProjectFile> = [
    { path: 'package.json', contents: renderPackageJson(project) },
    { path: 'cloudflare.config.ts', contents: renderCloudflareConfig(project) },
    { path: 'vite.config.ts', contents: renderViteConfig(project) },
    { path: 'vitest.config.ts', contents: renderVitestConfig(project) },
    { path: 'tsconfig.json', contents: renderTsconfig(project) },
    { path: 'src/index.ts', contents: renderWorker(project) },
    { path: 'src/server.ts', contents: renderServer(project) },
    { path: 'test/index.test.ts', contents: renderWorkerTest(project) },
    { path: 'test/server.test.ts', contents: renderServerTest(project) },
    { path: '.gitignore', contents: renderGitignore() },
    { path: 'README.md', contents: renderReadme(project) },
    { path: 'SETUP.md', contents: renderSetup(project) }
  ]
  if (project.document) {
    files.push(
      { path: 'src/api.ts', contents: renderApi() },
      { path: `src/${project.document.fileName}`, contents: project.document.contents }
    )
  }
  const devVars = renderDevVarsExample(project)
  if (devVars !== undefined) {
    files.push({ path: '.dev.vars.example', contents: devVars })
  }
  if (project.options.packageManager === 'pnpm') {
    files.push({ path: 'pnpm-workspace.yaml', contents: renderPnpmWorkspace() })
  }
  return files
}
