import type { ToolAnnotations } from '@modelcontextprotocol/server'

/** Any valid JSON value. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | JsonObject

/** A JSON object with string keys. */
export interface JsonObject {
  [key: string]: JsonValue
}

export const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace'
] as const

export type HttpMethod = (typeof HTTP_METHODS)[number]

/** Identifies a single OpenAPI operation by HTTP method and path template. */
export interface Endpoint {
  readonly method: HttpMethod
  readonly path: string
}

/** OpenAPI parameter locations in the order they appear in tool input schemas. */
export const LOCATIONS = ['path', 'query', 'header', 'cookie'] as const

/** Location of a parameter in an HTTP request. */
export type ParameterLocation = (typeof LOCATIONS)[number]

export function isObject(value: JsonValue | undefined): value is JsonObject
export function isObject(value: unknown): value is JsonObject
export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrows a JSON value to a readonly array of JSON values (`Array.isArray` otherwise widens to `any[]`). */
export function isArray(value: JsonValue | undefined): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value)
}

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

/** Default OpenAPI parameter serialization for each location. */
export const DEFAULT_SERIALIZATIONS: Readonly<Record<ParameterLocation, Serialization>> = {
  path: { style: 'simple', explode: false, allowReserved: false },
  query: { style: 'form', explode: true, allowReserved: false },
  header: { style: 'simple', explode: false, allowReserved: false },
  cookie: { style: 'form', explode: true, allowReserved: false }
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
