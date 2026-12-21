import { HTTP_METHODS, isArray, isObject } from './document.js'
import type { HttpMethod, JsonObject, JsonValue, OperationObject, References } from './document.js'
import { LOCATIONS } from './json.js'
import type { ParameterLocation } from './json.js'

export { LOCATIONS }
export type { ParameterLocation }

function isLocation(value: string): value is ParameterLocation {
  return LOCATIONS.some((location) => location === value)
}

/**
 * Resolved OpenAPI parameter with default `style`, `explode`, and `required`
 * values filled in. Parameters defined with `content` use that media type's
 * schema and set `contentType`.
 */
export interface Parameter {
  readonly name: string
  readonly in: ParameterLocation
  readonly required: boolean
  readonly description?: string
  readonly deprecated: boolean
  readonly style: string
  readonly explode: boolean
  readonly allowReserved: boolean
  /** Parameter schema, or `undefined` when omitted in a `content` media type. */
  readonly schema: JsonValue | undefined
  /** Media type for `content`-based parameters, serialized in that format. */
  readonly contentType?: string
  /** Optional `encoding` map for `content`-based parameters (such as URL-encoded forms). */
  readonly contentEncoding?: JsonObject
}

/** One entry from an OpenAPI `content` map: media type, schema, and optional field encodings. */
export interface MediaType {
  readonly mediaType: string
  /** Media type schema, or `undefined` when omitted in the document. */
  readonly schema: JsonValue | undefined
  /** Raw `encoding` map for form or multipart bodies. */
  readonly encoding?: JsonObject
}

/**
 * Parsed OpenAPI operation combining an HTTP method, path template, merged
 * parameters, optional request body, and responses.
 */
export interface Operation {
  readonly method: HttpMethod
  /** Path template (for example, `/pets/{petId}`). */
  readonly path: string
  /** Raw operation object from the document. */
  readonly object: OperationObject
  /** Merged path-item and operation parameters (operation entries override path entries with the same name and location). */
  readonly parameters: ReadonlyArray<Parameter>
  readonly requestBody?: {
    readonly required: boolean
    readonly description?: string
    /** Accepted request media types in document order. */
    readonly content: ReadonlyArray<MediaType>
  }
  readonly responses: ReadonlyArray<{
    /** HTTP status code (`200`), status range (`2XX`), or `default`. */
    readonly status: string
    readonly content: ReadonlyArray<MediaType>
  }>
}

/** Header names that the OpenAPI specification instructs implementations to ignore as `header` parameters. */
const IGNORED_HEADERS: ReadonlySet<string> = new Set(['accept', 'content-type', 'authorization'])

/** OpenAPI 3.2 media-type keywords that are not yet supported. */
const UNSUPPORTED_MEDIA_TYPE_FIELDS = ['itemSchema', 'itemEncoding', 'prefixEncoding'] as const

function optionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Extracts `{name}` parameter placeholders from a path template, rejecting malformed braces. */
function pathTemplateParams(path: string): Set<string> {
  const params = new Set<string>()
  let index = 0
  while (index < path.length) {
    const open = path.indexOf('{', index)
    const close = path.indexOf('}', index)
    if (close !== -1 && (open === -1 || close < open)) {
      throw new Error(`Invalid path template ${JSON.stringify(path)}: unmatched '}'`)
    }
    if (open === -1) {
      break
    }
    if (close === -1) {
      throw new Error(`Invalid path template ${JSON.stringify(path)}: unmatched '{'`)
    }
    const name = path.slice(open + 1, close)
    if (name === '' || name.includes('{')) {
      throw new Error(`Invalid path template ${JSON.stringify(path)}: invalid parameter expression`)
    }
    params.add(name)
    index = close + 1
  }
  return params
}

function readContent(endpoint: string, where: string, content: JsonValue): Array<MediaType> {
  if (!isObject(content)) {
    throw new Error(`${endpoint}: ${where} 'content' must be an object`)
  }
  const media: Array<MediaType> = []
  for (const [mediaType, value] of Object.entries(content)) {
    if (mediaType.trim() === '') {
      throw new Error(`${endpoint}: ${where} media type must be a non-empty string`)
    }
    if (!isObject(value)) {
      throw new Error(`${endpoint}: ${where} media type '${mediaType}' must be an object`)
    }
    for (const field of UNSUPPORTED_MEDIA_TYPE_FIELDS) {
      if (value[field] !== undefined) {
        throw new Error(
          `${endpoint}: ${where} media type '${mediaType}' uses OpenAPI 3.2 '${field}', which is not supported`
        )
      }
    }
    if (value.encoding !== undefined && !isObject(value.encoding)) {
      throw new Error(`${endpoint}: ${where} media type '${mediaType}' encoding must be an object`)
    }
    media.push({
      mediaType,
      schema: value.schema,
      ...(isObject(value.encoding) && { encoding: value.encoding })
    })
  }
  return media
}

function readParameter(
  endpoint: string,
  references: References,
  value: JsonValue
): Parameter | undefined {
  const parameter = references.resolveReferenceObject(value)
  if (!isObject(parameter)) {
    throw new Error(`${endpoint}: parameter entry must be an object`)
  }
  if (typeof parameter.name !== 'string' || parameter.name === '') {
    throw new Error(`${endpoint}: parameter must have a non-empty string 'name'`)
  }
  if (typeof parameter.in !== 'string') {
    throw new Error(`${endpoint}: parameter '${parameter.name}' must have a string 'in' location`)
  }
  const location = parameter.in
  if (location === 'querystring') {
    throw new Error(
      `${endpoint}: parameter '${parameter.name}' uses OpenAPI 3.2 location 'querystring', which is not supported`
    )
  }
  if (!isLocation(location)) {
    throw new Error(
      `${endpoint}: parameter '${parameter.name}' has invalid location '${location}' (expected path, query, header, or cookie)`
    )
  }
  if (location === 'header' && IGNORED_HEADERS.has(parameter.name.toLowerCase())) {
    return undefined
  }
  if (location === 'path' && parameter.required !== true) {
    throw new Error(`${endpoint}: path parameter '${parameter.name}' must set required: true`)
  }
  const hasSchema = parameter.schema !== undefined
  const hasContent = parameter.content !== undefined
  if (hasSchema && hasContent) {
    throw new Error(
      `${endpoint}: ${location} parameter '${parameter.name}' must define either 'schema' or 'content', not both`
    )
  }
  if (!hasSchema && !hasContent) {
    throw new Error(
      `${endpoint}: ${location} parameter '${parameter.name}' must define either 'schema' or 'content'`
    )
  }
  let content: MediaType | undefined
  if (parameter.content !== undefined) {
    if (
      parameter.style !== undefined ||
      parameter.explode !== undefined ||
      parameter.allowReserved !== undefined
    ) {
      throw new Error(
        `${endpoint}: ${location} parameter '${parameter.name}' uses 'content' and must not set style, explode, or allowReserved`
      )
    }
    const entries = readContent(
      endpoint,
      `${location} parameter '${parameter.name}'`,
      parameter.content
    )
    if (entries.length !== 1) {
      throw new Error(
        `${endpoint}: ${location} parameter '${parameter.name}' content map must contain exactly one media type`
      )
    }
    ;[content] = entries
  }
  if (
    parameter.style !== undefined &&
    (typeof parameter.style !== 'string' || parameter.style === '')
  ) {
    throw new Error(
      `${endpoint}: ${location} parameter '${parameter.name}' has invalid style ${JSON.stringify(parameter.style)}`
    )
  }
  const style =
    parameter.style ?? (location === 'query' || location === 'cookie' ? 'form' : 'simple')
  const description = optionalString(parameter.description)
  return {
    name: parameter.name,
    in: location,
    required: location === 'path' || parameter.required === true,
    ...(description && { description }),
    deprecated: parameter.deprecated === true,
    style,
    explode: typeof parameter.explode === 'boolean' ? parameter.explode : style === 'form',
    allowReserved: parameter.allowReserved === true,
    schema: content ? content.schema : parameter.schema,
    ...(content && { contentType: content.mediaType }),
    ...(content?.encoding && { contentEncoding: content.encoding })
  }
}

function parameterKey(parameter: Parameter): string {
  return parameter.in === 'header'
    ? `header:${parameter.name.toLowerCase()}`
    : `${parameter.in}:${parameter.name}`
}

/** Merges path-level and operation-level parameters; operation entries override path entries with the same name and location. */
function mergeParameters(
  endpoint: string,
  references: References,
  pathLevel: JsonValue | undefined,
  operationLevel: JsonValue | undefined
): Array<Parameter> {
  const merged = new Map<string, Parameter>()
  for (const [scope, list] of [
    ['path item', pathLevel],
    ['operation', operationLevel]
  ] as const) {
    if (list === undefined) {
      continue
    }
    if (!isArray(list)) {
      throw new Error(`${endpoint}: ${scope} 'parameters' must be an array`)
    }
    const seen = new Set<string>()
    for (const value of list) {
      const parameter = readParameter(endpoint, references, value)
      if (!parameter) {
        continue
      }
      const key = parameterKey(parameter)
      if (seen.has(key)) {
        throw new Error(
          `${endpoint}: duplicate ${parameter.in} parameter '${parameter.name}' in ${scope} parameters`
        )
      }
      seen.add(key)
      merged.set(key, parameter)
    }
  }
  const hasCookieHeader = merged.has('header:cookie')
  const hasCookieParams = [...merged.values()].some((parameter) => parameter.in === 'cookie')
  if (hasCookieHeader && hasCookieParams) {
    throw new Error(
      `${endpoint}: cannot define both a 'Cookie' header parameter and 'cookie' parameters`
    )
  }
  return [...merged.values()]
}

function validatePathParameters(
  endpoint: string,
  path: string,
  templateParams: ReadonlySet<string>,
  parameters: ReadonlyArray<Parameter>
): void {
  const declared = new Set<string>()
  for (const parameter of parameters) {
    if (parameter.in !== 'path') {
      continue
    }
    declared.add(parameter.name)
    if (!templateParams.has(parameter.name)) {
      throw new Error(
        `${endpoint}: path parameter '${parameter.name}' does not appear in path template '${path}'`
      )
    }
  }
  for (const name of templateParams) {
    if (!declared.has(name)) {
      throw new Error(
        `${endpoint}: path template parameter '{${name}}' has no matching 'path' parameter definition`
      )
    }
  }
}

function readRequestBody(
  endpoint: string,
  method: HttpMethod,
  references: References,
  value: JsonValue | undefined
): Operation['requestBody'] {
  if (value === undefined) {
    return undefined
  }
  if (method === 'get' || method === 'head') {
    throw new Error(`${endpoint}: ${method.toUpperCase()} operations cannot have a requestBody`)
  }
  const body = references.resolveReferenceObject(value)
  if (!isObject(body)) {
    throw new Error(`${endpoint}: requestBody must be an object`)
  }
  if (body.content === undefined) {
    throw new Error(`${endpoint}: requestBody must define 'content'`)
  }
  const content = readContent(endpoint, 'requestBody', body.content)
  if (content.length === 0) {
    return undefined
  }
  const description = optionalString(body.description)
  return { required: body.required === true, ...(description && { description }), content }
}

function readResponses(
  endpoint: string,
  references: References,
  value: JsonValue | undefined
): Operation['responses'] {
  const responses: Array<Operation['responses'][number]> = []
  if (value === undefined) {
    return responses
  }
  if (!isObject(value)) {
    throw new Error(`${endpoint}: 'responses' must be an object`)
  }
  for (const [status, entry] of Object.entries(value)) {
    if (status.startsWith('x-')) {
      continue
    }
    const response = references.resolveReferenceObject(entry)
    if (!isObject(response)) {
      throw new Error(`${endpoint}: response '${status}' must be an object`)
    }
    const content =
      response.content !== undefined
        ? readContent(endpoint, `response '${status}'`, response.content)
        : []
    responses.push({ status, content })
  }
  return responses
}

/** Endpoint metadata passed to an operation `filter`, including OpenAPI 3.2 `query` or custom methods. */
export interface FilterEndpoint {
  readonly method: string
  readonly path: string
}

/**
 * Iterates over all operations in `document` in document order, resolving
 * `$ref` links on path items, parameters, request bodies, and responses while
 * leaving schemas untouched. When `filter` is provided, excluded operations
 * are skipped before their parameters, request bodies, and responses are read.
 *
 * @throws If the document contains malformed or unsupported OpenAPI constructs.
 */
export function* readOperations(
  document: JsonObject,
  references: References,
  filter?: (operation: OperationObject, endpoint: FilterEndpoint) => boolean
): Generator<Operation> {
  if (document.paths === undefined) {
    return
  }
  if (!isObject(document.paths)) {
    throw new Error("OpenAPI 'paths' must be an object")
  }
  for (const [path, entry] of Object.entries(document.paths)) {
    if (path.startsWith('x-')) {
      continue
    }
    if (!path.startsWith('/')) {
      throw new Error(`Invalid path ${JSON.stringify(path)}: OpenAPI paths must start with '/'`)
    }
    if (path.includes('?') || path.includes('#')) {
      throw new Error(
        `Invalid path ${JSON.stringify(path)}: OpenAPI paths must not contain a query string or fragment`
      )
    }
    const templateParams = pathTemplateParams(path)
    const item = references.resolvePathItem(path, entry)
    if (!isObject(item)) {
      throw new Error(`Path ${JSON.stringify(path)} must be a Path Item object`)
    }
    if (item.query !== undefined) {
      const excluded =
        filter !== undefined &&
        isObject(item.query) &&
        !filter(item.query, { method: 'query', path })
      if (!excluded) {
        throw new Error(`${path}: OpenAPI 3.2 'query' method is not supported`)
      }
    }
    if (item.additionalOperations !== undefined) {
      const entries = isObject(item.additionalOperations)
        ? Object.entries(item.additionalOperations)
        : undefined
      const excluded =
        filter !== undefined &&
        entries !== undefined &&
        entries.length > 0 &&
        entries.every(
          ([customMethod, customOp]) =>
            isObject(customOp) && !filter(customOp, { method: customMethod.toLowerCase(), path })
        )
      if (!excluded) {
        throw new Error(`${path}: OpenAPI 3.2 'additionalOperations' is not supported`)
      }
    }
    for (const method of HTTP_METHODS) {
      const operation = item[method]
      if (operation === undefined) {
        continue
      }
      const endpoint = `${method.toUpperCase()} ${path}`
      if (!isObject(operation)) {
        throw new Error(`${endpoint}: operation must be an object`)
      }
      if (filter && !filter(operation, { method, path })) {
        continue
      }
      const parameters = mergeParameters(
        endpoint,
        references,
        item.parameters,
        operation.parameters
      )
      validatePathParameters(endpoint, path, templateParams, parameters)
      const requestBody = readRequestBody(endpoint, method, references, operation.requestBody)
      yield {
        method,
        path,
        object: operation,
        parameters,
        ...(requestBody && { requestBody }),
        responses: readResponses(endpoint, references, operation.responses)
      }
    }
  }
}
