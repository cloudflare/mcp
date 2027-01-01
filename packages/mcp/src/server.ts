import {
  LATEST_PROTOCOL_VERSION,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  SUPPORTED_PROTOCOL_VERSIONS,
  UriTemplate,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest
} from '@modelcontextprotocol/server'
import type {
  CallToolResult,
  GetPromptResult,
  Icon,
  Implementation,
  Prompt as SdkPrompt,
  PromptArgument,
  Resource as SdkResource,
  ResourceMetadata as SdkResourceMetadata,
  ResourceTemplateType,
  ServerCapabilities,
  ServerOptions as SdkServerOptions,
  Tool as SdkTool
} from '@modelcontextprotocol/server'
import {
  RESOURCES_DIRECTORY_READ_METHOD,
  SKILLS_EXTENSION_ID,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD
} from '@modelcontextprotocol/server/ext/skills'
import {
  GetSkillParamsSchema,
  ListSkillsParamsSchema,
  ReadResourceDirectoryParamsSchema,
  createSkillsResolver
} from './skills/loader.js'
import type { SkillsHandle, SkillsOption } from './skills/loader.js'
import { handleContext, createContext } from './context.js'
import type { HandleContext, Context } from './context.js'
import type { Prompt } from './prompt.js'
import type { Resource, ResourceTemplate } from './resource.js'
import { lazyValidator, toJsonSchema } from './schema.js'
import type { JsonSchema, Validation } from './schema.js'
import type { Source } from './source.js'
import { ToolError } from './tool.js'
import type { Tool } from './tool.js'

/**
 * Options for {@link createServer}. They set what the server tells clients
 * about itself and the tools, resources, prompts and skills it serves. Those in
 * `sources` come after the options' own.
 */
export interface ServerOptions extends Source {
  /** The server's name, reported to clients. */
  readonly name: string
  /** The server's version, reported to clients. */
  readonly version: string
  /** A display name for the server. */
  readonly title?: string
  /** How to use the server. Clients may add it to the model's context. */
  readonly instructions?: string
  /** Further tools, resources, prompts and skills, grouped in sources. */
  readonly sources?: ReadonlyArray<Source>
}

/** Options for one call to `server.fetch`. */
export interface ServeOptions {
  /**
   * The values the request's handlers get in their {@link HandleContext}.
   * Without it, each request starts with an empty context.
   */
  readonly context?: Context
}

/**
 * An MCP server over Streamable HTTP, created with {@link createServer}. Use
 * it as a Worker's handler. Export it as the default, or call its `fetch`
 * from your own handler, for example to pass a {@link Context}.
 */
export interface Server {
  /**
   * Serves an MCP request. The response is one JSON response, sent once the
   * request's calls finish, or the `Response` a handler threw.
   */
  fetch(request: Request, options?: ServeOptions): Promise<Response>
}

/**
 * What the calls of one HTTP request share.
 */
interface RequestState {
  /**
   * The first `Response` a call threw, which answers the request.
   */
  answer?: Response
}

interface ToolEntry {
  readonly definition: Tool
  readonly tool: SdkTool
  readonly validate: (value: unknown) => Promise<Validation>
  readonly validateOutput?: (value: unknown) => Promise<Validation>
}

interface PromptEntry {
  readonly definition: Prompt
  readonly prompt: SdkPrompt
  readonly validate: (value: unknown) => Promise<Validation>
}

const ANY_OBJECT: JsonSchema = { type: 'object' }
const SKILLS_UNAVAILABLE_WARNING = 'Skills catalog unavailable; serving without skills'

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A type guard for any non-array object; callers narrow its fields.
function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isModernVersion(version: string | undefined): boolean {
  return version !== undefined && version >= '2026-07-28'
}

function normalizeUriScheme(uri: string): string {
  return uri.replace(/^[a-z][a-z\d+.-]*:/i, (scheme) => scheme.toLowerCase())
}

/** Adds `item` to `index` under `key`, throwing when an earlier item has the key. */
function addUnique<T>(index: Map<string, T>, kind: string, key: string, item: T): void {
  if (index.has(key)) {
    throw new Error(`Duplicate ${kind}: ${key}`)
  }
  index.set(key, item)
}

/** An MCP tool or prompt schema as JSON Schema, which must describe an object. */
function objectSchema(kind: string, name: string, schema: JsonSchema): JsonSchema {
  if (schema.type === undefined) {
    return { type: 'object', ...schema }
  }
  if (schema.type !== 'object') {
    throw new Error(
      `The ${kind} schema of ${name} must describe an object, not ${JSON.stringify(schema.type)}`
    )
  }
  return schema
}

/** Display metadata that tools, prompts and resources share. */
type Metadata = Pick<SdkTool, 'title' | 'description' | 'icons' | '_meta'>

/** Copies the display metadata `source` defines onto `target`. */
function copyMetadata(
  target: Metadata,
  source: {
    readonly title?: string | undefined
    readonly description?: string | undefined
    readonly icons?: ReadonlyArray<Icon> | undefined
    readonly _meta?: Metadata['_meta']
  }
): void {
  if (source.title !== undefined) {
    target.title = source.title
  }
  if (source.description !== undefined) {
    target.description = source.description
  }
  if (source.icons) {
    target.icons = [...source.icons]
  }
  if (source._meta) {
    target._meta = source._meta
  }
}

function toolEntry(definition: Tool): ToolEntry {
  const input = definition.inputSchema ?? ANY_OBJECT
  const { name, outputSchema, annotations } = definition
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- objectSchema has checked the input schema describes an object, as the SDK's Tool requires.
  const tool = { name, inputSchema: objectSchema('input', name, toJsonSchema(input)) } as SdkTool
  copyMetadata(tool, definition)
  if (outputSchema) {
    tool.outputSchema = objectSchema(
      'output',
      name,
      toJsonSchema(outputSchema, 'output')
    ) as SdkTool['outputSchema']
  }
  if (annotations) {
    tool.annotations = annotations
  }
  const entry: ToolEntry = { definition, tool, validate: lazyValidator(input) }
  return outputSchema ? { ...entry, validateOutput: lazyValidator(outputSchema) } : entry
}

/** Each property of a prompt's argument schema as a prompt argument. */
function promptArguments(schema: JsonSchema): Array<PromptArgument> {
  const properties = isObject(schema.properties) ? schema.properties : {}
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const args: Array<PromptArgument> = []
  for (const [name, property] of Object.entries(properties)) {
    const arg: PromptArgument = { name }
    if (isObject(property) && typeof property.description === 'string') {
      arg.description = property.description
    }
    if (required.has(name)) {
      arg.required = true
    }
    args.push(arg)
  }
  return args
}

function promptEntry(definition: Prompt): PromptEntry {
  const { name } = definition
  const prompt: SdkPrompt = { name }
  copyMetadata(prompt, definition)
  if (definition.arguments) {
    prompt.arguments = promptArguments(
      objectSchema('arguments', name, toJsonSchema(definition.arguments))
    )
  }
  return { definition, prompt, validate: lazyValidator(definition.arguments ?? ANY_OBJECT) }
}

function resourceMetadata(definition: Resource | ResourceTemplate): SdkResourceMetadata {
  const metadata: SdkResourceMetadata = {}
  copyMetadata(metadata, definition)
  if (definition.mimeType !== undefined) {
    metadata.mimeType = definition.mimeType
  }
  if (definition.annotations) {
    metadata.annotations = definition.annotations
  }
  if ('size' in definition && definition.size !== undefined) {
    metadata.size = definition.size
  }
  return metadata
}

function resourceListing(resource: Resource): SdkResource {
  return { uri: resource.uri, name: resource.name, ...resourceMetadata(resource) }
}

function templateListing(definition: ResourceTemplate): ResourceTemplateType {
  return {
    uriTemplate: definition.uriTemplate,
    name: definition.name,
    ...resourceMetadata(definition)
  }
}

/**
 * Serves a 2025-era POST as one JSON response, where the SDK's stateless
 * fallback answers with a stream opened before the call runs. As in the
 * fallback, an aborted request closes the server, which aborts its calls;
 * as on the modern path, it is then answered with `499`, which no one reads.
 */
async function serveLegacyAsJson(request: Request, server: McpServer): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  })
  let teardown!: () => void
  // The transport never answers a request it was closed during.
  const closed = new Promise<Response>((resolve) => {
    teardown = () => {
      void transport.close()
      void server.close()
      resolve(new Response(null, { status: 499 }))
    }
  })
  request.signal.addEventListener('abort', teardown, { once: true })
  try {
    await server.connect(transport)
    return await Promise.race([transport.handleRequest(request), closed])
  } finally {
    request.signal.removeEventListener('abort', teardown)
    await transport.close()
    await server.close()
  }
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/**
 * A tool's result, checked against its output schema. A result without
 * `structuredContent`, or with one that doesn't match, becomes an error result
 * that keeps the handler's `content` and adds the reason, since MCP requires
 * matching `structuredContent` from a tool with an output schema unless the
 * result is an error. Error results are returned as they are.
 */
async function checkedOutput(
  name: string,
  result: CallToolResult,
  validateOutput: (value: unknown) => Promise<Validation>
): Promise<CallToolResult> {
  if (result.isError) {
    return result
  }
  let reason: string
  if (result.structuredContent === undefined) {
    reason = `Tool ${name} has an output schema but returned no structured content.`
  } else {
    const validation = await validateOutput(result.structuredContent)
    if (!('issues' in validation)) {
      return result
    }
    reason = `Tool ${name} returned structured content that doesn't match its output schema: ${validation.issues.join(', ')}`
  }
  const flagged: CallToolResult = {
    ...result,
    content: [...result.content, { type: 'text', text: reason }],
    isError: true
  }
  delete flagged.structuredContent
  return flagged
}

/**
 * Hints for arguments passed at the top level that the schema takes inside one
 * of its object properties, such as `petId goes in path: { "path": { "petId": … } }`.
 */
function misplacedHints(schema: JsonSchema, args: unknown): Array<string> {
  const hints: Array<string> = []
  if (!isObject(args) || !isObject(schema.properties)) {
    return hints
  }
  const properties = schema.properties
  for (const name of Object.keys(args)) {
    if (Object.hasOwn(properties, name)) {
      continue
    }
    for (const [group, property] of Object.entries(properties)) {
      if (
        isObject(property) &&
        isObject(property.properties) &&
        Object.hasOwn(property.properties, name)
      ) {
        hints.push(`${name} goes in ${group}: { "${group}": { "${name}": … } }.`)
        break
      }
    }
  }
  return hints
}

/**
 * Creates an MCP server for the tools, resources, prompts and skills in the
 * options and their sources.
 *
 * Create it once, at module scope, not per request. It prepares every
 * definition when it's created, and all requests share the result.
 *
 * @example
 * ```ts
 * const server = createServer({ name: 'example', version: '1.0.0', tools: [add] })
 *
 * export default server
 * ```
 *
 * @throws If two tools, prompts or resources share a name or URI, or a tool or prompt schema doesn't describe an object.
 */
export function createServer(options: ServerOptions): Server {
  const tools = new Map<string, ToolEntry>()
  const prompts = new Map<string, PromptEntry>()
  const resources = new Map<string, Resource>()
  const templates = new Map<string, { definition: ResourceTemplate; matcher: UriTemplate }>()
  const toolList: Array<SdkTool> = []
  const promptList: Array<SdkPrompt> = []
  const resourceList: Array<SdkResource> = []
  const templateList: Array<ResourceTemplateType> = []
  const skillsOptions: Array<SkillsOption> = []

  // The options' own primitives first, then each source's.
  const sources: ReadonlyArray<Source> = [options, ...(options.sources ?? [])]
  for (const source of sources) {
    for (const definition of source.tools ?? []) {
      const entry = toolEntry(definition)
      addUnique(tools, 'tool name', entry.tool.name, entry)
      toolList.push(entry.tool)
    }
    for (const definition of source.prompts ?? []) {
      const entry = promptEntry(definition)
      addUnique(prompts, 'prompt name', entry.prompt.name, entry)
      promptList.push(entry.prompt)
    }
    for (const resource of source.resources ?? []) {
      addUnique(resources, 'resource URI', resource.uri, resource)
      resourceList.push(resourceListing(resource))
    }
    for (const definition of source.resourceTemplates ?? []) {
      addUnique(templates, 'resource template', definition.uriTemplate, {
        definition,
        matcher: new UriTemplate(definition.uriTemplate)
      })
      templateList.push(templateListing(definition))
    }
    if (source.skills !== undefined) {
      skillsOptions.push(source.skills)
    }
  }

  const resolver = skillsOptions.length === 0 ? undefined : createSkillsResolver(skillsOptions)
  if (resolver) {
    for (const root of resolver.roots) {
      for (const uri of [...resources.keys(), ...templates.keys()]) {
        const normalized = normalizeUriScheme(uri)
        const literal = normalized.split('{')[0] ?? ''
        if (normalized.startsWith(root) || (normalized.includes('{') && root.startsWith(literal))) {
          throw new Error('Resource URI overlaps the skills namespace: ' + uri)
        }
      }
    }
  }

  const capabilities: ServerCapabilities = {}
  if (tools.size > 0) {
    capabilities.tools = { listChanged: false }
  }
  if (resources.size > 0 || templates.size > 0) {
    capabilities.resources = { listChanged: false }
  }
  if (prompts.size > 0) {
    capabilities.prompts = { listChanged: false }
  }
  const identity: Implementation = { name: options.name, version: options.version }
  if (options.title !== undefined) {
    identity.title = options.title
  }
  const serverOptions: SdkServerOptions = { capabilities }
  if (options.instructions !== undefined) {
    serverOptions.instructions = options.instructions
  }

  /** Calls a tool. Invalid arguments and errors the tool throws are error results, so the model can correct the call. */
  async function callTool(
    name: string,
    args: unknown,
    context: HandleContext
  ): Promise<CallToolResult> {
    const entry = tools.get(name)
    if (!entry) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`)
    }
    const given = args ?? {}
    const validation = await entry.validate(given)
    if ('issues' in validation) {
      const hints = misplacedHints(entry.tool.inputSchema, given)
      return errorResult(
        [`Invalid arguments for tool ${name}: ${validation.issues.join(', ')}`, ...hints].join(' ')
      )
    }
    try {
      const result = await entry.definition.handle(validation.value, context)
      return entry.validateOutput ? await checkedOutput(name, result, entry.validateOutput) : result
    } catch (error) {
      // oxlint-disable-next-line @nkzw/no-instanceof -- A thrown Response answers the HTTP request, and only its class identifies it.
      if (context.signal.aborted || ProtocolError.isInstance(error) || error instanceof Response) {
        throw error
      }
      if (error instanceof ToolError) {
        return error.result
      }
      return errorResult(error instanceof Error ? error.message : String(error))
    }
  }

  function matchResource(uri: string) {
    const resource = resources.get(uri)
    if (resource) {
      return (context: HandleContext) => resource.handle(context)
    }
    for (const { definition, matcher } of templates.values()) {
      const variables = matcher.match(uri)
      if (variables) {
        return (context: HandleContext) => definition.handle(uri, variables, context)
      }
    }
    return undefined
  }

  async function getPrompt(
    name: string,
    args: unknown,
    context: HandleContext
  ): Promise<GetPromptResult> {
    const entry = prompts.get(name)
    if (!entry) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown prompt: ${name}`)
    }
    const validation = await entry.validate(args ?? {})
    if ('issues' in validation) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Invalid arguments for prompt ${name}: ${validation.issues.join(', ')}`
      )
    }
    return entry.definition.handle(validation.value, context)
  }

  async function listResources(context: HandleContext): Promise<Array<SdkResource>> {
    // Templates list their resources concurrently.
    const pending: Array<ReadonlyArray<SdkResource> | Promise<ReadonlyArray<SdkResource>>> = []
    for (const { definition } of templates.values()) {
      if (definition.list) {
        pending.push(definition.list(context))
      }
    }
    const all = [...resourceList]
    for (const resourcesOfTemplate of await Promise.all(pending)) {
      all.push(...resourcesOfTemplate)
    }
    return all
  }

  async function tryLoadSkills(context: HandleContext): Promise<SkillsHandle | undefined> {
    if (!resolver) {
      return undefined
    }
    try {
      return await resolver.load(context)
    } catch (error) {
      // oxlint-disable-next-line @nkzw/no-instanceof -- A deliberate HTTP response takes precedence over JSON-RPC.
      if (error instanceof Response) {
        throw error
      }
      console.warn(SKILLS_UNAVAILABLE_WARNING, error)
      return undefined
    }
  }

  async function loadSkillsOrThrow(context: HandleContext): Promise<SkillsHandle> {
    const loaded = await tryLoadSkills(context)
    if (!loaded) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Skills catalog unavailable')
    }
    return loaded
  }

  /**
   * Computes capabilities for `server/discover` (2026-07-28), where the SDK's
   * built-in discover handler reads `server.getCapabilities()` synchronously.
   */
  async function loadDiscoverCapabilities(
    signal: AbortSignal,
    values: Context,
    state: RequestState
  ): Promise<ServerCapabilities> {
    try {
      const loaded = await tryLoadSkills(handleContext(signal, values))
      if (!loaded) {
        return { ...capabilities }
      }
      return {
        ...capabilities,
        resources: { listChanged: false },
        extensions: { [SKILLS_EXTENSION_ID]: loaded.capability }
      }
    } catch (error) {
      // oxlint-disable-next-line @nkzw/no-instanceof -- A thrown Response answers the HTTP request.
      if (error instanceof Response) {
        state.answer = error
        return { ...capabilities }
      }
      throw error
    }
  }

  /**
   * A fresh SDK server for one HTTP request. Its calls get `values`, and the
   * SDK's signal, which aborts when the client cancels the call or the
   * request is aborted. The first `Response` a call throws is kept in `state`.
   */
  function createSdkServer(
    values: Context,
    state: RequestState,
    discoverCapabilities?: ServerCapabilities
  ): McpServer {
    /** Runs a call with its context. */
    const run = async <T>(
      signal: AbortSignal,
      call: (context: HandleContext) => T | Promise<T>
    ): Promise<T> => {
      try {
        return await call(handleContext(signal, values))
      } catch (error) {
        // oxlint-disable-next-line @nkzw/no-instanceof -- A thrown Response answers the HTTP request, and only its class identifies it.
        if (!(error instanceof Response)) {
          throw error
        }
        if (state.answer) {
          await error.body?.cancel()
        } else {
          state.answer = error
        }
        // The JSON-RPC response this becomes is replaced by the answer.
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `The call was answered with HTTP ${error.status}`
        )
      }
    }

    const effectiveCapabilities: ServerCapabilities =
      discoverCapabilities ??
      (resolver ? { ...capabilities, resources: { listChanged: false } } : { ...capabilities })

    const server = new McpServer(identity, {
      ...serverOptions,
      capabilities: effectiveCapabilities
    })
    const sdk = server.server

    if (tools.size > 0) {
      sdk.setRequestHandler('tools/list', () => ({ tools: toolList }))
      sdk.setRequestHandler('tools/call', (message, ctx) =>
        run(ctx.mcpReq.signal, (context) =>
          callTool(message.params.name, message.params.arguments, context)
        )
      )
    }

    if (effectiveCapabilities.resources) {
      sdk.setRequestHandler('resources/list', async (_message, ctx) => ({
        resources: await run(ctx.mcpReq.signal, async (context) => {
          const custom = await listResources(context)
          const skills = await tryLoadSkills(context)
          if (!skills) {
            return custom
          }
          try {
            return [...custom, ...(await skills.listResources(ctx))]
          } catch (error) {
            // oxlint-disable-next-line @nkzw/no-instanceof -- A deliberate HTTP response takes precedence over JSON-RPC.
            if (error instanceof Response) {
              throw error
            }
            console.warn(SKILLS_UNAVAILABLE_WARNING, error)
            return custom
          }
        })
      }))
      sdk.setRequestHandler('resources/templates/list', async (_message, ctx) => ({
        resourceTemplates: await run(ctx.mcpReq.signal, async (context) => {
          const skills = await tryLoadSkills(context)
          return skills ? [...templateList, ...skills.resourceTemplates] : templateList
        })
      }))
      sdk.setRequestHandler('resources/read', (message, ctx) => {
        const uri = message.params.uri
        const customHandle = matchResource(uri)
        if (customHandle) {
          return run(ctx.mcpReq.signal, customHandle)
        }
        if (!resolver) {
          throw new ResourceNotFoundError(uri)
        }
        return run(ctx.mcpReq.signal, async (context) => {
          const skills = await loadSkillsOrThrow(context)
          return skills.readResource(uri, isModernVersion(sdk.getNegotiatedProtocolVersion()), ctx)
        })
      })
    }

    if (resolver) {
      sdk.setRequestHandler('initialize', (message, ctx) =>
        run(ctx.mcpReq.signal, async (context) => {
          const requestedVersion = message.params.protocolVersion
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : (SUPPORTED_PROTOCOL_VERSIONS[0] ?? LATEST_PROTOCOL_VERSION)
          const skills = await tryLoadSkills(context)
          const initCapabilities: ServerCapabilities = { ...capabilities }
          if (skills) {
            initCapabilities.resources = { listChanged: false }
            if (protocolVersion >= '2025-11-25') {
              initCapabilities.extensions = { [SKILLS_EXTENSION_ID]: skills.capability }
            }
          }
          if (options.instructions !== undefined) {
            return {
              protocolVersion,
              capabilities: initCapabilities,
              serverInfo: identity,
              instructions: options.instructions
            }
          }
          return {
            protocolVersion,
            capabilities: initCapabilities,
            serverInfo: identity
          }
        })
      )
      sdk.setRequestHandler(SKILLS_LIST_METHOD, { params: ListSkillsParamsSchema }, (params, ctx) =>
        run(ctx.mcpReq.signal, async (context) => {
          const skills = await loadSkillsOrThrow(context)
          try {
            return await skills.listSkills(
              params,
              isModernVersion(sdk.getNegotiatedProtocolVersion()),
              ctx
            )
          } catch (error) {
            // oxlint-disable-next-line @nkzw/no-instanceof -- Preserve protocol errors and deliberate HTTP responses.
            if (ProtocolError.isInstance(error) || error instanceof Response) {
              throw error
            }
            console.warn(SKILLS_UNAVAILABLE_WARNING, error)
            throw new ProtocolError(ProtocolErrorCode.InternalError, 'Skills catalog unavailable')
          }
        })
      )
      sdk.setRequestHandler(SKILLS_GET_METHOD, { params: GetSkillParamsSchema }, (params, ctx) =>
        run(ctx.mcpReq.signal, async (context) => {
          const skills = await loadSkillsOrThrow(context)
          return skills.getSkill(params, isModernVersion(sdk.getNegotiatedProtocolVersion()), ctx)
        })
      )
      sdk.setRequestHandler(
        RESOURCES_DIRECTORY_READ_METHOD,
        { params: ReadResourceDirectoryParamsSchema },
        (params, ctx) =>
          run(ctx.mcpReq.signal, async (context) => {
            const skills = await loadSkillsOrThrow(context)
            if (!skills.readDirectory) {
              throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found')
            }
            return skills.readDirectory(
              params,
              isModernVersion(sdk.getNegotiatedProtocolVersion()),
              ctx
            )
          })
      )
    }

    if (prompts.size > 0) {
      sdk.setRequestHandler('prompts/list', () => ({ prompts: promptList }))
      sdk.setRequestHandler('prompts/get', (message, ctx) =>
        run(ctx.mcpReq.signal, (context) =>
          getPrompt(message.params.name, message.params.arguments, context)
        )
      )
    }

    return server
  }

  return {
    async fetch(request, { context = createContext() } = {}) {
      const state: RequestState = {}
      const legacy = request.method === 'POST' && (await isLegacyRequest(request))
      const response = legacy
        ? await serveLegacyAsJson(request, createSdkServer(context, state))
        : await createMcpHandler(
            async ({ requestInfo }) => {
              const discoverCapabilities =
                resolver && requestInfo?.headers.get('mcp-method') === 'server/discover'
                  ? await loadDiscoverCapabilities(request.signal, context, state)
                  : undefined
              return createSdkServer(context, state, discoverCapabilities)
            },
            { responseMode: 'json' }
          ).fetch(request)
      if (state.answer) {
        await response.body?.cancel()
        return state.answer
      }
      return response
    }
  }
}
