/// <reference types="node" />
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { precompileOpenApi } from './openapi/precompile.js'
import type {
  OpenApiCompileSerializationOptions,
  OpenApiPluginOptions
} from './openapi/precompile.js'

export { byOperationId } from './openapi/naming.js'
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

export interface McpViteOptions {
  /**
   * Build-time OpenAPI compilation options for imports using the `?openapi`
   * query suffix (for example, `import acme from './openapi.yaml?openapi'`).
   * Pass a static options object, or a function receiving the resolved file
   * path to configure options per document.
   */
  readonly openapi?: OpenApiPluginOptions | ((filePath: string) => OpenApiPluginOptions | undefined)
}

const VIRTUAL_PREFIX = '\0cloudflare-mcp:openapi:'
const VIRTUAL_SUFFIX = '.js'
const RUNTIME_PACKAGE_SPECIFIER = '@cloudflare/mcp/internal/openapi-runtime'
const QUERY_PARAM = 'openapi'

function toVirtualId(filePath: string): string {
  return `${VIRTUAL_PREFIX}${filePath}${VIRTUAL_SUFFIX}`
}

function fromVirtualId(id: string): string | undefined {
  if (!id.startsWith(VIRTUAL_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(VIRTUAL_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function stripOpenApiQuery(source: string): string | undefined {
  const queryIndex = source.indexOf('?')
  if (queryIndex === -1) {
    return undefined
  }
  const hashIndex = source.indexOf('#', queryIndex)
  const base = source.slice(0, queryIndex)
  const query =
    hashIndex === -1 ? source.slice(queryIndex + 1) : source.slice(queryIndex + 1, hashIndex)
  const hash = hashIndex === -1 ? '' : source.slice(hashIndex)
  const parts = query.split('&')
  const filtered = parts.filter((part) => part !== QUERY_PARAM)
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

function runtimeModulePath(): string {
  const jsPath = fileURLToPath(new URL('./openapi/runtime.js', import.meta.url))
  if (existsSync(jsPath)) {
    return jsPath
  }
  return fileURLToPath(new URL('./openapi/runtime.ts', import.meta.url))
}

/**
 * Vite plugin for `@cloudflare/mcp`.
 *
 * Pre-compiles OpenAPI 3.x and Swagger 2.0 files imported with `?openapi`
 * (for example, `import acme from './openapi.yaml?openapi'`) at build and dev
 * time into an {@link OpenApiSourceFactory} backed by a minimal runtime —
 * keeping `@scalar/openapi-parser` and the OpenAPI compiler out of the Worker
 * bundle and eliminating cold-start compilation work.
 */
export function mcp(options: McpViteOptions = {}): Plugin {
  const runtimePath = runtimeModulePath()
  const importersBySpec = new Map<string, string>()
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
          const specPath = importer ? fromVirtualId(importer) : undefined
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
        if (fromVirtualId(source) !== undefined) {
          return source
        }
        const stripped = stripOpenApiQuery(source)
        if (stripped === undefined) {
          return null
        }
        const resolved = await this.resolve(stripped, importer, {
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
        return toVirtualId(filePath)
      }
    },
    load: {
      order: 'pre',
      async handler(id) {
        const filePath = fromVirtualId(id)
        if (filePath === undefined) {
          return null
        }
        this.addWatchFile(filePath)
        const raw = await readFile(filePath, 'utf8')
        const compileOptions =
          typeof options.openapi === 'function' ? options.openapi(filePath) : options.openapi
        const compiled = precompileOpenApi(raw, compileOptions)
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
      const mod = this.environment.moduleGraph.getModuleById(toVirtualId(file))
      if (!mod) {
        return
      }
      this.environment.moduleGraph.invalidateModule(mod)
      return [...modules, mod]
    }
  }
}
