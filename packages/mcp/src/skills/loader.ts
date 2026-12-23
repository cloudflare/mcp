import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  isInputRequiredResult
} from '@modelcontextprotocol/server'
import type {
  ReadResourceCallback,
  ReadResourceResult,
  ReadResourceTemplateCallback,
  Resource as SdkResource,
  ResourceTemplate as SdkResourceTemplate,
  ResourceTemplateType,
  UriTemplate
} from '@modelcontextprotocol/server'
import {
  RESOURCES_DIRECTORY_READ_METHOD,
  SKILLS_EXTENSION_ID,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD,
  SkillCatalog,
  SkillsExtension
} from '@modelcontextprotocol/server/ext/skills'
import type {
  DirectoryResource,
  GetSkillResult,
  ListSkillsResult,
  ReadResourceDirectoryResult,
  Skill,
  SkillCacheScope,
  SkillCatalogOptions,
  SkillFiles
} from '@modelcontextprotocol/server/ext/skills'
import type { HandleContext } from '../context.js'

/**
 * Options for loading a {@link SkillCatalog} from a {@link SkillFiles} adapter.
 */
export interface SkillsCatalogConfig extends SkillCatalogOptions {
  /** Storage adapter supplying skill directories and files. */
  readonly files: SkillFiles
}

/**
 * A static skills catalog, storage adapter, or storage adapter with catalog options.
 */
export type SkillsInput = SkillsExtension | SkillFiles | SkillsCatalogConfig

/**
 * Resolves skills per request from the request's {@link HandleContext}.
 */
export type SkillsFactory = (context: HandleContext) => SkillsInput | Promise<SkillsInput>

/**
 * Skills configuration accepted by {@link Source.skills} and {@link ServerOptions.skills}.
 */
export type SkillsOption = SkillsInput | SkillsFactory

interface CacheHint {
  readonly ttlMs: number
  readonly cacheScope: SkillCacheScope
}

export type AdvertisedSkillsCapability = {
  readonly directoryRead?: boolean
}

interface NormalizedSkillsInput {
  readonly root?: string | undefined
  readonly load: () => Promise<SkillsHandle>
}

interface StandardSchema<Output> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (
      value: unknown
    ) =>
      | { readonly value: Output }
      | { readonly issues: ReadonlyArray<{ readonly message: string }> }
    readonly types?: { readonly input: unknown; readonly output: Output }
  }
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Internal record guard for param validation.
function isRecord(value: unknown): value is { [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function standardSchema<Output>(
  validate: (
    value: unknown
  ) => { readonly value: Output } | { readonly issues: ReadonlyArray<{ readonly message: string }> }
): StandardSchema<Output> {
  return {
    '~standard': {
      version: 1,
      vendor: '@cloudflare/mcp',
      validate
    }
  }
}

export const ListSkillsParamsSchema = standardSchema<{ readonly cursor?: string | undefined }>(
  (value) => {
    if (value === undefined) {
      return { value: {} }
    }
    if (!isRecord(value)) {
      return { issues: [{ message: 'Expected an object' }] }
    }
    if (value.cursor !== undefined && typeof value.cursor !== 'string') {
      return { issues: [{ message: 'cursor must be a string' }] }
    }
    return { value: value.cursor === undefined ? {} : { cursor: value.cursor } }
  }
)

export const GetSkillParamsSchema = standardSchema<{ readonly uri: string }>((value) => {
  if (!isRecord(value) || typeof value.uri !== 'string') {
    return { issues: [{ message: 'uri must be a string' }] }
  }
  return { value: { uri: value.uri } }
})

export const ReadResourceDirectoryParamsSchema = standardSchema<{
  readonly uri: string
  readonly cursor?: string | undefined
}>((value) => {
  if (!isRecord(value) || typeof value.uri !== 'string') {
    return { issues: [{ message: 'uri must be a string' }] }
  }
  if (value.cursor !== undefined && typeof value.cursor !== 'string') {
    return { issues: [{ message: 'cursor must be a string' }] }
  }
  return {
    value:
      value.cursor === undefined ? { uri: value.uri } : { uri: value.uri, cursor: value.cursor }
  }
})

type SkillsRequestContext = Parameters<NonNullable<SdkResourceTemplate['listCallback']>>[0]

/**
 * Uniform runtime handle for one or more composed {@link SkillsExtension}
 * instances, dispatched lazily from `sdk.setRequestHandler(...)`.
 */
export interface SkillsHandle {
  readonly baseRoot?: string | undefined
  readonly capability: AdvertisedSkillsCapability
  readonly resourceTemplates: ReadonlyArray<ResourceTemplateType>
  readonly listSkills: (
    params: { readonly cursor?: string | undefined },
    modern: boolean,
    ctx: SkillsRequestContext
  ) => Promise<ListSkillsResult>
  readonly getSkill: (
    params: { readonly uri: string },
    modern: boolean,
    ctx: SkillsRequestContext
  ) => Promise<GetSkillResult>
  readonly readDirectory?:
    | ((
        params: { readonly uri: string; readonly cursor?: string | undefined },
        modern: boolean,
        ctx: SkillsRequestContext
      ) => Promise<ReadResourceDirectoryResult>)
    | undefined
  readonly listResources: (ctx: SkillsRequestContext) => Promise<ReadonlyArray<SdkResource>>
  readonly readResource: (
    uri: string,
    modern: boolean,
    ctx: SkillsRequestContext
  ) => Promise<ReadResourceResult>
}

export interface SkillsResolver {
  readonly roots: ReadonlyArray<string>
  readonly load: (context: HandleContext) => Promise<SkillsHandle>
}

function stripLegacyCache<T extends { readonly ttlMs?: number; readonly cacheScope?: string }>(
  result: T,
  modern: boolean
): T {
  if (modern) {
    return result
  }
  const { ttlMs: _ttlMs, cacheScope: _cacheScope, ...rest } = result
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Legacy MCP omits 2026 cache fields while keeping the rest of the result shape.
  return rest as T
}

const adapterCache = new WeakMap<SkillsExtension, SkillsHandle>()

type ExtensionResult = ListSkillsResult | GetSkillResult | ReadResourceDirectoryResult
interface CapturedParams {
  readonly uri?: string | undefined
  readonly cursor?: string | undefined
}
type CapturedHandler = (
  params: CapturedParams,
  ctx: SkillsRequestContext
) => Promise<ExtensionResult>

/**
 * Extracts direct handler callbacks from a {@link SkillsExtension} once by
 * attaching it to a detached {@link McpServer} capture host. The capture host
 * always reports `2026-07-28` so concurrent legacy/modern requests never race
 * on protocol version state; legacy calls strip `ttlMs`/`cacheScope` per request.
 */
function adaptExtension(extension: SkillsExtension): SkillsHandle {
  const existing = adapterCache.get(extension)
  if (existing !== undefined) {
    return existing
  }

  let uriTemplate = 'skill://{+path}'
  let templateMatcher: UriTemplate | undefined
  let listResourcesCallback: SdkResourceTemplate['listCallback']
  let cacheHint: CacheHint | undefined
  let readCallback: ReadResourceTemplateCallback | undefined
  const handlers = new Map<string, CapturedHandler>()
  let capability: AdvertisedSkillsCapability = {}

  const host = new McpServer({ name: '', version: '' })
  const originalRegisterResource = host.registerResource.bind(host)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Intercepting McpServer.registerResource on a detached host to capture the template and read callback.
  host.registerResource = ((
    name: string,
    uriOrTemplate: string | SdkResourceTemplate,
    metadata: { readonly cacheHint?: CacheHint } | undefined,
    callback: ReadResourceCallback | ReadResourceTemplateCallback
  ) => {
    cacheHint = metadata?.cacheHint
    if (typeof uriOrTemplate === 'string') {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- String uriOrTemplate uses the fixed resource overload.
      const fixedCallback = callback as ReadResourceCallback
      return originalRegisterResource(name, uriOrTemplate, metadata ?? {}, fixedCallback)
    }
    uriTemplate = uriOrTemplate.uriTemplate.toString()
    templateMatcher = uriOrTemplate.uriTemplate
    listResourcesCallback = uriOrTemplate.listCallback
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Non-string uriOrTemplate uses the template callback overload.
    readCallback = callback as ReadResourceTemplateCallback
    return originalRegisterResource(name, uriOrTemplate, metadata ?? {}, readCallback)
  }) as McpServer['registerResource']

  host.server.getNegotiatedProtocolVersion = () => '2026-07-28'
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Intercepting Server.setRequestHandler on a detached host to capture skills/* handlers.
  host.server.setRequestHandler = ((
    method: string,
    _schemas: unknown,
    handler: CapturedHandler
  ) => {
    handlers.set(method, handler)
  }) as typeof host.server.setRequestHandler
  host.server.registerCapabilities = (caps) => {
    const ext = caps.extensions?.[SKILLS_EXTENSION_ID]
    if (isRecord(ext)) {
      capability = ext.directoryRead === true ? { directoryRead: true } : {}
    }
  }

  extension.attach(host)

  const listHandler = handlers.get(SKILLS_LIST_METHOD)
  const getHandler = handlers.get(SKILLS_GET_METHOD)
  const readDirectoryHandler = handlers.get(RESOURCES_DIRECTORY_READ_METHOD)
  const baseRoot = uriTemplate.endsWith('{+path}')
    ? uriTemplate.slice(0, -'{+path}'.length)
    : undefined

  const handle: SkillsHandle = {
    baseRoot,
    capability,
    resourceTemplates: [{ uriTemplate, name: SKILLS_EXTENSION_ID }],
    async listSkills(params, modern, ctx) {
      if (!listHandler) {
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found')
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Captured directly from SkillsExtension.attach for skills/list.
      const result = (await listHandler(params, ctx)) as ListSkillsResult
      return stripLegacyCache(result, modern)
    },
    async getSkill(params, modern, ctx) {
      if (!getHandler) {
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found')
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Captured directly from SkillsExtension.attach for skills/get.
      const result = (await getHandler(params, ctx)) as GetSkillResult
      return stripLegacyCache(result, modern)
    },
    readDirectory: readDirectoryHandler
      ? async (params, modern, ctx) => {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Captured directly from SkillsExtension.attach for resources/directory/read.
          const result = (await readDirectoryHandler(params, ctx)) as ReadResourceDirectoryResult
          return stripLegacyCache(result, modern)
        }
      : undefined,
    async listResources(ctx) {
      if (!listResourcesCallback) {
        return []
      }
      return (await listResourcesCallback(ctx)).resources
    },
    async readResource(uri, modern, ctx) {
      let url: URL
      try {
        url = new URL(uri)
      } catch {
        throw new ResourceNotFoundError(uri)
      }
      const variables = templateMatcher?.match(url.href)
      if (!variables || !readCallback) {
        throw new ResourceNotFoundError(uri)
      }
      const result = await readCallback(url, variables, ctx)
      if (isInputRequiredResult(result)) {
        throw new ResourceNotFoundError(uri)
      }
      if (modern && cacheHint !== undefined) {
        return { ...result, ...cacheHint }
      }
      return result
    }
  }

  adapterCache.set(extension, handle)
  return handle
}

function combineCacheHints(hints: ReadonlyArray<CacheHint>): CacheHint {
  if (hints.length === 0) {
    return { ttlMs: 0, cacheScope: 'private' }
  }
  let ttlMs = Number.POSITIVE_INFINITY
  let cacheScope: SkillCacheScope = 'public'
  for (const hint of hints) {
    if (hint.ttlMs < ttlMs) {
      ttlMs = hint.ttlMs
    }
    if (hint.cacheScope === 'private') {
      cacheScope = 'private'
    }
  }
  return { ttlMs: Number.isFinite(ttlMs) ? ttlMs : 0, cacheScope }
}

function normalizeScheme(uri: string): string {
  return uri.replace(/^[a-z][a-z\d+.-]*:/i, (scheme) => scheme.toLowerCase())
}

function matchesBaseRoot(uri: string, baseRoot: string | undefined): boolean {
  if (baseRoot === undefined) {
    return true
  }
  return normalizeScheme(uri).startsWith(normalizeScheme(baseRoot))
}

function isSkillNotFoundError(error: unknown): boolean {
  return (
    ProtocolError.isInstance(error) &&
    error.code === ProtocolErrorCode.InvalidParams &&
    error.message.startsWith('No skill is served at ')
  )
}

function isNotDirectoryError(error: unknown): boolean {
  return (
    ProtocolError.isInstance(error) &&
    error.code === ProtocolErrorCode.InvalidParams &&
    error.message.endsWith(' is not a directory resource')
  )
}

/**
 * Lazily composes multiple {@link SkillsHandle}s without pre-draining
 * `skills/list`, so `SkillCatalog.reload()` and dynamic `SkillsExtension`s
 * remain live on every request.
 */
function composeHandles(handles: ReadonlyArray<SkillsHandle>): SkillsHandle {
  const seenTemplates = new Set<string>()
  const resourceTemplates: Array<ResourceTemplateType> = []
  for (const handle of handles) {
    for (const template of handle.resourceTemplates) {
      if (!seenTemplates.has(template.uriTemplate)) {
        seenTemplates.add(template.uriTemplate)
        resourceTemplates.push(template)
      }
    }
  }

  const directoryHandles = handles.filter(
    (
      handle
    ): handle is SkillsHandle & {
      readonly readDirectory: NonNullable<SkillsHandle['readDirectory']>
    } => handle.readDirectory !== undefined
  )
  const capability: AdvertisedSkillsCapability =
    directoryHandles.length > 0 ? { directoryRead: true } : {}

  return {
    capability,
    resourceTemplates,
    async listSkills(params, modern, ctx) {
      if (params.cursor !== undefined) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown cursor')
      }
      const allSkills: Array<Skill> = []
      const seenUris = new Set<string>()
      const cacheHints: Array<CacheHint> = []

      for (const handle of handles) {
        let cursor: string | undefined
        let recordedHint = false
        for (;;) {
          const page = await handle.listSkills(cursor === undefined ? {} : { cursor }, true, ctx)
          if (!recordedHint) {
            cacheHints.push({ ttlMs: page.ttlMs, cacheScope: page.cacheScope })
            recordedHint = true
          }
          for (const skill of page.skills) {
            if (seenUris.has(skill.uri)) {
              throw new Error(`Duplicate skill URI: ${skill.uri}`)
            }
            seenUris.add(skill.uri)
            allSkills.push(skill)
          }
          if (page.nextCursor === undefined) {
            break
          }
          cursor = page.nextCursor
        }
      }

      allSkills.sort((a, b) => compareCodeUnits(a.uri, b.uri))
      const combinedCache = combineCacheHints(cacheHints)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Legacy MCP omits 2026 cache fields.
      return (
        modern ? { skills: allSkills, ...combinedCache } : { skills: allSkills }
      ) as ListSkillsResult
    },
    async getSkill(params, modern, ctx) {
      const candidates = handles.filter((handle) => matchesBaseRoot(params.uri, handle.baseRoot))
      let found: GetSkillResult | undefined
      for (const handle of candidates) {
        try {
          const result = await handle.getSkill(params, modern, ctx)
          if (found !== undefined) {
            throw new Error(`Duplicate skill URI: ${params.uri}`)
          }
          found = result
        } catch (error) {
          if (isSkillNotFoundError(error)) {
            continue
          }
          throw error
        }
      }
      if (found === undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `No skill is served at ${params.uri}`
        )
      }
      return found
    },
    readDirectory:
      directoryHandles.length > 0
        ? async (params, modern, ctx) => {
            const matched: Array<{
              readonly handle: SkillsHandle & {
                readonly readDirectory: NonNullable<SkillsHandle['readDirectory']>
              }
              readonly firstPage: ReadResourceDirectoryResult
            }> = []
            for (const handle of directoryHandles) {
              try {
                const firstPage = await handle.readDirectory(params, true, ctx)
                matched.push({ handle, firstPage })
              } catch (error) {
                if (isNotDirectoryError(error)) {
                  continue
                }
                throw error
              }
            }
            const firstMatch = matched[0]
            if (firstMatch === undefined) {
              throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `${params.uri} is not a directory resource`
              )
            }
            if (matched.length === 1) {
              return stripLegacyCache(firstMatch.firstPage, modern)
            }
            if (params.cursor !== undefined) {
              throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown cursor')
            }
            const byUri = new Map<string, DirectoryResource>()
            const cacheHints: Array<CacheHint> = []
            for (const { handle, firstPage } of matched) {
              cacheHints.push({ ttlMs: firstPage.ttlMs, cacheScope: firstPage.cacheScope })
              let page: ReadResourceDirectoryResult = firstPage
              for (;;) {
                for (const resource of page.resources) {
                  if (!byUri.has(resource.uri)) {
                    byUri.set(resource.uri, resource)
                  }
                }
                if (page.nextCursor === undefined) {
                  break
                }
                page = await handle.readDirectory(
                  { uri: params.uri, cursor: page.nextCursor },
                  true,
                  ctx
                )
              }
            }
            const resources = [...byUri.values()].toSorted((a, b) => compareCodeUnits(a.uri, b.uri))
            const combinedCache = combineCacheHints(cacheHints)
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Legacy MCP omits 2026 cache fields.
            return (
              modern ? { resources, ...combinedCache } : { resources }
            ) as ReadResourceDirectoryResult
          }
        : undefined,
    async listResources(ctx) {
      const lists = await Promise.all(handles.map((handle) => handle.listResources(ctx)))
      const seen = new Set<string>()
      const merged: Array<SdkResource> = []
      for (const list of lists) {
        for (const resource of list) {
          if (seen.has(resource.uri)) {
            throw new Error(`Duplicate skill URI: ${resource.uri}`)
          }
          seen.add(resource.uri)
          merged.push(resource)
        }
      }
      return merged
    },
    async readResource(uri, modern, ctx) {
      const candidates = handles.filter((handle) => matchesBaseRoot(uri, handle.baseRoot))
      for (const handle of candidates) {
        try {
          return await handle.readResource(uri, modern, ctx)
        } catch (error) {
          if (ResourceNotFoundError.isInstance(error)) {
            continue
          }
          throw error
        }
      }
      throw new ResourceNotFoundError(uri)
    }
  }
}

function isCatalogConfig(value: SkillsInput): value is SkillsCatalogConfig {
  return 'files' in value && (!('list' in value) || typeof value.list !== 'function')
}

function assertValidPageSize(pageSize: number | undefined): void {
  if (
    pageSize !== undefined &&
    pageSize !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(pageSize) || pageSize <= 0)
  ) {
    throw new RangeError(
      `skills pageSize must be a positive integer or Infinity (got ${String(pageSize)})`
    )
  }
}

interface SingleSkillsResolver {
  readonly root?: string | undefined
  readonly isStatic: boolean
  readonly load: (context: HandleContext) => Promise<SkillsHandle>
}

/** Match the SDK's relative prefix normalization and joinUri encoding, including trailing slashes. */
function skillsRoot(prefix = ''): string {
  const parts = prefix.split('/').filter((part) => part !== '' && part !== '.')
  const [authority, ...rest] = parts
  if (authority === undefined) {
    return 'skill://'
  }
  const encodedRest = rest.map((segment) =>
    segment === '..' ? '%2E%2E' : encodeURIComponent(segment)
  )
  return ['skill://' + encodeURIComponent(authority), ...encodedRest].join('/') + '/'
}

function normalize(input: SkillsInput): NormalizedSkillsInput {
  // oxlint-disable-next-line @nkzw/no-instanceof -- Preloaded extensions own their URI namespace.
  if (input instanceof SkillsExtension) {
    return { load: async () => adaptExtension(input) }
  }
  const { files, ...options } = isCatalogConfig(input) ? input : { files: input }
  assertValidPageSize(options.pageSize)
  return {
    root: skillsRoot(options.prefix),
    load: async () =>
      adaptExtension(
        await SkillsExtension.load(files, { ...options, strict: options.strict ?? true })
      )
  }
}

/** Only settled catalogs can cross Workers request boundaries. */
function createSingleResolver(skills: SkillsOption): SingleSkillsResolver {
  if (typeof skills === 'function') {
    return {
      isStatic: false,
      load: async (context) => normalize(await skills(context)).load()
    }
  }
  const catalog = normalize(skills)
  // oxlint-disable-next-line @nkzw/no-instanceof -- Custom SkillsExtension sources (such as r2Skills) may change over time; only SkillCatalog and SkillFiles catalogs are static.
  const isStatic = !(skills instanceof SkillsExtension) || skills instanceof SkillCatalog
  let cached: SkillsHandle | undefined
  return {
    root: catalog.root,
    isStatic,
    async load() {
      if (cached !== undefined) {
        return cached
      }
      const loaded = await catalog.load()
      return (cached ??= loaded)
    }
  }
}

/**
 * Builds a lazy, Workers-safe resolver for one or more {@link SkillsOption}s
 * collected from `options.skills` and `options.sources[i].skills`.
 */
export function createSkillsResolver(skillsOptions: ReadonlyArray<SkillsOption>): SkillsResolver {
  // Eagerly reject duplicate skill URIs across preloaded SkillCatalog instances.
  const seenPreloaded = new Set<string>()
  for (const option of skillsOptions) {
    // oxlint-disable-next-line @nkzw/no-instanceof -- Preloaded SkillCatalog exposes entries synchronously.
    if (option instanceof SkillCatalog) {
      for (const entry of option.entries) {
        if (seenPreloaded.has(entry.uri)) {
          throw new Error(`Duplicate skill URI: ${entry.uri}`)
        }
        seenPreloaded.add(entry.uri)
      }
    }
  }

  const resolvers = skillsOptions.map(createSingleResolver)
  const roots: Array<string> = []
  for (const resolver of resolvers) {
    if (resolver.root !== undefined) {
      roots.push(resolver.root)
    }
  }

  const single = resolvers[0]
  if (resolvers.length === 1 && single !== undefined) {
    return {
      roots,
      load: single.load
    }
  }

  const allStatic = resolvers.every((resolver) => resolver.isStatic)
  let cachedComposed: SkillsHandle | undefined

  return {
    roots,
    async load(context) {
      if (allStatic && cachedComposed !== undefined) {
        return cachedComposed
      }
      const handles = await Promise.all(resolvers.map((resolver) => resolver.load(context)))
      const composed = composeHandles(handles)
      return allStatic ? (cachedComposed ??= composed) : composed
    }
  }
}
