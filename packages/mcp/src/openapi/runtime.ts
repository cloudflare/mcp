import { ProtocolError } from '@modelcontextprotocol/server'
import type { ToolAnnotations } from '@modelcontextprotocol/server'
import type { HandleContext } from '../context.js'
import type { Source } from '../source.js'
import { ToolError, tool } from '../tool.js'
import type { Tool } from '../tool.js'
import { isObject } from './json.js'
import type {
  BodyKind,
  BodyPlan,
  CompiledOperation,
  ContentParamKind,
  Endpoint,
  FileFieldPlan,
  FormEncoding,
  JsonObject,
  JsonValue,
  RequestPlan,
  Serialization,
  SerializationOptions
} from './json.js'
import { RequestBuildError, encodeBody, fillPath, queryString, requestHeaders } from './request.js'
import { toolResult } from './response.js'

/** Tool source generated from an OpenAPI document, with one tool per operation in document order. */
export interface OpenApiSource extends Source {
  readonly tools: ReadonlyArray<Tool>
}

/** Runtime serialization overrides accepted by a pre-compiled OpenAPI source factory. */
export type OpenApiRuntimeSerializationOptions = Pick<
  SerializationOptions,
  'encodeDelimiters' | 'serialize'
>

/** Runtime options passed to a pre-compiled OpenAPI source factory imported via `@cloudflare/mcp/vite`. */
export interface OpenApiRuntimeOptions {
  /**
   * Base URL for API requests (for example, `https://api.example.com/v1`).
   * Each operation's path is appended to this URL.
   */
  readonly baseUrl: string
  /**
   * Custom HTTP transport for outgoing API requests. Defaults to global `fetch`.
   * The request already includes the call's abort signal, and `context` carries
   * per-request values such as credentials read from the MCP request. Throwing
   * a `Response` (for example, a 401/403 auth challenge) sends that response
   * directly to the MCP client.
   */
  readonly fetch?: (request: Request, context: HandleContext) => Promise<Response>
  /**
   * Runtime serialization overrides (`encodeDelimiters` and `serialize`).
   * Schema-affecting options (`deepObject`, `formObjects`, `customSerialize`)
   * are configured at build time in `vite.config.ts`.
   */
  readonly serialization?: OpenApiRuntimeSerializationOptions
}

/** Factory exported by a `?source=openapi` import when using the `@cloudflare/mcp/vite` plugin. */
export type OpenApiSourceFactory = (options: OpenApiRuntimeOptions) => OpenApiSource

/**
 * JSON-serializable form of {@link FormEncoding}.
 *
 * @internal
 */
export type SerializedFormEncoding =
  | { readonly serialization: SerializedSerialization }
  | { readonly contentType: string }

/**
 * JSON-serializable form of {@link Serialization}.
 *
 * @internal
 */
export interface SerializedSerialization {
  readonly style: string
  readonly explode: boolean
  readonly allowReserved: boolean
  readonly contentType?: string
  readonly contentKind?: ContentParamKind
  readonly contentEncodings?: Readonly<Record<string, SerializedFormEncoding>>
}

/**
 * JSON-serializable form of {@link BodyPlan}.
 *
 * @internal
 */
export interface SerializedBodyPlan {
  readonly mediaType: string
  readonly kind: BodyKind
  readonly files?: Readonly<Record<string, FileFieldPlan>>
  readonly partContentTypes?: Readonly<Record<string, string>>
  readonly encodings?: Readonly<Record<string, SerializedFormEncoding>>
}

/**
 * JSON-serializable form of {@link RequestPlan} (without runtime `baseUrl` or `serialize`).
 *
 * @internal
 */
export interface SerializedRequestPlan {
  readonly method: string
  readonly endpoint: Endpoint
  readonly path: string
  readonly serializations?: Readonly<Record<string, SerializedSerialization>>
  readonly body?: SerializedBodyPlan
  readonly accept?: string
}

/**
 * JSON-serializable pre-compiled operation referencing shared `$defs` pools by key.
 *
 * @internal
 */
export interface SerializedOperation {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly inputDefs?: ReadonlyArray<string>
  readonly outputSchema?: JsonObject
  readonly outputDefs?: ReadonlyArray<string>
  readonly annotations: ToolAnnotations
  readonly plan: SerializedRequestPlan
}

/**
 * Pre-compiled OpenAPI bundle emitted by `@cloudflare/mcp/vite` with deduplicated `$defs` tables.
 *
 * @internal
 */
export interface CompiledOpenApiData {
  readonly inputDefs?: Readonly<Record<string, JsonValue>>
  readonly outputDefs?: Readonly<Record<string, JsonValue>>
  readonly serialization?: Pick<
    SerializationOptions,
    'deepObject' | 'formObjects' | 'encodeDelimiters'
  >
  /** True when compiled with `serialization.customSerialize: true`, requiring a runtime `serialize` callback. */
  readonly customSerialize?: boolean
  readonly operations: ReadonlyArray<SerializedOperation>
}

/**
 * Validates and normalizes `baseUrl`, stripping trailing slashes.
 *
 * @throws If `baseUrl` is not an absolute `http(s)` URL without a query or fragment.
 */
export function normalizeBaseUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl !== baseUrl.trim() || /[\t\r\n]/.test(baseUrl)) {
    throw new Error(`The baseUrl ${JSON.stringify(baseUrl)} is not an absolute URL`)
  }
  let parsedBase: URL
  try {
    parsedBase = new URL(baseUrl)
  } catch {
    throw new Error(`The baseUrl ${JSON.stringify(baseUrl)} is not an absolute URL`)
  }
  if (
    (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') ||
    parsedBase.search !== '' ||
    parsedBase.hash !== '' ||
    baseUrl.includes('?') ||
    baseUrl.includes('#')
  ) {
    throw new Error(
      `The baseUrl ${JSON.stringify(baseUrl)} must be an http(s) URL without a query or fragment`
    )
  }
  return parsedBase.href.replace(/\/+$/, '')
}

/** Extracts one argument group (`path`, `query`, `headers`, or `cookies`), defaulting to an empty object. */
function groupOf(value: unknown): JsonObject {
  return isObject(value) ? value : {}
}

/** Wraps a compiled OpenAPI operation as an executable MCP tool. */
export function openApiTool(
  { tool: compiled, plan }: CompiledOperation,
  send: (request: Request, context: HandleContext) => Promise<Response>
): Tool {
  const structured = compiled.outputSchema !== undefined
  return tool({
    name: compiled.name,
    description: compiled.description,
    inputSchema: compiled.inputSchema,
    ...(compiled.outputSchema && { outputSchema: compiled.outputSchema }),
    annotations: compiled.annotations,
    async handle(args, context) {
      const path = groupOf(args.path)
      const query = groupOf(args.query)
      const headerValues = groupOf(args.headers)
      const cookies = groupOf(args.cookies)
      const { body } = args
      let request: Request
      try {
        const url = plan.baseUrl + fillPath(plan, path) + queryString(plan, query)
        const headers = requestHeaders(plan, headerValues, cookies)
        const encoded =
          plan.body && body !== undefined
            ? encodeBody(plan.body, body, plan.serializationOptions, plan.endpoint)
            : undefined
        if (encoded?.contentType) {
          headers.set('content-type', encoded.contentType)
        }
        request = new Request(url, {
          method: plan.method,
          headers,
          ...(encoded && { body: encoded.content }),
          signal: context.signal
        })
      } catch (error) {
        if (error instanceof RequestBuildError) {
          return { content: [{ type: 'text', text: error.message }], isError: true }
        }
        throw error
      }
      let response: Response
      try {
        response = await send(request, context)
      } catch (error) {
        if (
          context.signal.aborted ||
          // oxlint-disable-next-line @nkzw/no-instanceof -- A thrown Response answers the HTTP request, and only its class identifies it.
          error instanceof Response ||
          error instanceof ToolError ||
          ProtocolError.isInstance(error)
        ) {
          throw error
        }
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`${request.method} ${request.url} failed: ${reason}`, { cause: error })
      }
      return toolResult(response, { url: request.url, structured })
    }
  })
}

function hydrateSerialization(serialized: SerializedSerialization): Serialization {
  return {
    style: serialized.style,
    explode: serialized.explode,
    allowReserved: serialized.allowReserved,
    ...(serialized.contentType !== undefined && { contentType: serialized.contentType }),
    ...(serialized.contentKind !== undefined && { contentKind: serialized.contentKind }),
    ...(serialized.contentEncodings && {
      contentEncodings: hydrateFormEncodings(serialized.contentEncodings)
    })
  }
}

function hydrateFormEncodings(
  encodings: Readonly<Record<string, SerializedFormEncoding>>
): Map<string, FormEncoding> {
  const map = new Map<string, FormEncoding>()
  for (const [name, entry] of Object.entries(encodings)) {
    map.set(
      name,
      'serialization' in entry
        ? { serialization: hydrateSerialization(entry.serialization) }
        : { contentType: entry.contentType }
    )
  }
  return map
}

function hydrateBodyPlan(body: SerializedBodyPlan): BodyPlan {
  const files = new Map<string, FileFieldPlan>()
  if (body.files) {
    for (const [name, plan] of Object.entries(body.files)) {
      files.set(name, plan)
    }
  }
  const partContentTypes = body.partContentTypes
    ? new Map<string, string>(Object.entries(body.partContentTypes))
    : undefined
  const encodings = body.encodings ? hydrateFormEncodings(body.encodings) : undefined
  return {
    mediaType: body.mediaType,
    kind: body.kind,
    files,
    ...(partContentTypes && { partContentTypes }),
    ...(encodings && { encodings })
  }
}

function attachDefs(
  schema: JsonObject,
  keys: ReadonlyArray<string> | undefined,
  pool: Readonly<Record<string, JsonValue>> | undefined
): JsonObject {
  if (!keys || keys.length === 0 || !pool) {
    return schema
  }
  const entries: Array<[string, JsonValue]> = []
  for (const key of keys) {
    if (Object.hasOwn(pool, key)) {
      const def = pool[key]
      if (def !== undefined) {
        entries.push([key, def])
      }
    }
  }
  if (entries.length === 0) {
    return schema
  }
  const defs: JsonObject = Object.fromEntries(entries)
  return { ...schema, $defs: defs }
}

/**
 * Hydrates a pre-compiled OpenAPI bundle into an {@link OpenApiSourceFactory}
 * without importing the OpenAPI parser or compiler at runtime.
 *
 * @internal
 */
export function createCompiledOpenApi(data: CompiledOpenApiData): OpenApiSourceFactory {
  // Hydrate shared schemas and plan maps once per module load so repeated factory calls stay cheap.
  const prepared = data.operations.map((op) => {
    const inputSchema = attachDefs(op.inputSchema, op.inputDefs, data.inputDefs)
    const outputSchema = op.outputSchema
      ? attachDefs(op.outputSchema, op.outputDefs, data.outputDefs)
      : undefined
    const serializations = op.plan.serializations
      ? new Map<string, Serialization>(
          Object.entries(op.plan.serializations).map(([key, value]) => [
            key,
            hydrateSerialization(value)
          ])
        )
      : undefined
    const body = op.plan.body ? hydrateBodyPlan(op.plan.body) : undefined
    return {
      tool: {
        name: op.name,
        description: op.description,
        inputSchema,
        ...(outputSchema && { outputSchema }),
        annotations: op.annotations
      },
      method: op.plan.method,
      endpoint: op.plan.endpoint,
      path: op.plan.path,
      serializations,
      body,
      accept: op.plan.accept
    }
  })

  return (options: OpenApiRuntimeOptions): OpenApiSource => {
    const baseUrl = normalizeBaseUrl(options.baseUrl)
    if (data.customSerialize && !options.serialization?.serialize) {
      throw new Error(
        'This OpenAPI source was compiled with serialization.customSerialize: true and requires a runtime serialization.serialize function'
      )
    }
    const send = options.fetch ?? ((request: Request) => globalThis.fetch(request))
    const mergedSerialization: SerializationOptions | undefined =
      data.serialization || options.serialization
        ? {
            ...data.serialization,
            ...options.serialization
          }
        : undefined
    const tools: Array<Tool> = prepared.map((entry) => {
      const plan: RequestPlan = {
        method: entry.method,
        endpoint: entry.endpoint,
        baseUrl,
        path: entry.path,
        ...(entry.serializations && { serializations: entry.serializations }),
        ...(entry.body && { body: entry.body }),
        ...(entry.accept !== undefined && { accept: entry.accept }),
        ...(mergedSerialization && { serializationOptions: mergedSerialization })
      }
      return openApiTool({ tool: entry.tool, plan }, send)
    })
    return { tools }
  }
}
