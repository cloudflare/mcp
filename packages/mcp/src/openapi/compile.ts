import type { ToolAnnotations } from '@modelcontextprotocol/server'
import { isArray, isObject } from './document.js'
import type { Endpoint, JsonObject, JsonValue, OperationObject } from './document.js'
import {
  essenceOf,
  isJson,
  isText,
  isWildcard,
  isXml,
  mediaTypeListPattern,
  mediaTypePattern,
  parseMediaTypeList
} from './media-type.js'
import { LOCATIONS } from './operations.js'
import type { MediaType, Operation, Parameter, ParameterLocation } from './operations.js'
import type { ConvertedSchema, SchemaConverter, SchemaLibrary } from './schema.js'
import {
  acceptsObjects,
  acceptsStrings,
  constrain,
  constrainForm,
  contentShape,
  isObjectOnlySchema,
  styleShape
} from './shape.js'
import type { Shape } from './shape.js'

/** Wire encoding used for an operation's request body. */
export type BodyKind =
  | 'json'
  | 'form'
  | 'multipart'
  | 'text'
  | 'binary'
  | 'wildcard-text'
  | 'wildcard-binary'
  | 'wildcard-any'

/** Serialization kind for a `content`-described parameter. */
export type ContentParamKind = 'json' | 'text' | 'form'

/** Maps each OpenAPI parameter location to its tool argument group name. */
const ARGUMENT_GROUPS: Readonly<Record<ParameterLocation, string>> = {
  path: 'path',
  query: 'query',
  header: 'headers',
  cookie: 'cookies'
}

/** Precomputed metadata for a single file field inside a `multipart/form-data` body. */
export interface FileFieldPlan {
  /** Declared media type or comma-separated range/list (for example, `image/png` or `image/*`). */
  readonly mediaType: string
  /** True when `mediaType` is a wildcard or list and callers must pass a concrete `contentType`. */
  readonly requiresContentType: boolean
  /** True when the field's schema also allows non-file values (such as a union of file and string). */
  readonly mixed?: boolean
}

export interface BodyPlan {
  readonly mediaType: string
  readonly kind: BodyKind
  /** Maps multipart file field names to their media type plan. */
  readonly files: ReadonlyMap<string, FileFieldPlan>
  /** Explicit `encoding.<field>.contentType` values for non-file multipart parts. */
  readonly partContentTypes?: ReadonlyMap<string, string>
  /** Per-field encodings for URL-encoded form bodies, keyed by property name. */
  readonly encodings?: ReadonlyMap<string, FormEncoding>
}

/** Serialization settings for a parameter or form field. */
export interface Serialization {
  readonly style: string
  readonly explode: boolean
  readonly allowReserved: boolean
  readonly contentType?: string
  readonly contentKind?: ContentParamKind
  readonly contentEncodings?: ReadonlyMap<string, FormEncoding>
}

/**
 * Encoding for a single URL-encoded form field: either query-style
 * serialization (`style`/`explode`/`allowReserved`) or a `contentType`.
 */
export type FormEncoding =
  | { readonly serialization: Serialization }
  | { readonly contentType: string }

/** Context passed to a custom `serialization.serialize` override. */
export type SerializeContext =
  | {
      readonly location: ParameterLocation
      readonly name: string
      readonly value: JsonValue
      readonly serialization: Serialization
      readonly endpoint: Endpoint
    }
  | {
      readonly location: 'form'
      readonly name: string
      readonly value: JsonValue
      readonly encoding: FormEncoding | undefined
      readonly endpoint: Endpoint
    }

/**
 * Opt-in overrides for ambiguous OpenAPI serialization behaviors.
 * Defaults strictly follow the OpenAPI specification.
 */
export interface SerializationOptions {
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
   * Whether to percent-encode delimiters (`[`/`]` in `deepObject`, `|` in
   * `pipeDelimited`, `,` in `cookie` `explode: false`) per RFC 3986 / RFC 6265.
   * Defaults to `true`. Set to `false` for servers expecting literal delimiters.
   */
  readonly encodeDelimiters?: boolean
  /**
   * Custom parameter or form-field serializer. Call `standard()` to invoke the
   * built-in OpenAPI serializer. Return a string for `path`, `header`, or
   * `cookie` (already encoded for `path`/`cookie`, raw header value for
   * `header`), or an array of encoded `key=value` pairs for `query` and `form`.
   */
  readonly serialize?: (
    context: SerializeContext,
    standard: () => string | Array<string>
  ) => string | Array<string>
}

/** Media type returned by `selectRequestBody` (allows overriding `mediaType`, `schema`, or `encoding`). */
export interface SelectedMediaType {
  readonly mediaType: string
  readonly schema?: JsonValue
  readonly encoding?: JsonObject
}

/** Default OpenAPI parameter serialization for each location. */
export const DEFAULT_SERIALIZATIONS: Readonly<Record<ParameterLocation, Serialization>> = {
  path: { style: 'simple', explode: false, allowReserved: false },
  query: { style: 'form', explode: true, allowReserved: false },
  header: { style: 'simple', explode: false, allowReserved: false },
  cookie: { style: 'form', explode: true, allowReserved: false }
}

/** Valid OpenAPI serialization styles for each parameter location. */
const STYLES: Readonly<Record<ParameterLocation, ReadonlySet<string>>> = {
  path: new Set(['matrix', 'label', 'simple']),
  query: new Set(['form', 'spaceDelimited', 'pipeDelimited', 'deepObject']),
  header: new Set(['simple']),
  cookie: new Set(['form'])
}

/**
 * Validates that `style` and `explode` are allowed by OpenAPI for `location`
 * (`deepObject` requires `explode: true`; `spaceDelimited` and `pipeDelimited`
 * require `explode: false`).
 *
 * @throws If the style or `explode` combination is invalid, referencing `subject` and `where`.
 */
function checkStyle(
  endpoint: string,
  subject: string,
  location: ParameterLocation,
  where: string,
  style: unknown,
  explode: boolean
): asserts style is string {
  if (typeof style !== 'string' || !STYLES[location].has(style)) {
    throw new Error(
      `${endpoint}: ${subject} has style ${String(style)}, which OpenAPI doesn't define for ${where}`
    )
  }
  if (
    (style === 'deepObject' && !explode) ||
    ((style === 'spaceDelimited' || style === 'pipeDelimited') && explode)
  ) {
    throw new Error(
      `${endpoint}: ${subject} has style ${style} with explode ${explode}, which OpenAPI doesn't define`
    )
  }
}

/** Precomputed HTTP request metadata shared across all calls to a tool. */
export interface RequestPlan {
  /** Uppercase HTTP method. */
  readonly method: string
  /** Original OpenAPI endpoint identifier. */
  readonly endpoint: Endpoint
  /** API base URL with trailing slashes removed. */
  readonly baseUrl: string
  /** Path template (for example, `/pets/{petId}`). */
  readonly path: string
  /**
   * Non-default parameter serializations keyed by `location:name` (for example,
   * `query:ids`). Omitted when all parameters use location defaults.
   */
  readonly serializations?: ReadonlyMap<string, Serialization>
  readonly body?: BodyPlan
  /** `Accept` header value built from the operation's `2xx` (or `default`) response media types. */
  readonly accept?: string
  /** Opt-in serialization overrides for request building. */
  readonly serializationOptions?: SerializationOptions
}

/** Compiled MCP tool metadata exposed in `tools/list`. */
export interface CompiledTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonObject
  readonly outputSchema?: JsonObject
  readonly annotations: ToolAnnotations
}

/** Pair of compiled MCP tool metadata and its precomputed HTTP request plan. */
export interface CompiledOperation {
  readonly tool: CompiledTool
  readonly plan: RequestPlan
}

function contentParamKind(
  endpoint: string,
  location: ParameterLocation,
  name: string,
  mediaType: string
): ContentParamKind {
  const essence = essenceOf(mediaType)
  if (isWildcard(essence)) {
    throw new Error(
      `${endpoint}: ${location} parameter '${name}' uses wildcard content media type '${mediaType}', which is not supported`
    )
  }
  if (isJson(essence)) {
    return 'json'
  }
  if (essence === 'application/x-www-form-urlencoded') {
    return 'form'
  }
  if (isText(essence)) {
    return 'text'
  }
  throw new Error(
    `${endpoint}: ${location} parameter '${name}' uses unsupported content media type '${mediaType}'`
  )
}

/**
 * Collects non-default parameter serializations and validates every parameter's
 * `style`, `explode`, and `content` media type.
 *
 * @throws If any parameter uses an unsupported style, `explode` value, or `content` media type.
 */
function serializations(
  endpoint: string,
  parameters: ReadonlyArray<Parameter>
): Map<string, Serialization> | undefined {
  let found: Map<string, Serialization> | undefined
  for (const {
    name,
    in: location,
    style,
    explode,
    allowReserved,
    contentType,
    contentEncoding
  } of parameters) {
    if (contentType !== undefined) {
      const contentKind = contentParamKind(endpoint, location, name, contentType)
      const contentEncodings =
        contentKind === 'form' ? formEncodings(endpoint, contentEncoding) : undefined
      found ??= new Map()
      found.set(`${location}:${name}`, {
        style,
        explode,
        allowReserved: false,
        contentType,
        contentKind,
        ...(contentEncodings && { contentEncodings })
      })
      continue
    }
    checkStyle(
      endpoint,
      `the ${location} parameter ${name}`,
      location,
      `${location} parameters`,
      style,
      explode
    )
    const defaults = DEFAULT_SERIALIZATIONS[location]
    if (style === defaults.style && explode === defaults.explode && !allowReserved) {
      continue
    }
    found ??= new Map()
    found.set(`${location}:${name}`, { style, explode, allowReserved })
  }
  return found
}

/**
 * Parses a URL-encoded form body's `encoding` map.
 *
 * @throws If an entry is malformed, sets `headers`, combines `contentType` with
 *   style options, or uses a style or `explode` value not valid for forms.
 */
function formEncodings(endpoint: string, encoding: unknown): Map<string, FormEncoding> | undefined {
  if (encoding === undefined) {
    return undefined
  }
  if (!isObject(encoding)) {
    throw new Error(`${endpoint}: form 'encoding' must be an object`)
  }
  let found: Map<string, FormEncoding> | undefined
  for (const [name, entry] of Object.entries(encoding)) {
    if (!isObject(entry)) {
      throw new Error(`${endpoint}: form encoding '${name}' must be an object`)
    }
    if (entry.headers !== undefined) {
      throw new Error(
        `${endpoint}: form encoding '${name}' declares 'headers', which OpenAPI only defines for multipart bodies`
      )
    }
    const hasStyle =
      entry.style !== undefined || entry.explode !== undefined || entry.allowReserved !== undefined
    const hasContentType = entry.contentType !== undefined
    if (hasStyle && hasContentType) {
      throw new Error(
        `${endpoint}: form encoding '${name}' cannot set both 'contentType' and style/explode/allowReserved`
      )
    }
    if (hasStyle) {
      const style = entry.style ?? 'form'
      const explode = typeof entry.explode === 'boolean' ? entry.explode : style === 'form'
      // Form properties take the styles of query parameters.
      checkStyle(endpoint, `the form property ${name}`, 'query', 'forms', style, explode)
      found ??= new Map()
      found.set(name, {
        serialization: { style, explode, allowReserved: entry.allowReserved === true }
      })
    } else if (hasContentType) {
      if (typeof entry.contentType !== 'string' || entry.contentType.trim() === '') {
        throw new Error(`${endpoint}: form encoding '${name}' contentType must be a string`)
      }
      found ??= new Map()
      found.set(name, { contentType: entry.contentType })
    }
  }
  return found
}

/**
 * Parses a `multipart/form-data` body's `encoding` map, validating that no
 * unsupported per-part `headers` or form-only style fields are set.
 */
function multipartEncodings(endpoint: string, encoding: unknown): Map<string, string> | undefined {
  if (encoding === undefined) {
    return undefined
  }
  if (!isObject(encoding)) {
    throw new Error(`${endpoint}: multipart 'encoding' must be an object`)
  }
  let found: Map<string, string> | undefined
  for (const [name, entry] of Object.entries(encoding)) {
    if (!isObject(entry)) {
      throw new Error(`${endpoint}: multipart encoding '${name}' must be an object`)
    }
    if (entry.headers !== undefined) {
      throw new Error(
        `${endpoint}: multipart encoding '${name}' declares 'headers', which Fetch FormData cannot send`
      )
    }
    if (
      entry.style !== undefined ||
      entry.explode !== undefined ||
      entry.allowReserved !== undefined
    ) {
      throw new Error(
        `${endpoint}: multipart encoding '${name}' sets style/explode/allowReserved, which OpenAPI only defines for application/x-www-form-urlencoded`
      )
    }
    if (entry.contentType !== undefined) {
      if (typeof entry.contentType !== 'string' || entry.contentType.trim() === '') {
        throw new Error(`${endpoint}: multipart encoding '${name}' contentType must be a string`)
      }
      found ??= new Map()
      found.set(name, entry.contentType)
    }
  }
  return found
}

export interface CompileOptions {
  /** Base URL appended with each operation's path. */
  readonly baseUrl: string
  /** Attach `outputSchema` to tools whose 2xx responses are JSON objects. */
  readonly outputSchema?: boolean
  /** Override request body media type selection when multiple or wildcard entries exist. */
  readonly selectRequestBody?: (
    content: ReadonlyArray<MediaType>,
    endpoint: Endpoint
  ) => MediaType | SelectedMediaType | undefined
  /** Opt-in serialization overrides for ambiguous OpenAPI behaviors. */
  readonly serialization?: SerializationOptions
  /** Override MCP tool annotations derived from the HTTP method and summary. */
  readonly annotations?: (
    operation: OperationObject,
    endpoint: Endpoint,
    defaults: ToolAnnotations
  ) => ToolAnnotations
}

const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['get', 'head', 'options', 'trace'])

/** Classifies a request body media type into its concrete wire encoding kind. */
function classifyBodyKind(endpoint: string, mediaType: string): BodyKind {
  const essence = essenceOf(mediaType)
  if (essence === '' || !essence.includes('/')) {
    throw new Error(`${endpoint}: invalid request body media type ${JSON.stringify(mediaType)}`)
  }
  if (essence === '*/*') {
    return 'wildcard-any'
  }
  if (isWildcard(essence)) {
    if (essence.startsWith('text/')) {
      return 'wildcard-text'
    }
    if (essence.startsWith('multipart/')) {
      throw new Error(`${endpoint}: wildcard multipart media type '${mediaType}' is not supported`)
    }
    return 'wildcard-binary'
  }
  if (isJson(essence)) {
    return 'json'
  }
  if (essence === 'application/x-www-form-urlencoded') {
    return 'form'
  }
  if (essence === 'multipart/form-data') {
    return 'multipart'
  }
  if (essence.startsWith('multipart/')) {
    throw new Error(
      `${endpoint}: media type '${mediaType}' is not supported; only 'multipart/form-data' is supported`
    )
  }
  if (isText(essence)) {
    return 'text'
  }
  return 'binary'
}

/** Preference tier for default request body selection (lower is preferred). */
function mediaTypePriority(mediaType: string): number {
  const essence = essenceOf(mediaType)
  if (essence === 'application/json') {
    return 0
  }
  if (isJson(essence) && !isWildcard(essence)) {
    return 1
  }
  if (essence === 'application/x-www-form-urlencoded') {
    return 2
  }
  if (essence === 'multipart/form-data') {
    return 3
  }
  if (essence === 'text/plain') {
    return 4
  }
  if (isText(essence) && !isWildcard(essence)) {
    return 5
  }
  if (!isWildcard(essence) && !essence.startsWith('multipart/')) {
    return 6
  }
  if (essence.startsWith('text/')) {
    return 7
  }
  if (essence !== '*/*' && !essence.startsWith('multipart/')) {
    return 8
  }
  if (essence === '*/*') {
    return 9
  }
  return 10
}

/** Selects the preferred request body media type (exact JSON > +json > form > multipart > text > binary > wildcards). */
function pickMediaType(content: ReadonlyArray<MediaType>): MediaType | undefined {
  let best: MediaType | undefined
  let bestPriority = Infinity
  for (const media of content) {
    const priority = mediaTypePriority(media.mediaType)
    if (priority < bestPriority) {
      best = media
      bestPriority = priority
    }
  }
  return best
}

function withAnnotations(
  schema: ConvertedSchema,
  { description, deprecated }: { description?: string | undefined; deprecated?: boolean }
): ConvertedSchema {
  if (!isObject(schema)) {
    return schema
  }
  return {
    ...schema,
    ...(description && schema.description === undefined && { description }),
    ...(deprecated && { deprecated: true })
  }
}

function objectSchema(properties: JsonObject, required: ReadonlyArray<string>): JsonObject {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 && { required: [...required] }),
    additionalProperties: false
  }
}

/** Returns the declared binary media type (and nullability) if `schema` represents a raw/base64 file upload. */
function binaryInfoOf(
  converter: SchemaConverter,
  schema: JsonValue,
  seen = new Set<JsonValue>()
): { readonly mediaType: string; readonly nullable: boolean } | undefined {
  const resolved = converter.resolved(schema)
  if (!isObject(resolved) || seen.has(resolved)) {
    return undefined
  }
  seen.add(resolved)
  const types = isArray(resolved.type)
    ? resolved.type
    : resolved.type !== undefined
      ? [resolved.type]
      : undefined
  const nullable = types !== undefined && types.includes('null')
  const stringOnly =
    types !== undefined &&
    types.includes('string') &&
    types.every((type) => type === 'string' || type === 'null')
  if (typeof resolved.contentMediaType === 'string') {
    if (resolved.type === undefined && resolved.contentEncoding === undefined) {
      return { mediaType: resolved.contentMediaType, nullable: false }
    }
    if (resolved.contentEncoding === 'base64') {
      return { mediaType: resolved.contentMediaType, nullable }
    }
    if (stringOnly && !isJson(resolved.contentMediaType) && !isText(resolved.contentMediaType)) {
      return { mediaType: resolved.contentMediaType, nullable }
    }
  }
  if (stringOnly && resolved.format === 'binary') {
    return { mediaType: 'application/octet-stream', nullable }
  }
  if (isArray(resolved.allOf)) {
    for (const branch of resolved.allOf) {
      const found = binaryInfoOf(converter, branch, seen)
      if (found) {
        return found
      }
    }
  }
  return undefined
}

function isNullOnlySchema(converter: SchemaConverter, schema: JsonValue): boolean {
  const resolved = converter.resolved(schema)
  if (!isObject(resolved)) {
    return false
  }
  if (resolved.type === 'null') {
    return true
  }
  if (isArray(resolved.type) && resolved.type.length === 1 && resolved.type[0] === 'null') {
    return true
  }
  return 'const' in resolved && resolved.const === null
}

/** Builds the uniform `{ data, filename?, contentType? }` JSON Schema for a multipart file field. */
function fileObjectSchema(
  name: string,
  mediaType: string,
  requiresContentType: boolean,
  description: string | undefined
): JsonObject {
  return {
    type: 'object',
    required: requiresContentType ? ['data', 'contentType'] : ['data'],
    additionalProperties: false,
    properties: {
      data: {
        type: 'string',
        contentEncoding: 'base64',
        ...(!requiresContentType && { contentMediaType: mediaType }),
        description: 'File bytes, base64-encoded.'
      },
      filename: {
        type: 'string',
        minLength: 1,
        description: `Filename sent in Content-Disposition. Defaults to ${JSON.stringify(name)}.`
      },
      contentType: {
        type: 'string',
        ...(requiresContentType
          ? {
              pattern: mediaTypeListPattern(mediaType),
              description: `Concrete MIME type matching ${mediaType}.`
            }
          : {
              default: mediaType,
              pattern: mediaTypePattern('*/*'),
              description: `MIME type of the file. Defaults to ${JSON.stringify(mediaType)}.`
            })
      }
    },
    ...(description !== undefined && { description })
  }
}

interface RewrittenMultipart {
  readonly schema: ConvertedSchema
  readonly files: Map<string, FileFieldPlan>
  readonly nonFilePartTypes: Map<string, string> | undefined
}

/**
 * Rewrites file properties in a `multipart/form-data` schema to the uniform
 * `{ data, filename?, contentType? }` shape and records their metadata in `files`.
 * Walks through `$ref`, `allOf`, `oneOf`, and `anyOf` without mutating shared `$defs`.
 */
function rewriteMultipartSchema(
  endpoint: string,
  converter: SchemaConverter,
  schema: ConvertedSchema,
  partContentTypes: ReadonlyMap<string, string> | undefined
): RewrittenMultipart {
  const files = new Map<string, FileFieldPlan>()
  const nonFileProps = new Set<string>()

  const registerFile = (name: string, schemaMediaType: string): FileFieldPlan => {
    const mediaType = partContentTypes?.get(name) ?? schemaMediaType
    const entries = parseMediaTypeList(mediaType)
    const requiresContentType = entries.length > 1 || entries.some(isWildcard)
    const plan: FileFieldPlan = { mediaType, requiresContentType }
    const existing = files.get(name)
    if (existing && existing.mediaType !== plan.mediaType) {
      throw new Error(
        `${endpoint}: multipart file field '${name}' has conflicting media types '${existing.mediaType}' and '${plan.mediaType}'`
      )
    }
    files.set(name, plan)
    return plan
  }

  interface RewritePropertyResult {
    readonly schema: JsonValue
    readonly hasFile: boolean
    readonly hasNonFile: boolean
  }

  const rewritePropertyValue = (name: string, prop: JsonValue): RewritePropertyResult => {
    const direct = binaryInfoOf(converter, prop)
    if (direct !== undefined) {
      const resolved = converter.resolved(prop)
      const desc =
        isObject(resolved) && typeof resolved.description === 'string'
          ? resolved.description
          : undefined
      const plan = registerFile(name, direct.mediaType)
      const fileSchema = fileObjectSchema(
        name,
        plan.mediaType,
        plan.requiresContentType,
        direct.nullable ? undefined : desc
      )
      if (direct.nullable) {
        return {
          schema: {
            anyOf: [fileSchema, { type: 'null' }],
            ...(desc !== undefined && { description: desc })
          },
          hasFile: true,
          hasNonFile: false
        }
      }
      return { schema: fileSchema, hasFile: true, hasNonFile: false }
    }
    const resolved = converter.resolved(prop)
    if (!isObject(resolved)) {
      return { schema: prop, hasFile: false, hasNonFile: prop !== false }
    }
    const types = isArray(resolved.type)
      ? resolved.type
      : resolved.type !== undefined
        ? [resolved.type]
        : undefined
    const acceptsArray = types === undefined || types.includes('array')
    if (acceptsArray && resolved.items !== undefined) {
      const itemResult = rewritePropertyValue(name, resolved.items)
      if (itemResult.hasFile) {
        const otherTypes =
          types === undefined || types.some((type) => type !== 'array' && type !== 'null')
        return {
          schema: { ...resolved, items: itemResult.schema },
          hasFile: true,
          hasNonFile: itemResult.hasNonFile || otherTypes
        }
      }
    }
    for (const key of ['anyOf', 'oneOf'] as const) {
      const branches = resolved[key]
      if (isArray(branches)) {
        let hasFile = false
        let hasNonFile = false
        const nextBranches = branches.map((branch) => {
          const result = rewritePropertyValue(name, branch)
          if (result.hasFile) {
            hasFile = true
            if (result.hasNonFile) {
              hasNonFile = true
            }
          } else if (!isNullOnlySchema(converter, branch)) {
            hasNonFile = true
          }
          return result.schema
        })
        if (hasFile) {
          return { schema: { ...resolved, [key]: nextBranches }, hasFile: true, hasNonFile }
        }
      }
    }
    if (isArray(resolved.allOf)) {
      let hasFile = false
      let hasNonFile = false
      const nextBranches = resolved.allOf.map((branch) => {
        const result = rewritePropertyValue(name, branch)
        if (result.hasFile) {
          hasFile = true
          if (result.hasNonFile) {
            hasNonFile = true
          }
        }
        return result.schema
      })
      if (hasFile) {
        return { schema: { ...resolved, allOf: nextBranches }, hasFile: true, hasNonFile }
      }
    }
    return { schema: prop, hasFile: false, hasNonFile: !isNullOnlySchema(converter, prop) }
  }

  const rewriteContainer = (node: ConvertedSchema, depth = 0): ConvertedSchema => {
    if (depth > 8) {
      return node
    }
    const resolved = converter.resolved(node)
    if (!isObject(resolved)) {
      return node
    }
    let changed = false
    const copy: JsonObject = { ...resolved }
    if (isObject(resolved.properties)) {
      const nextProps: JsonObject = {}
      let propsChanged = false
      for (const [name, prop] of Object.entries(resolved.properties)) {
        const result = rewritePropertyValue(name, prop)
        if (result.hasNonFile) {
          nonFileProps.add(name)
        }
        if (result.schema !== prop) {
          propsChanged = true
        }
        nextProps[name] = result.schema
      }
      if (propsChanged) {
        copy.properties = nextProps
        changed = true
      }
    }
    for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
      const branches = resolved[key]
      if (isArray(branches)) {
        let branchesChanged = false
        const nextBranches = branches.map((branch) => {
          if (typeof branch !== 'boolean' && !isObject(branch)) {
            return branch
          }
          const rewritten = rewriteContainer(branch, depth + 1)
          if (rewritten !== branch) {
            branchesChanged = true
          }
          return rewritten
        })
        if (branchesChanged) {
          copy[key] = nextBranches
          changed = true
        }
      }
    }
    return changed ? copy : node
  }

  const rewrittenSchema = rewriteContainer(schema)
  for (const [name, plan] of files) {
    if (nonFileProps.has(name)) {
      files.set(name, { ...plan, mixed: true })
    }
  }

  let nonFilePartTypes: Map<string, string> | undefined
  for (const [name, contentType] of partContentTypes ?? []) {
    if (files.has(name)) {
      continue
    }
    const entries = parseMediaTypeList(contentType)
    if (entries.length !== 1 || isWildcard(entries[0] ?? '')) {
      throw new Error(
        `${endpoint}: multipart non-file field '${name}' has encoding contentType '${contentType}', which must be a single concrete media type`
      )
    }
    nonFilePartTypes ??= new Map()
    nonFilePartTypes.set(name, entries[0] ?? contentType)
  }

  return { schema: rewrittenSchema, files, nonFilePartTypes }
}

/** Maps each encoded form property name to its allowed value shape (`undefined` means unrestricted). */
function formShapes(
  encodings: ReadonlyMap<string, FormEncoding> | undefined,
  deepObject: 'strict' | 'brackets',
  formObjects: 'json' | 'form'
): Map<string, Shape | undefined> {
  const shapes = new Map<string, Shape | undefined>()
  for (const [name, encoding] of encodings ?? []) {
    shapes.set(
      name,
      'serialization' in encoding
        ? styleShape(
            'query',
            encoding.serialization.style,
            encoding.serialization.explode,
            deepObject
          )
        : contentShape(encoding.contentType, formObjects)
    )
  }
  return shapes
}

function textBodySchema(
  endpoint: string,
  converter: SchemaConverter,
  media: MediaType,
  description: string | undefined
): ConvertedSchema {
  if (isXml(media.mediaType)) {
    // XML schemas in OpenAPI describe element trees as object schemas; send raw XML text.
    const own =
      isObject(media.schema) && typeof media.schema.description === 'string'
        ? media.schema.description
        : undefined
    const textDesc = description ?? own
    return { type: 'string', ...(textDesc !== undefined && { description: textDesc }) }
  }
  if (media.schema === undefined) {
    return { type: 'string', ...(description !== undefined && { description }) }
  }
  const converted = converter.convert(media.schema)
  if (!acceptsStrings(converter, converted)) {
    throw new Error(`${endpoint}: ${media.mediaType} request body schema does not accept a string`)
  }
  const resolved = converter.resolved(converted)
  const stringOnly = isObject(resolved) && resolved.type === 'string'
  const constrained: ConvertedSchema = stringOnly
    ? converted
    : { allOf: [converted, { type: 'string' }] }
  return withAnnotations(constrained, { description })
}

function wildcardBodySchema(
  media: MediaType,
  kind: 'wildcard-text' | 'wildcard-binary' | 'wildcard-any',
  description: string | undefined
): JsonObject {
  const pattern = mediaTypePattern(media.mediaType)
  if (kind === 'wildcard-text') {
    return {
      type: 'object',
      required: ['contentType', 'data'],
      additionalProperties: false,
      properties: {
        contentType: {
          type: 'string',
          pattern,
          description: `Concrete HTTP Content-Type matching ${media.mediaType}.`
        },
        data: {
          type: 'string',
          description: 'The UTF-8 text payload.'
        }
      },
      ...(description !== undefined && { description })
    }
  }
  if (kind === 'wildcard-binary') {
    return {
      type: 'object',
      required: ['contentType', 'data'],
      additionalProperties: false,
      properties: {
        contentType: {
          type: 'string',
          pattern,
          description: `Concrete HTTP Content-Type matching ${media.mediaType}.`
        },
        data: {
          type: 'string',
          contentEncoding: 'base64',
          description: 'The payload bytes, base64-encoded.'
        }
      },
      ...(description !== undefined && { description })
    }
  }
  return {
    type: 'object',
    required: ['contentType', 'data'],
    additionalProperties: false,
    properties: {
      contentType: {
        type: 'string',
        pattern,
        description: 'Concrete HTTP Content-Type (for example, application/json or image/png).'
      },
      data: {
        type: 'string',
        description:
          'The payload, base64-encoded by default or UTF-8 text when encoding is "utf-8".'
      },
      encoding: {
        type: 'string',
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- IANA encoding name exposed in JSON Schema.
        enum: ['base64', 'utf-8'],
        default: 'base64',
        description: 'How `data` is encoded. Defaults to "base64".'
      }
    },
    ...(description !== undefined && { description })
  }
}

interface CompiledBody {
  readonly schema: ConvertedSchema
  readonly files: Map<string, FileFieldPlan>
  readonly nonFilePartTypes?: Map<string, string>
}

function bodySchema(
  endpoint: string,
  converter: SchemaConverter,
  media: MediaType,
  kind: BodyKind,
  description: string | undefined,
  encodings: ReadonlyMap<string, FormEncoding> | undefined,
  partContentTypes: ReadonlyMap<string, string> | undefined,
  serializationOptions: SerializationOptions | undefined
): CompiledBody {
  const emptyFiles = new Map<string, FileFieldPlan>()
  if (kind === 'wildcard-text' || kind === 'wildcard-binary' || kind === 'wildcard-any') {
    return { schema: wildcardBodySchema(media, kind, description), files: emptyFiles }
  }
  if (kind === 'binary') {
    return {
      schema: {
        type: 'string',
        contentEncoding: 'base64',
        contentMediaType: media.mediaType,
        description: description ?? `The ${media.mediaType} content, base64-encoded.`
      },
      files: emptyFiles
    }
  }
  if (kind === 'text') {
    return { schema: textBodySchema(endpoint, converter, media, description), files: emptyFiles }
  }
  const converted = converter.convert(media.schema)
  if (kind === 'form') {
    if (!acceptsObjects(converter, converted)) {
      throw new Error(
        `${endpoint}: application/x-www-form-urlencoded request body schema must accept an object`
      )
    }
    const deepObject = serializationOptions?.deepObject ?? 'strict'
    const formObjects = serializationOptions?.formObjects ?? 'json'
    const constrained = serializationOptions?.serialize
      ? isObjectOnlySchema(converter, converted)
        ? converted
        : { allOf: [converted, { type: 'object' }] }
      : constrainForm(
          converter,
          converted,
          formShapes(encodings, deepObject, formObjects),
          formObjects
        )
    return { schema: withAnnotations(constrained, { description }), files: emptyFiles }
  }
  if (kind === 'multipart') {
    if (!acceptsObjects(converter, converted)) {
      throw new Error(`${endpoint}: multipart/form-data request body schema must accept an object`)
    }
    const rewritten = rewriteMultipartSchema(endpoint, converter, converted, partContentTypes)
    const constrained = isObjectOnlySchema(converter, rewritten.schema)
      ? rewritten.schema
      : { allOf: [rewritten.schema, { type: 'object' }] }
    return {
      schema: withAnnotations(constrained, { description }),
      files: rewritten.files,
      ...(rewritten.nonFilePartTypes && { nonFilePartTypes: rewritten.nonFilePartTypes })
    }
  }
  return { schema: withAnnotations(converted, { description }), files: emptyFiles }
}

/** Builds a tool's input JSON Schema with parameters grouped by location plus an optional `body`. */
function inputSchema(
  endpoint: string,
  operation: Operation,
  converter: SchemaConverter,
  paramSerializations: ReadonlyMap<string, Serialization> | undefined,
  body: ConvertedSchema | undefined,
  serializationOptions: SerializationOptions | undefined
): JsonObject {
  const deepObject = serializationOptions?.deepObject ?? 'strict'
  const formObjects = serializationOptions?.formObjects ?? 'json'
  const hasCustomSerialize = serializationOptions?.serialize !== undefined
  const properties: JsonObject = {}
  const required: Array<string> = []
  for (const location of LOCATIONS) {
    const group = ARGUMENT_GROUPS[location]
    const parameters = operation.parameters.filter((parameter) => parameter.in === location)
    if (parameters.length === 0) {
      continue
    }
    const groupProperties: JsonObject = {}
    const groupRequired: Array<string> = []
    for (const parameter of parameters) {
      const serialization = paramSerializations?.get(`${location}:${parameter.name}`)
      let paramSchema: ConvertedSchema
      if (parameter.contentType !== undefined) {
        const contentKind = serialization?.contentKind ?? 'json'
        if (contentKind === 'text') {
          paramSchema = textBodySchema(
            endpoint,
            converter,
            { mediaType: parameter.contentType, schema: parameter.schema },
            undefined
          )
        } else if (contentKind === 'form') {
          const converted = converter.convert(parameter.schema)
          if (!acceptsObjects(converter, converted)) {
            throw new Error(
              `${endpoint}: ${location} parameter '${parameter.name}' with content '${parameter.contentType}' must accept an object`
            )
          }
          paramSchema = hasCustomSerialize
            ? converted
            : constrainForm(
                converter,
                converted,
                formShapes(serialization?.contentEncodings, deepObject, formObjects),
                formObjects
              )
        } else {
          paramSchema = converter.convert(parameter.schema)
        }
      } else {
        const shape = hasCustomSerialize
          ? undefined
          : styleShape(location, parameter.style, parameter.explode, deepObject)
        paramSchema = constrain(converter, converter.convert(parameter.schema), shape)
      }
      groupProperties[parameter.name] = withAnnotations(paramSchema, parameter)
      if (parameter.required) {
        groupRequired.push(parameter.name)
      }
    }
    properties[group] = objectSchema(groupProperties, groupRequired)
    if (groupRequired.length > 0) {
      required.push(group)
    }
  }
  if (body !== undefined) {
    properties.body = body
    if (operation.requestBody?.required) {
      required.push('body')
    }
  }
  const defs = converter.defs()
  return { ...objectSchema(properties, required), ...(defs && { $defs: defs }) }
}

function isSuccess(status: string): boolean {
  return status.startsWith('2')
}

/** Builds an MCP `outputSchema` when every 2xx response has a JSON object schema; returns `undefined` otherwise. */
function outputSchema(operation: Operation, converter: SchemaConverter): JsonObject | undefined {
  const successes = operation.responses.filter((response) => isSuccess(response.status))
  if (successes.length === 0) {
    return undefined
  }
  const schemas: Array<JsonObject> = []
  const seen = new Set<string>()
  for (const response of successes) {
    if (response.content.length === 0) {
      return undefined
    }
    for (const media of response.content) {
      if (!isJson(media.mediaType) || isWildcard(media.mediaType)) {
        return undefined
      }
      // MCP requires `outputSchema` to be a top-level object schema, so inline a root `$ref`.
      const schema = converter.resolved(converter.convert(media.schema))
      if (!isObject(schema) || !isObjectOnlySchema(converter, schema)) {
        return undefined
      }
      const normalized: JsonObject =
        schema.type === 'object' ? schema : { ...schema, type: 'object' }
      const key = JSON.stringify(normalized)
      if (!seen.has(key)) {
        seen.add(key)
        schemas.push(normalized)
      }
    }
  }
  const [first] = schemas
  const root: JsonObject =
    schemas.length === 1 && first ? first : { type: 'object', anyOf: schemas }
  const defs = converter.defsFor(root)
  return { ...root, ...(defs && { $defs: defs }) }
}

/** Reads a non-empty string field (`summary` or `description`) from an unvalidated operation object. */
function textOf(operation: Operation, key: 'summary' | 'description'): string | undefined {
  const value = operation.object[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function defaultAnnotations(operation: Operation): ToolAnnotations {
  const readOnly = READ_ONLY_METHODS.has(operation.method)
  const summary = textOf(operation, 'summary')
  const replace = operation.method === 'delete' || operation.method === 'put'
  return {
    ...(summary && { title: summary }),
    readOnlyHint: readOnly,
    ...(!readOnly && {
      ...(replace && { destructiveHint: true }),
      idempotentHint: replace
    }),
    openWorldHint: true
  }
}

function description(operation: Operation): string {
  return [
    operation.object.deprecated === true ? 'Deprecated.' : undefined,
    textOf(operation, 'summary'),
    textOf(operation, 'description'),
    `${operation.method.toUpperCase()} ${operation.path}`
  ]
    .filter(Boolean)
    .join('\n\n')
}

function accept(operation: Operation): string | undefined {
  const types = new Set<string>()
  for (const response of operation.responses) {
    if (!isSuccess(response.status)) {
      continue
    }
    for (const content of response.content) {
      types.add(content.mediaType)
    }
  }
  if (types.size === 0) {
    for (const response of operation.responses) {
      if (response.status !== 'default') {
        continue
      }
      for (const content of response.content) {
        types.add(content.mediaType)
      }
    }
  }
  return types.size > 0 ? [...types].join(', ') : undefined
}

/** Compiles an OpenAPI operation into its MCP tool definition and HTTP request plan. */
export function compileOperation(
  operation: Operation,
  name: string,
  library: SchemaLibrary,
  options: CompileOptions
): CompiledOperation {
  const endpoint: Endpoint = { method: operation.method, path: operation.path }
  const endpointLabel = `${operation.method.toUpperCase()} ${operation.path}`
  let media: MediaType | undefined
  if (operation.requestBody) {
    if (options.selectRequestBody) {
      const selected = options.selectRequestBody(operation.requestBody.content, endpoint)
      if (!selected) {
        throw new Error(`${endpointLabel}: selectRequestBody returned no media type`)
      }
      if (typeof selected.mediaType !== 'string') {
        throw new Error(
          `${endpointLabel}: selectRequestBody returned invalid mediaType ${JSON.stringify(selected.mediaType)}`
        )
      }
      media = {
        mediaType: selected.mediaType,
        schema: selected.schema,
        ...(selected.encoding && { encoding: selected.encoding })
      }
    } else {
      media = pickMediaType(operation.requestBody.content)
    }
  }
  const kind = media && classifyBodyKind(endpointLabel, media.mediaType)
  const styles = serializations(endpointLabel, operation.parameters)
  const encodings = kind === 'form' ? formEncodings(endpointLabel, media?.encoding) : undefined
  const partContentTypes =
    kind === 'multipart' ? multipartEncodings(endpointLabel, media?.encoding) : undefined
  const converter = library.converter('input')
  const compiledBody =
    media && kind && operation.requestBody
      ? bodySchema(
          endpointLabel,
          converter,
          media,
          kind,
          operation.requestBody.description,
          encodings,
          partContentTypes,
          options.serialization
        )
      : undefined
  const input = inputSchema(
    endpointLabel,
    operation,
    converter,
    styles,
    compiledBody?.schema,
    options.serialization
  )
  const output = options.outputSchema
    ? outputSchema(operation, library.converter('output'))
    : undefined
  const acceptHeader = accept(operation)
  const plan: RequestPlan = {
    method: operation.method.toUpperCase(),
    endpoint,
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    path: operation.path,
    ...(styles && { serializations: styles }),
    ...(media &&
      kind &&
      compiledBody && {
        body: {
          mediaType: media.mediaType,
          kind,
          files: compiledBody.files,
          ...(compiledBody.nonFilePartTypes && { partContentTypes: compiledBody.nonFilePartTypes }),
          ...(encodings && { encodings })
        }
      }),
    ...(acceptHeader && { accept: acceptHeader }),
    ...(options.serialization && { serializationOptions: options.serialization })
  }
  const defaults = defaultAnnotations(operation)
  const toolAnnotations = options.annotations
    ? options.annotations(operation.object, endpoint, defaults)
    : defaults
  const tool: CompiledTool = {
    name,
    description: description(operation),
    inputSchema: input,
    ...(output && { outputSchema: output }),
    annotations: toolAnnotations
  }
  return { tool, plan }
}
