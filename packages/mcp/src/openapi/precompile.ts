import type { ToolAnnotations } from '@modelcontextprotocol/server'
import { compileOperation } from './compile.js'
import type { SelectedMediaType } from './compile.js'
import { References, isObject, isUpgradedDocument, loadDocument } from './document.js'
import type { Endpoint, JsonObject, JsonValue, OperationObject } from './document.js'
import type {
  BodyPlan,
  FormEncoding,
  RequestPlan,
  Serialization,
  SerializationOptions
} from './json.js'
import { ToolNames } from './naming.js'
import { readOperations } from './operations.js'
import type { FilterEndpoint, MediaType } from './operations.js'
import type {
  CompiledOpenApiData,
  SerializedBodyPlan,
  SerializedFormEncoding,
  SerializedOperation,
  SerializedRequestPlan,
  SerializedSerialization
} from './runtime.js'
import { SchemaLibrary } from './schema.js'
import type { SchemaDirectionMode } from './schema.js'

/**
 * Build-time serialization configuration for `@cloudflare/mcp/vite`.
 *
 * `deepObject`, `formObjects`, and `customSerialize` affect the compiled
 * `inputSchema` and therefore live in `vite.config.ts`. `encodeDelimiters` and
 * the runtime `serialize` callback can be passed when instantiating the
 * imported factory in Worker code.
 */
export interface OpenApiCompileSerializationOptions {
  /**
   * How `deepObject` query and form parameters handle nested objects and arrays.
   * - `'strict'` (default): follow OpenAPI's style table (flat objects of primitives only).
   * - `'brackets'`: recursively serialize nested objects (`a[b][c]=1`) and arrays (`a[0]=1`).
   */
  readonly deepObject?: 'strict' | 'brackets'
  /**
   * Default encoding for object properties in `application/x-www-form-urlencoded`
   * bodies that have no explicit `encoding` entry.
   * - `'json'` (default): serialize as JSON per OpenAPI's `contentType` defaults table.
   * - `'form'`: explode as `style: 'form', explode: true` key=value pairs.
   */
  readonly formObjects?: 'json' | 'form'
  /**
   * Default for whether to percent-encode delimiters (`[`/`]` in `deepObject`,
   * `|` in `pipeDelimited`, `,` in `cookie` `explode: false`). Can also be
   * overridden per factory call at runtime. Defaults to `true`.
   */
  readonly encodeDelimiters?: boolean
  /**
   * Set to `true` when passing a custom `serialization.serialize` function at
   * runtime so the build-time compiler relaxes strict OpenAPI style shape
   * constraints on `inputSchema` (matching `fromOpenApi` with `serialize`).
   */
  readonly customSerialize?: boolean
}

/** Build-time OpenAPI compilation options for `@cloudflare/mcp/vite`. */
export interface OpenApiPluginOptions {
  /**
   * Selects which operations to compile. Receives each raw operation object and
   * its HTTP method/path template (including OpenAPI 3.2 `query` or custom
   * `additionalOperations` methods). Return `true` to keep or `false` to
   * exclude. Excluded operations are skipped before validation; unsupported
   * OpenAPI 3.2 methods still throw unless `filter` returns `false` for them.
   * When omitted, all operations are compiled.
   */
  readonly filter?: (operation: OperationObject, endpoint: FilterEndpoint) => boolean
  /**
   * Generates the MCP tool name for each operation. Defaults to `byOperationId()`.
   */
  readonly toolName?: (operation: OperationObject, endpoint: Endpoint) => string
  /**
   * When `true`, compiles `outputSchema` for tools whose 2xx responses are JSON
   * objects and returns `structuredContent` at runtime. Defaults to `false`.
   */
  readonly outputSchema?: boolean
  /**
   * Override request body media type selection when an operation declares
   * multiple or wildcard media types.
   */
  readonly selectRequestBody?: (
    content: ReadonlyArray<MediaType>,
    endpoint: Endpoint
  ) => MediaType | SelectedMediaType | undefined
  /**
   * Controls how `readOnly` (on inputs) and `writeOnly` (on outputs) properties
   * are handled. Defaults to `'strip'`; pass `'keep'` to leave them intact.
   */
  readonly schemaDirection?: SchemaDirectionMode
  /**
   * Override MCP `ToolAnnotations` derived from each operation's HTTP method
   * and summary.
   */
  readonly annotations?: (
    operation: OperationObject,
    endpoint: Endpoint,
    defaults: ToolAnnotations
  ) => ToolAnnotations
  /**
   * Preserves `example` and `examples` annotations on compiled JSON Schemas.
   * Defaults to `false`, stripping them (and `$comment`) to reduce bundle size
   * and tool schema tokens.
   */
  readonly examples?: boolean
  /** Build-time serialization settings that affect `inputSchema` or runtime defaults. */
  readonly serialization?: OpenApiCompileSerializationOptions
}

const DUMMY_BASE_URL = 'https://placeholder.invalid'
const PLACEHOLDER_SERIALIZE: NonNullable<SerializationOptions['serialize']> = () => ''

interface ExtractedDefs {
  readonly schema: JsonObject
  readonly defs?: ReadonlyArray<string>
}

function serializeFormEncodings(
  encodings: ReadonlyMap<string, FormEncoding>
): Readonly<Record<string, SerializedFormEncoding>> {
  return Object.fromEntries(
    [...encodings].map(([name, entry]): [string, SerializedFormEncoding] => [
      name,
      'serialization' in entry
        ? { serialization: serializeSerialization(entry.serialization) }
        : { contentType: entry.contentType }
    ])
  )
}

function serializeSerialization(serialization: Serialization): SerializedSerialization {
  return {
    style: serialization.style,
    explode: serialization.explode,
    allowReserved: serialization.allowReserved,
    ...(serialization.contentType !== undefined && { contentType: serialization.contentType }),
    ...(serialization.contentKind !== undefined && { contentKind: serialization.contentKind }),
    ...(serialization.contentEncodings &&
      serialization.contentEncodings.size > 0 && {
        contentEncodings: serializeFormEncodings(serialization.contentEncodings)
      })
  }
}

function serializeBodyPlan(body: BodyPlan): SerializedBodyPlan {
  const files = body.files.size > 0 ? Object.fromEntries(body.files) : undefined
  const partContentTypes =
    body.partContentTypes && body.partContentTypes.size > 0
      ? Object.fromEntries(body.partContentTypes)
      : undefined
  const encodings =
    body.encodings && body.encodings.size > 0 ? serializeFormEncodings(body.encodings) : undefined
  return {
    mediaType: body.mediaType,
    kind: body.kind,
    ...(files && { files }),
    ...(partContentTypes && { partContentTypes }),
    ...(encodings && { encodings })
  }
}

function serializePlan(plan: RequestPlan): SerializedRequestPlan {
  const serializations =
    plan.serializations && plan.serializations.size > 0
      ? Object.fromEntries(
          [...plan.serializations].map(([key, value]): [string, SerializedSerialization] => [
            key,
            serializeSerialization(value)
          ])
        )
      : undefined
  return {
    method: plan.method,
    endpoint: plan.endpoint,
    path: plan.path,
    ...(serializations && { serializations }),
    ...(plan.body && { body: serializeBodyPlan(plan.body) }),
    ...(plan.accept !== undefined && { accept: plan.accept })
  }
}

function extractDefs(schema: JsonObject, pool: Map<string, JsonValue>): ExtractedDefs {
  if (!isObject(schema.$defs)) {
    return { schema }
  }
  const { $defs, ...rest } = schema
  const keys = Object.keys($defs)
  if (keys.length === 0) {
    return { schema: rest }
  }
  for (const key of keys) {
    const def = $defs[key]
    if (def !== undefined && !pool.has(key)) {
      pool.set(key, def)
    }
  }
  return { schema: rest, defs: keys }
}

/**
 * Compiles an OpenAPI 3.x or Swagger 2.0 document at build time into a
 * JSON-serializable {@link CompiledOpenApiData} bundle with deduplicated
 * `$defs` tables, ready for {@link createCompiledOpenApi} at runtime.
 */
export function precompileOpenApi(
  // oxlint-disable-next-line quality/no-object-parameters -- A parsed document of any static type, read as JSON.
  document: string | object,
  options: OpenApiPluginOptions = {}
): CompiledOpenApiData {
  const source =
    !isUpgradedDocument(document) && typeof document === 'object' && document !== null
      ? structuredClone(document)
      : document
  const spec = loadDocument(source)
  const references = new References(spec)
  const library = new SchemaLibrary(
    references,
    options.schemaDirection ?? 'strip',
    options.examples !== true
  )
  const names = new ToolNames(options.toolName)

  const compileSerialization: SerializationOptions | undefined = options.serialization
    ? {
        ...(options.serialization.deepObject !== undefined && {
          deepObject: options.serialization.deepObject
        }),
        ...(options.serialization.formObjects !== undefined && {
          formObjects: options.serialization.formObjects
        }),
        ...(options.serialization.encodeDelimiters !== undefined && {
          encodeDelimiters: options.serialization.encodeDelimiters
        }),
        ...(options.serialization.customSerialize === true && {
          serialize: PLACEHOLDER_SERIALIZE
        })
      }
    : undefined

  const compileOptions = {
    baseUrl: DUMMY_BASE_URL,
    ...(options.outputSchema !== undefined && { outputSchema: options.outputSchema }),
    ...(options.selectRequestBody && { selectRequestBody: options.selectRequestBody }),
    ...(options.annotations && { annotations: options.annotations }),
    ...(compileSerialization && { serialization: compileSerialization })
  }

  const inputDefs = new Map<string, JsonValue>()
  const outputDefs = new Map<string, JsonValue>()
  const operations: Array<SerializedOperation> = []

  for (const operation of readOperations(spec, references, options.filter)) {
    const compiled = compileOperation(operation, names.name(operation), library, compileOptions)
    const input = extractDefs(compiled.tool.inputSchema, inputDefs)
    const output = compiled.tool.outputSchema
      ? extractDefs(compiled.tool.outputSchema, outputDefs)
      : undefined
    operations.push({
      name: compiled.tool.name,
      description: compiled.tool.description,
      inputSchema: input.schema,
      ...(input.defs && { inputDefs: input.defs }),
      ...(output && { outputSchema: output.schema }),
      ...(output?.defs && { outputDefs: output.defs }),
      annotations: compiled.tool.annotations,
      plan: serializePlan(compiled.plan)
    })
  }

  const runtimeSerialization: CompiledOpenApiData['serialization'] =
    options.serialization &&
    (options.serialization.deepObject !== undefined ||
      options.serialization.formObjects !== undefined ||
      options.serialization.encodeDelimiters !== undefined)
      ? {
          ...(options.serialization.deepObject !== undefined && {
            deepObject: options.serialization.deepObject
          }),
          ...(options.serialization.formObjects !== undefined && {
            formObjects: options.serialization.formObjects
          }),
          ...(options.serialization.encodeDelimiters !== undefined && {
            encodeDelimiters: options.serialization.encodeDelimiters
          })
        }
      : undefined

  return {
    ...(inputDefs.size > 0 && { inputDefs: Object.fromEntries(inputDefs) }),
    ...(outputDefs.size > 0 && { outputDefs: Object.fromEntries(outputDefs) }),
    ...(runtimeSerialization && { serialization: runtimeSerialization }),
    ...(options.serialization?.customSerialize === true && { customSerialize: true }),
    operations
  }
}
