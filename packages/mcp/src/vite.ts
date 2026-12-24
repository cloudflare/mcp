/// <reference types="node" />
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SkillCatalogError,
  SkillsExtension,
  memorySkillFiles
} from '@modelcontextprotocol/server/ext/skills'
import type { SkillCatalogOptions } from '@modelcontextprotocol/server/ext/skills'
import type { Alias, Plugin } from 'vite'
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
 * `?mcp-skills` or `?mcp-skill` query suffix.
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
   * `?mcp-skills` or `?mcp-skill` query suffix (for example,
   * `import skills from './skills?mcp-skills'`).
   */
  readonly skills?: SkillsPluginOptions
}

const VIRTUAL_OPENAPI_PREFIX = '\0cloudflare-mcp:openapi:'
const VIRTUAL_SKILLS_PREFIX = '\0cloudflare-mcp:skills:'
const VIRTUAL_SKILLS_DATA_PREFIX = '\0cloudflare-mcp:skills-data:'
const VIRTUAL_SUFFIX = '.js'
const RUNTIME_PACKAGE_SPECIFIER = '@cloudflare/mcp/internal/openapi-runtime'
const SKILLS_PACKAGE_SPECIFIER = '@cloudflare/mcp/internal/skills-packed'
const OPENAPI_QUERY_PARAM = 'source=openapi'
const SKILLS_QUERY_PARAM = 'mcp-skills'
const SKILL_QUERY_PARAM = 'mcp-skill'

interface SkillsVirtualTarget {
  readonly folder: string
  readonly single: boolean
  readonly importer: string
}

interface MutablePackedTree {
  [name: string]: readonly [number, number] | MutablePackedTree
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * JSON-stringifies a string while escaping all non-ASCII code units as
 * `\uXXXX` so V8 keeps the emitted module source as a one-byte string.
 */
function stringifyAscii(value: string): string {
  return JSON.stringify(value).replaceAll(/[\u0080-\uffff]/g, (ch) => {
    return String.raw`\u` + ch.charCodeAt(0).toString(16).padStart(4, '0')
  })
}

function isPackedSpan(
  value: readonly [number, number] | MutablePackedTree
): value is readonly [number, number] {
  return Array.isArray(value)
}

function serializePackedTree(tree: MutablePackedTree): string {
  const entries = Object.entries(tree)
    .toSorted(([a], [b]) => compareCodeUnits(a, b))
    .map(([name, value]) =>
      isPackedSpan(value)
        ? `${stringifyAscii(name)}:[${value[0]},${value[1]}]`
        : `${stringifyAscii(name)}:${serializePackedTree(value)}`
    )
  return `{${entries.join(',')}}`
}

interface PackedSkillsOutput {
  readonly buffer: Buffer
  readonly treeCode: string
}

function createEmptyTree(): MutablePackedTree {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Null-prototype map avoids __proto__ collisions.
  return Object.create(null) as MutablePackedTree
}

function encodeLatin1Literal(buffer: Buffer): string {
  let out = '"'
  for (const byte of buffer) {
    if (byte === 0x22) {
      out += String.raw`\"`
    } else if (byte === 0x5c) {
      out += String.raw`\\`
    } else if (byte === 0x0a) {
      out += String.raw`\n`
    } else if (byte === 0x0d) {
      out += String.raw`\r`
    } else if (byte >= 0x20 && byte <= 0x7e) {
      out += String.fromCharCode(byte)
    } else {
      out += String.raw`\x` + byte.toString(16).padStart(2, '0')
    }
  }
  return out + '"'
}

function packSkillFiles(files: ReadonlyMap<string, Buffer>): PackedSkillsOutput {
  const sorted = [...files.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b))
  const rootTree = createEmptyTree()
  const chunks: Array<Buffer> = []
  let offset = 0

  for (const [filePath, data] of sorted) {
    const segments = filePath.split('/')
    let node = rootTree
    for (const segment of segments.slice(0, -1)) {
      const existing = Object.hasOwn(node, segment) ? node[segment] : undefined
      if (existing === undefined || isPackedSpan(existing)) {
        const child = createEmptyTree()
        node[segment] = child
        node = child
      } else {
        node = existing
      }
    }
    const leaf = segments.at(-1)
    if (leaf !== undefined) {
      node[leaf] = [offset, data.byteLength]
    }
    chunks.push(data)
    offset += data.byteLength
  }

  return {
    buffer: Buffer.concat(chunks, offset),
    treeCode: serializePackedTree(rootTree)
  }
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

function toSkillsDataVirtualId(skillsId: string, hash: string): string {
  return `${VIRTUAL_SKILLS_DATA_PREFIX}${hash}:${skillsId.slice(VIRTUAL_SKILLS_PREFIX.length)}`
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

function localModulePath(relativeBase: string): string {
  const jsPath = fileURLToPath(new URL(`${relativeBase}.js`, import.meta.url))
  if (existsSync(jsPath)) {
    return jsPath
  }
  return fileURLToPath(new URL(`${relativeBase}.ts`, import.meta.url))
}

function isWithinRoot(folder: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(folder))
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function formatCatalogError(error: unknown): string {
  if (SkillCatalogError.isInstance(error)) {
    return error.problems.map((p) => `${p.path}: ${p.message}`).join('; ')
  }
  return error instanceof Error ? error.message : String(error)
}

function resolveSkillFolder(
  rawTarget: string,
  importer: string,
  single: boolean,
  projectRoot: string,
  aliases: ReadonlyArray<Alias>
): string {
  // Resolve lexically. A filesystem resolver could dereference a symlink
  // before load() can check every ancestor.
  const alias = aliases.find(({ find }) =>
    typeof find === 'string'
      ? find.endsWith('/')
        ? rawTarget.startsWith(find)
        : rawTarget === find || rawTarget.startsWith(find + '/')
      : rawTarget.match(find) !== null
  )
  const target = alias ? rawTarget.replace(alias.find, alias.replacement) : rawTarget
  const underRoot = resolve(projectRoot, '.' + target)
  const rootRelative =
    target.startsWith('/') &&
    target !== projectRoot &&
    !isWithinRoot(target, projectRoot) &&
    existsSync(underRoot)
  let folder = rootRelative ? underRoot : resolve(dirname(stripQueryAndHash(importer)), target)
  if (single && basename(folder) === 'SKILL.md') {
    folder = dirname(folder)
  }
  if (!isWithinRoot(folder, projectRoot)) {
    throw new Error(
      `Only project subdirectories are supported for ?mcp-${single ? 'skill' : 'skills'} imports`
    )
  }
  return folder
}

async function compileSkills(
  { folder, single }: SkillsVirtualTarget,
  root: string,
  options: SkillsPluginOptions | undefined,
  watch: (path: string) => void
): Promise<{ readonly buffer: Buffer; readonly treeCode: string }> {
  let parent = root
  for (const part of relative(root, folder).split(sep)) {
    parent = join(parent, part)
    let stat
    try {
      stat = await lstat(parent)
    } catch {
      throw new Error(`Skill directory not found: ${parent}`)
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlinks are not supported in skills: ${parent}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`Expected directory: ${parent}`)
    }
  }

  const files = new Map<string, Buffer>()
  const walk = async (dir: string, parentInsideSkill: boolean): Promise<void> => {
    watch(dir)
    const entries = await readdir(dir, { withFileTypes: true })
    const insideSkill =
      parentInsideSkill || entries.some((entry) => entry.name === 'SKILL.md' && entry.isFile())
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue
      }
      const fullPath = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlinks are not supported in skills: ${fullPath}`)
      }
      if (entry.isDirectory()) {
        await walk(fullPath, insideSkill)
        continue
      }
      if (!entry.isFile()) {
        throw new Error(`Unsupported file in skills: ${fullPath}`)
      }
      if (!insideSkill) {
        continue
      }
      watch(fullPath)
      const key = relative(single ? dirname(folder) : folder, fullPath)
        .split(sep)
        .join('/')
      files.set(key, await readFile(fullPath))
    }
  }
  await walk(folder, false)
  if (single && !files.has(`${basename(folder)}/SKILL.md`)) {
    throw new Error(
      `Missing SKILL.md in ${folder} (use ?mcp-skills to import a directory of multiple skills)`
    )
  }

  const loadOptions: SkillCatalogOptions =
    options?.limits === undefined ? { strict: true } : { strict: true, limits: options.limits }
  let catalog
  try {
    catalog = await SkillsExtension.load(memorySkillFiles(Object.fromEntries(files)), loadOptions)
  } catch (error) {
    throw new Error(`${relative(root, folder)}: ${formatCatalogError(error)}`, { cause: error })
  }
  if (catalog.entries.length === 0) {
    throw new Error(`No skills found in ${folder}`)
  }
  if (single && catalog.entries.length !== 1) {
    throw new Error(`Expected 1 skill in ${folder}, found ${catalog.entries.length}`)
  }

  return packSkillFiles(files)
}

/**
 * Vite plugin for `@cloudflare/mcp`.
 *
 * - Pre-compiles OpenAPI 3.x and Swagger 2.0 files imported with `?source=openapi`
 *   (for example, `import acme from './openapi.yaml?source=openapi'`) at build and dev
 *   time into an {@link OpenApiSourceFactory} backed by a minimal runtime —
 *   keeping `@scalar/openapi-parser` and the OpenAPI compiler out of the Worker
 *   bundle and eliminating cold-start compilation work.
 * - Validates and packs Agent Skills directories imported with `?mcp-skills`
 *   (or a single skill directory / `SKILL.md` with `?mcp-skill`) into a single
 *   `ArrayBuffer` with a zero-copy {@link packedSkillFiles} lookup tree.
 */
export function mcp(options: McpViteOptions = {}): Plugin {
  const runtimePath = localModulePath('./openapi/runtime')
  const skillsRuntimePath = localModulePath('./skills/packed')
  const importersBySpec = new Map<string, string>()
  const skills = new Map<string, SkillsVirtualTarget>()
  const packedData = new Map<string, Buffer>()
  const activeDataIdBySkillsId = new Map<string, string>()
  const workerdBinAssets = new Map<string, string>()
  let projectRoot: string | undefined
  let aliases: ReadonlyArray<Alias> = []
  let isBuild = false
  let hasCloudflarePlugin = false

  return {
    name: 'cloudflare-mcp',
    configResolved(config) {
      projectRoot = resolve(config.root)
      aliases = config.resolve.alias
      isBuild = config.command === 'build'
      hasCloudflarePlugin = config.plugins.some((plugin) =>
        plugin.name.startsWith('vite-plugin-cloudflare')
      )
    },
    resolveId: {
      order: 'pre',
      async handler(source, importer, resolveOptions) {
        const resolveFromCandidates = async (
          candidates: ReadonlyArray<string | undefined>,
          fallbackPath: string,
          warnOnFallback: boolean
        ) => {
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
          if (warnOnFallback) {
            this.warn(
              `Could not resolve "${source}" from the project; falling back to the local plugin path`
            )
          }
          return fallbackPath
        }

        if (source === RUNTIME_PACKAGE_SPECIFIER) {
          const specPath = importer ? fromOpenApiVirtualId(importer) : undefined
          return resolveFromCandidates(
            [
              specPath ?? importer,
              specPath ? importersBySpec.get(specPath) : undefined,
              projectRoot ? join(projectRoot, 'package.json') : undefined
            ],
            runtimePath,
            true
          )
        }

        if (source === SKILLS_PACKAGE_SPECIFIER && importer && skills.has(importer)) {
          return resolveFromCandidates(
            [
              skills.get(importer)?.importer,
              projectRoot ? join(projectRoot, 'package.json') : undefined
            ],
            skillsRuntimePath,
            false
          )
        }

        if (workerdBinAssets.has(source)) {
          return { id: source, external: true }
        }

        if (
          fromOpenApiVirtualId(source) !== undefined ||
          skills.has(source) ||
          source.startsWith(VIRTUAL_SKILLS_DATA_PREFIX)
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
          if (!projectRoot) {
            this.error('Missing Vite project root')
          }
          const folder = resolveSkillFolder(rawTarget, importer, single, projectRoot, aliases)
          const id = VIRTUAL_SKILLS_PREFIX + (single ? 'one:' : 'all:') + folder + VIRTUAL_SUFFIX
          skills.set(id, { folder, single, importer })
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
        if (id.startsWith(VIRTUAL_SKILLS_DATA_PREFIX)) {
          const bytes = packedData.get(id)
          if (bytes === undefined) {
            this.error(`Missing packed skills buffer for ${id}`)
          }
          const code = [
            `const s = ${encodeLatin1Literal(bytes)}`,
            'const b = new Uint8Array(s.length)',
            'for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i)',
            'export default b.buffer',
            ''
          ].join('\n')
          return { code, map: { mappings: '' }, moduleType: 'js' }
        }

        const target = skills.get(id)
        if (target) {
          if (!projectRoot || !isWithinRoot(target.folder, projectRoot)) {
            this.error('Only project subdirectories are supported for skills imports')
          }
          const { buffer, treeCode } = await compileSkills(
            target,
            projectRoot,
            options.skills,
            (path) => this.addWatchFile(path)
          )
          const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 12)
          const consumer = this.environment?.config?.consumer
          const emitsAssets =
            consumer === 'client' || Boolean(this.environment?.config?.build?.emitAssets)
          const workerdBuild =
            isBuild &&
            emitsAssets &&
            (Boolean(this.environment?.config?.resolve?.conditions?.includes('workerd')) ||
              (hasCloudflarePlugin && consumer !== 'client'))

          let dataSpecifier: string
          if (workerdBuild) {
            const fileName = `mcp-skills-${hash}.bin`
            const ref = this.emitFile({ type: 'asset', fileName, source: buffer })
            const sentinel = `__CLOUDFLARE_MCP_SKILLS_BIN_${hash}__`
            workerdBinAssets.set(sentinel, ref)
            dataSpecifier = sentinel
          } else {
            const previousDataId = activeDataIdBySkillsId.get(id)
            const dataId = toSkillsDataVirtualId(id, hash)
            if (previousDataId !== undefined && previousDataId !== dataId) {
              packedData.delete(previousDataId)
            }
            activeDataIdBySkillsId.set(id, dataId)
            packedData.set(dataId, buffer)
            dataSpecifier = dataId
          }

          const code = [
            `import data from ${JSON.stringify(dataSpecifier)}`,
            `import { packedSkillFiles } from ${JSON.stringify(SKILLS_PACKAGE_SPECIFIER)}`,
            `export default /* @__PURE__ */ packedSkillFiles(data, /* @__PURE__ */ JSON.parse(${JSON.stringify(treeCode)}))`,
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
    renderChunk(code, chunk) {
      if (workerdBinAssets.size === 0) {
        return null
      }
      let next = code
      for (const [sentinel, ref] of workerdBinAssets) {
        if (!next.includes(sentinel)) {
          continue
        }
        const assetFileName = this.getFileName(ref)
        let rel = posix.relative(posix.dirname(chunk.fileName), assetFileName)
        if (!rel.startsWith('.')) {
          rel = `./${rel}`
        }
        next = next.replaceAll(sentinel, rel)
      }
      return next === code ? null : { code: next, map: null }
    },
    hotUpdate({ file, modules }) {
      const changed = new Set(modules)
      const openApiMod = this.environment.moduleGraph.getModuleById(toOpenApiVirtualId(file))
      if (openApiMod) {
        this.environment.moduleGraph.invalidateModule(openApiMod)
        changed.add(openApiMod)
      }
      const resolvedFile = resolve(file)
      for (const [id, { folder }] of skills) {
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
