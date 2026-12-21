import type { ToolAnnotations } from '@modelcontextprotocol/server'
import type { HandleContext } from '../context.js'
import type { Tool } from '../tool.js'
import { compileOperation } from './compile.js'
import type { SelectedMediaType, SerializationOptions } from './compile.js'
import { References, loadDocument } from './document.js'
import type { Endpoint, OperationObject } from './document.js'
import { ToolNames } from './naming.js'
import { readOperations } from './operations.js'
import type { FilterEndpoint, MediaType } from './operations.js'
import { normalizeBaseUrl, openApiTool } from './runtime.js'
import type { OpenApiSource } from './runtime.js'
import { SchemaLibrary } from './schema.js'
import type { SchemaDirectionMode } from './schema.js'

export { byOperationId } from './naming.js'
export type { Endpoint, HttpMethod, JsonObject, JsonValue, OperationObject } from './document.js'
export type { FilterEndpoint, MediaType, ParameterLocation } from './operations.js'
export type {
  OpenApiRuntimeOptions,
  OpenApiRuntimeSerializationOptions,
  OpenApiSource,
  OpenApiSourceFactory
} from './runtime.js'
export type { SchemaDirectionMode } from './schema.js'
export type {
  ContentParamKind,
  FormEncoding,
  SelectedMediaType,
  Serialization,
  SerializationOptions,
  SerializeContext
} from './compile.js'

export interface OpenApiOptions {
  /**
   * Base URL for API requests (for example, `https://api.example.com/v1`).
   * Each operation's path is appended to this URL; the document's `servers`
   * field is ignored.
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
   * Selects which operations to include. Receives each raw operation object
   * and its HTTP method/path template (including OpenAPI 3.2 `query` or custom
   * `additionalOperations` methods). Return `true` to keep or `false` to
   * exclude. Excluded operations are skipped before validation; unsupported
   * OpenAPI 3.2 methods still throw unless `filter` returns `false` for them.
   * When omitted, all operations are included.
   */
  readonly filter?: (operation: OperationObject, endpoint: FilterEndpoint) => boolean
  /**
   * Generates the MCP tool name for each operation from its raw operation
   * object and HTTP method/path. Must return a unique string of 1 to 128
   * characters from `A-Z`, `a-z`, `0-9`, `_`, `-`, and `.`, or throw if the
   * operation cannot be named. Defaults to `byOperationId()`.
   */
  readonly toolName?: (operation: OperationObject, endpoint: Endpoint) => string
  /**
   * When `true`, attaches `outputSchema` to tools whose 2xx responses are JSON
   * objects and includes `structuredContent` in their results. Clients may
   * reject responses that do not match the schema, so only enable this when
   * the document's response schemas are accurate. Defaults to `false`.
   */
  readonly outputSchema?: boolean
  /**
   * Override request body media type selection when an operation declares
   * multiple or wildcard media types. Return a concrete media type entry
   * (optionally rewriting `mediaType`, `schema`, or `encoding`).
   */
  readonly selectRequestBody?: (
    content: ReadonlyArray<MediaType>,
    endpoint: Endpoint
  ) => MediaType | SelectedMediaType | undefined
  /**
   * Opt-in overrides for ambiguous OpenAPI serialization behaviors
   * (`deepObject` nesting, `application/x-www-form-urlencoded` object defaults,
   * delimiter percent-encoding, and a custom `serialize` hook).
   */
  readonly serialization?: SerializationOptions
  /**
   * Controls how `readOnly` (on inputs) and `writeOnly` (on outputs) properties
   * are handled. Defaults to `'strip'`; pass `'keep'` to leave them intact.
   */
  readonly schemaDirection?: SchemaDirectionMode
  /**
   * Override MCP `ToolAnnotations` derived from the operation's HTTP method
   * and summary.
   */
  readonly annotations?: (
    operation: OperationObject,
    endpoint: Endpoint,
    defaults: ToolAnnotations
  ) => ToolAnnotations
}

/**
 * Compiles an OpenAPI 3.x or Swagger 2.0 document into an MCP tool source.
 * Each operation becomes a tool with arguments grouped by request location
 * (`{ path, query, headers, cookies, body }`) and named by `options.toolName`
 * (defaulting to `byOperationId()`).
 *
 * The document is parsed and compiled eagerly, throwing on the first invalid
 * or unsupported construct, reference, style, or tool name. Swagger 2.0 and
 * OpenAPI 3.0 objects are upgraded in place; pass a clone if you need to keep
 * the original unchanged.
 *
 * @param document - An OpenAPI 3.x or Swagger 2.0 document as a JSON/YAML string or parsed object.
 * @throws If `baseUrl` is not an absolute `http(s)` URL without a query or
 *   fragment, the document is invalid or uses unsupported features, a `$ref`
 *   cannot be resolved, or an operation's tool name is missing, invalid, or
 *   duplicated.
 */
// oxlint-disable-next-line quality/no-object-parameters -- A parsed document of any static type, read as JSON.
export function fromOpenApi(document: string | object, options: OpenApiOptions): OpenApiSource {
  const normalizedBaseUrl = normalizeBaseUrl(options.baseUrl)
  const spec = loadDocument(document)
  const references = new References(spec)
  const library = new SchemaLibrary(references, options.schemaDirection ?? 'strip')
  const send = options.fetch ?? ((request: Request) => globalThis.fetch(request))
  const names = new ToolNames(options.toolName)
  const compileOptions = { ...options, baseUrl: normalizedBaseUrl }
  const tools: Array<Tool> = []
  for (const operation of readOperations(spec, references, options.filter)) {
    tools.push(
      openApiTool(compileOperation(operation, names.name(operation), library, compileOptions), send)
    )
  }
  return { tools }
}
