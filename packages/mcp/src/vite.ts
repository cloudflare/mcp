/// <reference types="node" />
import { existsSync, realpathSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, normalizePath } from 'vite'
import type { EnvironmentModuleNode, Plugin, PluginOption } from 'vite'
import { MCP_APP_MIME_TYPE } from './app.js'
import type { AppResource } from './app.js'
import { precompileOpenApi } from './openapi/precompile.js'
import type {
  OpenApiCompileSerializationOptions,
  OpenApiPluginOptions
} from './openapi/precompile.js'

export { byOperationId } from './openapi/naming.js'
export type { AppResource }
export type {
  Endpoint,
  HttpMethod,
  JsonObject,
  JsonValue,
  OperationObject
} from './openapi/document.js'
export type { FilterEndpoint, MediaType, ParameterLocation } from './openapi/operations.js'
export type { SelectedMediaType } from './openapi/compile.js'
export type { SchemaDirectionMode } from './openapi/schema.js'
export type {
  OpenApiRuntimeOptions,
  OpenApiRuntimeSerializationOptions,
  OpenApiSource,
  OpenApiSourceFactory
} from './openapi/runtime.js'
export type { OpenApiCompileSerializationOptions, OpenApiPluginOptions }

export interface AppPluginOptions {
  /**
   * Additional Vite plugins to run when bundling each `?mcp-app` entry
   * (for example, React or Tailwind plugins). Pass a factory function when
   * using stateful plugins so concurrent or repeated app builds each receive
   * fresh plugin instances. `viteSingleFile()` is added automatically after
   * these plugins.
   */
  readonly plugins?: ReadonlyArray<PluginOption> | (() => ReadonlyArray<PluginOption>)
}

export interface McpViteOptions {
  /**
   * Build-time OpenAPI compilation options for imports using the
   * `?source=openapi` query suffix (for example,
   * `import acme from './openapi.yaml?source=openapi'`).
   */
  readonly openapi?: OpenApiPluginOptions
  /**
   * Build-time MCP App bundling options for imports using the `?mcp-app`
   * query suffix (for example, `import calculator from './apps/calculator?mcp-app'`).
   */
  readonly apps?: AppPluginOptions
}

const OPENAPI_VIRTUAL_PREFIX = '\0cloudflare-mcp:openapi:'
const APP_VIRTUAL_PREFIX = '\0cloudflare-mcp:app:'
const APP_HTML_VIRTUAL_PREFIX = '\0cloudflare-mcp:app-html:'
const VIRTUAL_SUFFIX = '.js'
const RUNTIME_PACKAGE_SPECIFIER = '@cloudflare/mcp/internal/openapi-runtime'
const OPENAPI_QUERY_PARAM = 'source=openapi'
const APP_QUERY_PARAM = 'mcp-app'
const NODE_MODULES_RE = /(?:^|\/)node_modules\//

function toOpenApiVirtualId(filePath: string): string {
  return `${OPENAPI_VIRTUAL_PREFIX}${filePath}${VIRTUAL_SUFFIX}`
}

function fromOpenApiVirtualId(id: string): string | undefined {
  if (!id.startsWith(OPENAPI_VIRTUAL_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(OPENAPI_VIRTUAL_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function toAppVirtualId(folderPath: string): string {
  return `${APP_VIRTUAL_PREFIX}${folderPath}${VIRTUAL_SUFFIX}`
}

function fromAppVirtualId(id: string): string | undefined {
  if (!id.startsWith(APP_VIRTUAL_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(APP_VIRTUAL_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function toAppHtmlVirtualId(folderPath: string): string {
  return `${APP_HTML_VIRTUAL_PREFIX}${folderPath}${VIRTUAL_SUFFIX}`
}

function fromAppHtmlVirtualId(id: string): string | undefined {
  if (!id.startsWith(APP_HTML_VIRTUAL_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(APP_HTML_VIRTUAL_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function stripQueryParam(source: string, param: string): string | undefined {
  const queryIndex = source.indexOf('?')
  if (queryIndex === -1) {
    return undefined
  }
  const firstHashIndex = source.indexOf('#')
  if (firstHashIndex !== -1 && firstHashIndex < queryIndex) {
    return undefined
  }
  const hashIndex = source.indexOf('#', queryIndex)
  const base = source.slice(0, queryIndex)
  const query =
    hashIndex === -1 ? source.slice(queryIndex + 1) : source.slice(queryIndex + 1, hashIndex)
  const hash = hashIndex === -1 ? '' : source.slice(hashIndex)
  const parts = query.split('&')
  const filtered = parts.filter((part) => part !== param)
  if (filtered.length === parts.length) {
    return undefined
  }
  const nextQuery = filtered.length > 0 ? `?${filtered.join('&')}` : ''
  return `${base}${nextQuery}${hash}`
}

function stripQueryAndHash(id: string): string {
  const match = /[?#]/.exec(id)
  return match ? id.slice(0, match.index) : id
}

function hasGetWatchFiles(
  ctx: unknown
): ctx is { readonly getWatchFiles: () => ReadonlyArray<string> } {
  return (
    typeof ctx === 'object' &&
    ctx !== null &&
    'getWatchFiles' in ctx &&
    typeof ctx.getWatchFiles === 'function'
  )
}

function isInsideSubdirectory(rootDir: string, entryFile: string): boolean {
  const rel = relative(rootDir, entryFile)
  return (
    rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) && dirname(entryFile) !== rootDir
  )
}

function runtimeModulePath(): string {
  const jsPath = fileURLToPath(new URL('./openapi/runtime.js', import.meta.url))
  if (existsSync(jsPath)) {
    return jsPath
  }
  return fileURLToPath(new URL('./openapi/runtime.ts', import.meta.url))
}

async function loadViteSingleFile(): Promise<() => PluginOption> {
  try {
    const mod = await import('vite-plugin-singlefile')
    return mod.viteSingleFile
  } catch (error) {
    throw new Error(
      'Bundling ?mcp-app imports requires "vite-plugin-singlefile". Install it as a devDependency (for example: npm install -D vite-plugin-singlefile).',
      { cause: error }
    )
  }
}

/**
 * Vite plugin for `@cloudflare/mcp`.
 *
 * - Pre-compiles OpenAPI 3.x and Swagger 2.0 files imported with `?source=openapi`
 *   at build and dev time into an {@link OpenApiSourceFactory} backed by a
 *   minimal runtime, keeping `@scalar/openapi-parser` and the OpenAPI compiler
 *   out of the Worker bundle.
 * - Bundles MCP App HTML entries imported with `?mcp-app` (either a directory
 *   containing `index.html` or the `index.html` file itself) into a
 *   self-contained single-file {@link AppResource} using `vite-plugin-singlefile`,
 *   loaded lazily in a separate chunk so the HTML is not parsed at cold start.
 */
export function mcp(options: McpViteOptions = {}): Plugin {
  const runtimePath = runtimeModulePath()
  const importersBySpec = new Map<string, string>()
  const appDependencies = new Map<string, Set<string>>()
  let projectRoot: string | undefined

  return {
    name: 'cloudflare-mcp',
    configResolved(config) {
      projectRoot = config.root
    },
    resolveId: {
      order: 'pre',
      async handler(source, importer, resolveOptions) {
        if (source === RUNTIME_PACKAGE_SPECIFIER) {
          const specPath = importer ? fromOpenApiVirtualId(importer) : undefined
          const candidates = [
            specPath ?? importer,
            specPath ? importersBySpec.get(specPath) : undefined,
            projectRoot ? join(projectRoot, 'package.json') : undefined
          ]
          const tried = new Set<string | undefined>()
          for (const candidate of candidates) {
            if (tried.has(candidate)) {
              continue
            }
            tried.add(candidate)
            const resolved = await this.resolve(source, candidate, {
              ...resolveOptions,
              skipSelf: true
            })
            if (resolved) {
              return resolved
            }
          }
          this.warn(
            `Could not resolve "${RUNTIME_PACKAGE_SPECIFIER}" from the project; falling back to the local plugin path`
          )
          return runtimePath
        }
        if (
          fromOpenApiVirtualId(source) !== undefined ||
          fromAppVirtualId(source) !== undefined ||
          fromAppHtmlVirtualId(source) !== undefined
        ) {
          return source
        }
        const strippedApp = stripQueryParam(source, APP_QUERY_PARAM)
        if (strippedApp !== undefined) {
          if (!importer || !projectRoot) {
            return null
          }
          const rawTarget = stripQueryAndHash(strippedApp)
          let candidatePath: string
          if (rawTarget.startsWith('/')) {
            candidatePath = resolve(projectRoot, `.${rawTarget}`)
          } else if (rawTarget.startsWith('./') || rawTarget.startsWith('../')) {
            candidatePath = resolve(dirname(stripQueryAndHash(importer)), rawTarget)
          } else {
            const resolved =
              (await this.resolve(rawTarget, importer, { ...resolveOptions, skipSelf: true })) ??
              (await this.resolve(`${rawTarget}/index.html`, importer, {
                ...resolveOptions,
                skipSelf: true
              }))
            if (!resolved || resolved.external) {
              this.error(
                `Could not resolve MCP app "${rawTarget}": expected a project subdirectory containing index.html`
              )
            }
            const resolvedId = stripQueryAndHash(resolved.id)
            // Support aliases that map to root-relative paths such as `'@': '/src'`.
            candidatePath =
              resolvedId.startsWith('/') && !existsSync(resolvedId)
                ? resolve(projectRoot, `.${resolvedId}`)
                : resolvedId
          }
          // Both `./apps/calc?mcp-app` and `./apps/calc/index.html?mcp-app`
          // resolve to the same canonical virtual ID and object identity.
          const entryCandidate =
            basename(candidatePath) === 'index.html'
              ? candidatePath
              : resolve(candidatePath, 'index.html')
          if (!isInsideSubdirectory(projectRoot, entryCandidate)) {
            this.error('An MCP app must be in a subdirectory of the project root')
          }
          let entry: string
          try {
            entry = await realpath(entryCandidate)
          } catch (error) {
            const code =
              typeof error === 'object' && error !== null && 'code' in error
                ? error.code
                : undefined
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              this.error(
                `Could not find MCP app entry "${rawTarget}": expected a project subdirectory containing index.html (or the index.html file itself)`
              )
            }
            throw error
          }
          const realRoot = await realpath(projectRoot)
          if (!isInsideSubdirectory(realRoot, entry)) {
            this.error('An MCP app must be in a subdirectory of the project root')
          }
          // Virtual ID ends in .js (not .html) so Vite's own HTML transform doesn't run on it.
          return toAppVirtualId(dirname(entry))
        }
        const strippedOpenApi = stripQueryParam(source, OPENAPI_QUERY_PARAM)
        if (strippedOpenApi === undefined) {
          return null
        }
        const resolved = await this.resolve(strippedOpenApi, importer, {
          ...resolveOptions,
          skipSelf: true
        })
        if (!resolved || resolved.external) {
          return null
        }
        const filePath = stripQueryAndHash(resolved.id)
        if (importer !== undefined) {
          importersBySpec.set(filePath, importer)
        }
        return toOpenApiVirtualId(filePath)
      }
    },
    load: {
      order: 'pre',
      async handler(id) {
        const appFolder = fromAppVirtualId(id)
        if (appFolder !== undefined) {
          const name = basename(appFolder)
          const uri = `ui://apps/${encodeURIComponent(name)}/index.html`
          const htmlModuleId = toAppHtmlVirtualId(appFolder)
          const code = [
            `const defaultUri = ${JSON.stringify(uri)}`,
            `const defaultMimeType = ${JSON.stringify(MCP_APP_MIME_TYPE)}`,
            'export default {',
            `  name: ${JSON.stringify(name)},`,
            '  uri: defaultUri,',
            '  mimeType: defaultMimeType,',
            '  async handle() {',
            `    const { default: html } = await import(${JSON.stringify(htmlModuleId)})`,
            '    const uri = this?.uri ?? defaultUri',
            '    const mimeType = this?.mimeType ?? defaultMimeType',
            '    const meta = this?._meta',
            '    return {',
            '      contents: [',
            '        {',
            '          uri,',
            '          mimeType,',
            '          text: html,',
            '          ...(meta !== undefined && { _meta: meta })',
            '        }',
            '      ]',
            '    }',
            '  }',
            '}',
            ''
          ].join('\n')
          return { code, map: { mappings: '' }, moduleType: 'js' }
        }
        const htmlFolder = fromAppHtmlVirtualId(id)
        if (htmlFolder !== undefined) {
          const name = basename(htmlFolder)
          const indexHtmlPath = normalizePath(join(htmlFolder, 'index.html'))
          const files = new Set<string>([indexHtmlPath])
          // Record index.html before building so fixing an initial dev error triggers hotUpdate.
          appDependencies.set(htmlFolder, files)
          this.addWatchFile(indexHtmlPath)
          const recordFile = (rawId: string): void => {
            if (rawId.startsWith('\0')) {
              return
            }
            const cleaned = normalizePath(stripQueryAndHash(rawId))
            if (NODE_MODULES_RE.test(cleaned) || !existsSync(cleaned)) {
              return
            }
            files.add(cleaned)
          }
          const viteSingleFile = await loadViteSingleFile()
          const userPlugins =
            typeof options.apps?.plugins === 'function'
              ? options.apps.plugins()
              : (options.apps?.plugins ?? [])
          let result: Awaited<ReturnType<typeof build>>
          try {
            result = await build({
              root: htmlFolder,
              configFile: false,
              publicDir: false,
              envFile: false,
              logLevel: 'error',
              build: { write: false },
              plugins: [
                ...userPlugins,
                viteSingleFile(),
                {
                  name: 'cloudflare-mcp:watch-app',
                  load(moduleId) {
                    recordFile(moduleId)
                    return null
                  },
                  buildEnd() {
                    for (const moduleId of this.getModuleIds()) {
                      recordFile(moduleId)
                    }
                    if (hasGetWatchFiles(this)) {
                      for (const watchFile of this.getWatchFiles()) {
                        recordFile(watchFile)
                      }
                    }
                  }
                }
              ]
            })
          } finally {
            for (const file of files) {
              this.addWatchFile(file)
            }
          }
          const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : undefined
          if (!outputs || outputs.length !== 1) {
            this.error(`Expected a single app build output for ${name}`)
          }
          const [singleOutput] = outputs
          const htmlAsset = singleOutput?.output.find(
            (item) => item.type === 'asset' && item.fileName === 'index.html'
          )
          if (
            !singleOutput ||
            singleOutput.output.length !== 1 ||
            !htmlAsset ||
            htmlAsset.type !== 'asset' ||
            typeof htmlAsset.source !== 'string'
          ) {
            const emitted = singleOutput?.output.map((item) => item.fileName).join(', ') ?? 'none'
            this.error(
              `Expected a self-contained index.html bundle for ${name}, but got: ${emitted}`
            )
          }
          const code = `export default ${JSON.stringify(htmlAsset.source)}\n`
          return { code, map: { mappings: '' }, moduleType: 'js' }
        }
        const filePath = fromOpenApiVirtualId(id)
        if (filePath === undefined) {
          return null
        }
        this.addWatchFile(filePath)
        const raw = await readFile(filePath, 'utf8')
        const compiled = precompileOpenApi(raw, options.openapi)
        const json = JSON.stringify(compiled)
        const code = [
          `import { createCompiledOpenApi } from ${JSON.stringify(RUNTIME_PACKAGE_SPECIFIER)}`,
          `export default /* @__PURE__ */ createCompiledOpenApi(/* @__PURE__ */ JSON.parse(${JSON.stringify(json)}))`,
          ''
        ].join('\n')
        return { code, map: { mappings: '' }, moduleType: 'js' }
      }
    },
    hotUpdate({ file, modules }) {
      const graph = this.environment.moduleGraph
      const invalidated: Array<EnvironmentModuleNode> = []
      const openApiMod = graph.getModuleById(toOpenApiVirtualId(file))
      if (openApiMod) {
        graph.invalidateModule(openApiMod)
        invalidated.push(openApiMod)
      }
      const normalizedFile = normalizePath(file)
      let realNormalizedFile: string | undefined
      if (existsSync(file)) {
        try {
          realNormalizedFile = normalizePath(realpathSync(file))
        } catch {
          // Ignore symlink resolution errors during hotUpdate.
        }
      }
      for (const [folder, files] of appDependencies) {
        if (!files.has(normalizedFile) && (!realNormalizedFile || !files.has(realNormalizedFile))) {
          continue
        }
        for (const id of [toAppHtmlVirtualId(folder), toAppVirtualId(folder)]) {
          const mod = graph.getModuleById(id)
          if (mod) {
            graph.invalidateModule(mod)
            invalidated.push(mod)
          }
        }
      }
      if (invalidated.length === 0) {
        return
      }
      return [...new Set([...modules, ...invalidated])]
    }
  }
}
