/// <reference types="node" />
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SkillCatalogError,
  SkillsExtension,
  memorySkillFiles
} from '@modelcontextprotocol/server/ext/skills'
import type { SkillCatalogOptions } from '@modelcontextprotocol/server/ext/skills'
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

/**
 * Build-time Agent Skills compilation options for imports using the
 * `?source=skills` or `?source=skill` query suffix.
 *
 * @beta Both the MCP Skills wire spec and this API are Beta and may change with breaking updates.
 */
export interface SkillsPluginOptions {
  /** Publication limits per skill checked at build time. */
  readonly limits?: SkillCatalogOptions['limits']
}

export interface McpViteOptions {
  /**
   * Build-time OpenAPI compilation options for imports using the
   * `?source=openapi` query suffix (for example,
   * `import acme from './openapi.yaml?source=openapi'`).
   */
  readonly openapi?: OpenApiPluginOptions
  /**
   * Build-time Agent Skills compilation options for imports using the
   * `?source=skills` or `?source=skill` query suffix (for example,
   * `import skills from './skills?source=skills'`).
   *
   * @beta Both the MCP Skills wire spec and this API are Beta and may change with breaking updates.
   */
  readonly skills?: SkillsPluginOptions
}

const VIRTUAL_OPENAPI_PREFIX = '\0cloudflare-mcp:openapi:'
const VIRTUAL_SKILLS_PREFIX = '\0cloudflare-mcp:skills:'
const VIRTUAL_SUFFIX = '.js'
const RUNTIME_PACKAGE_SPECIFIER = '@cloudflare/mcp/internal/openapi-runtime'
const SKILLS_PACKAGE_SPECIFIER = '@cloudflare/mcp/beta/skills'
const OPENAPI_QUERY_PARAM = 'source=openapi'
const SKILLS_QUERY_PARAM = 'source=skills'
const SKILL_QUERY_PARAM = 'source=skill'

interface SkillsVirtualTarget {
  readonly folder: string
  readonly single: boolean
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function toOpenApiVirtualId(filePath: string): string {
  return `${VIRTUAL_OPENAPI_PREFIX}${filePath}${VIRTUAL_SUFFIX}`
}

function fromOpenApiVirtualId(id: string): string | undefined {
  if (!id.startsWith(VIRTUAL_OPENAPI_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  return id.slice(VIRTUAL_OPENAPI_PREFIX.length, -VIRTUAL_SUFFIX.length)
}

function toSkillsVirtualId(target: SkillsVirtualTarget): string {
  return `${VIRTUAL_SKILLS_PREFIX}${JSON.stringify([target.folder, target.single])}${VIRTUAL_SUFFIX}`
}

function fromSkillsVirtualId(id: string): SkillsVirtualTarget | undefined {
  if (!id.startsWith(VIRTUAL_SKILLS_PREFIX) || !id.endsWith(VIRTUAL_SUFFIX)) {
    return undefined
  }
  const raw = id.slice(VIRTUAL_SKILLS_PREFIX.length, -VIRTUAL_SUFFIX.length)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'boolean'
  ) {
    return undefined
  }
  return { folder: parsed[0], single: parsed[1] }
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

function runtimeModulePath(): string {
  const jsPath = fileURLToPath(new URL('./openapi/runtime.js', import.meta.url))
  if (existsSync(jsPath)) {
    return jsPath
  }
  return fileURLToPath(new URL('./openapi/runtime.ts', import.meta.url))
}

function skillsModulePath(): string {
  const jsPath = fileURLToPath(new URL('./beta/skills/index.js', import.meta.url))
  if (existsSync(jsPath)) {
    return jsPath
  }
  return fileURLToPath(new URL('./beta/skills/index.ts', import.meta.url))
}

function isWithinRoot(folder: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(folder))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function encodeSkillValue(data: Buffer): string {
  try {
    const text = utf8Decoder.decode(data)
    if (!text.includes('\0')) {
      return JSON.stringify(text)
    }
  } catch {
    // Non-UTF-8 binary payload; fall through to base64.
  }
  return `/* @__PURE__ */ Uint8Array.from(atob(${JSON.stringify(data.toString('base64'))}), (c) => c.charCodeAt(0))`
}

/**
 * Vite plugin for `@cloudflare/mcp`.
 *
 * - Pre-compiles OpenAPI 3.x and Swagger 2.0 files imported with `?source=openapi`
 *   (for example, `import acme from './openapi.yaml?source=openapi'`) at build and dev
 *   time into an {@link OpenApiSourceFactory} backed by a minimal runtime —
 *   keeping `@scalar/openapi-parser` and the OpenAPI compiler out of the Worker
 *   bundle and eliminating cold-start compilation work.
 * - Validates and bundles Agent Skills directories imported with `?source=skills`
 *   (or a single skill directory / `SKILL.md` with `?source=skill`) into a
 *   `SkillFiles` adapter backed by `memorySkillFiles`.
 */
export function mcp(options: McpViteOptions = {}): Plugin {
  const runtimePath = runtimeModulePath()
  const skillsRuntimePath = skillsModulePath()
  const importersBySpec = new Map<string, string>()
  const skillsWatches = new Map<string, string>()
  const importersBySkillId = new Map<string, string>()
  let projectRoot: string | undefined

  return {
    name: 'cloudflare-mcp',
    configResolved(config) {
      projectRoot = resolve(config.root)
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
          source === SKILLS_PACKAGE_SPECIFIER &&
          importer &&
          fromSkillsVirtualId(importer) !== undefined
        ) {
          const candidates = [
            importersBySkillId.get(importer),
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
          return skillsRuntimePath
        }

        if (
          fromOpenApiVirtualId(source) !== undefined ||
          fromSkillsVirtualId(source) !== undefined
        ) {
          return source
        }

        const strippedSkills = stripQueryParam(source, SKILLS_QUERY_PARAM)
        const strippedSingleSkill =
          strippedSkills === undefined ? stripQueryParam(source, SKILL_QUERY_PARAM) : undefined
        if (strippedSkills !== undefined || strippedSingleSkill !== undefined) {
          if (!importer) {
            return null
          }
          const single = strippedSingleSkill !== undefined
          const rawTarget = stripQueryAndHash(strippedSkills ?? strippedSingleSkill ?? '')
          let folder = resolve(dirname(stripQueryAndHash(importer)), rawTarget)
          if (single && basename(folder) === 'SKILL.md') {
            folder = dirname(folder)
          }
          if (projectRoot === undefined || !isWithinRoot(folder, projectRoot)) {
            this.error(
              `Only project subdirectories are supported for ?source=${single ? 'skill' : 'skills'} imports`
            )
          }
          const id = toSkillsVirtualId({ folder, single })
          skillsWatches.set(id, folder)
          importersBySkillId.set(id, importer)
          return id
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
        const skillTarget = fromSkillsVirtualId(id)
        if (skillTarget !== undefined) {
          const { folder, single } = skillTarget
          const root = projectRoot ?? dirname(folder)
          let parent = root
          for (const part of relative(root, folder).split(sep)) {
            parent = join(parent, part)
            let stat
            try {
              stat = await lstat(parent)
            } catch {
              this.error(`Skill directory not found: ${parent}`)
            }
            if (stat.isSymbolicLink()) {
              this.error(`Symlinks are not supported in skills: ${parent}`)
            }
            if (!stat.isDirectory()) {
              this.error(`Expected directory: ${parent}`)
            }
          }

          const files = new Map<string, Buffer>()
          const walk = async (dir: string): Promise<void> => {
            this.addWatchFile(dir)
            const entries = (await readdir(dir, { withFileTypes: true })).toSorted((a, b) =>
              compareCodeUnits(a.name, b.name)
            )
            for (const entry of entries) {
              if (entry.name.startsWith('.')) {
                continue
              }
              const fullPath = join(dir, entry.name)
              const stat = await lstat(fullPath)
              if (stat.isSymbolicLink()) {
                this.error(`Symlinks are not supported in skills: ${fullPath}`)
              }
              if (stat.isDirectory()) {
                await walk(fullPath)
                continue
              }
              if (!stat.isFile()) {
                this.error(`Unsupported file in skills: ${fullPath}`)
              }
              this.addWatchFile(fullPath)
              const key = relative(single ? dirname(folder) : folder, fullPath)
                .split(sep)
                .join('/')
              files.set(key, await readFile(fullPath))
            }
          }
          await walk(folder)

          if (single && !files.has(`${basename(folder)}/SKILL.md`)) {
            this.error(`Missing SKILL.md in ${folder}`)
          }

          const loadOptions: SkillCatalogOptions =
            options.skills?.limits === undefined
              ? { strict: true }
              : { strict: true, limits: options.skills.limits }
          let catalog
          try {
            catalog = await SkillsExtension.load(
              memorySkillFiles(Object.fromEntries(files)),
              loadOptions
            )
          } catch (error) {
            const detail = SkillCatalogError.isInstance(error)
              ? JSON.stringify(error.problems)
              : error instanceof Error
                ? error.message
                : String(error)
            this.error(`${relative(root, folder)}: ${detail}`)
          }
          if (catalog.entries.length === 0 || (single && catalog.entries.length !== 1)) {
            this.error(`Unexpected skill count in ${folder}`)
          }

          const entriesCode = [...files.entries()]
            .toSorted(([a], [b]) => compareCodeUnits(a, b))
            .map(([path, data]) => `  ${JSON.stringify(path)}: ${encodeSkillValue(data)}`)
            .join(',\n')
          const code = [
            `import { memorySkillFiles } from ${JSON.stringify(SKILLS_PACKAGE_SPECIFIER)}`,
            `export default /* @__PURE__ */ memorySkillFiles({\n${entriesCode}\n})`,
            ''
          ].join('\n')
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
      const changed = new Set(modules)
      const openApiMod = this.environment.moduleGraph.getModuleById(toOpenApiVirtualId(file))
      if (openApiMod) {
        this.environment.moduleGraph.invalidateModule(openApiMod)
        changed.add(openApiMod)
      }
      const resolvedFile = resolve(file)
      for (const [id, folder] of skillsWatches) {
        if (resolvedFile === folder || isWithinRoot(resolvedFile, folder)) {
          const skillMod = this.environment.moduleGraph.getModuleById(id)
          if (skillMod) {
            this.environment.moduleGraph.invalidateModule(skillMod)
            changed.add(skillMod)
          }
        }
      }
      if (changed.size === modules.length) {
        return
      }
      return [...changed]
    }
  }
}
