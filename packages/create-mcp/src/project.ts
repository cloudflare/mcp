import type { OpenApiDocument } from './openapi.js'
import type { ProjectOptions } from './options.js'
import { renderCloudflareConfig } from './templates/cloudflare-config.js'
import {
  renderDevVarsExample,
  renderGitignore,
  renderPnpmWorkspace,
  renderTsconfig
} from './templates/files.js'
import { renderPackageJson } from './templates/package-json.js'
import { renderReadme } from './templates/readme.js'
import { renderSetup } from './templates/setup.js'
import { renderTest } from './templates/test.js'
import { renderViteConfig, renderVitestConfig } from './templates/vite-config.js'
import { renderWorker } from './templates/worker.js'

/** Placeholders written for values the scaffold wasn't given. SETUP.md lists each one left in. */
export const PLACEHOLDERS = {
  baseUrl: 'https://api.example.com',
  authorizeUrl: 'https://auth.example.com/oauth/authorize',
  tokenUrl: 'https://auth.example.com/oauth/token'
} as const

/** A new project: the options, the OpenAPI document it serves, and the values derived from them. */
export interface Project {
  readonly options: ProjectOptions
  readonly document: OpenApiDocument | undefined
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
  return { options, document, baseUrl, openItems }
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
    { path: 'test/index.test.ts', contents: renderTest(project) },
    { path: '.gitignore', contents: renderGitignore() },
    { path: 'README.md', contents: renderReadme(project) },
    { path: 'SETUP.md', contents: renderSetup(project) }
  ]
  if (project.document) {
    files.push({
      path: `src/${project.document.fileName}`,
      contents: project.document.contents
    })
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
