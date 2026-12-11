import { decodeBase64 } from './bytes.js'
import { isObject } from './document.js'
import type { Endpoint, JsonObject } from './document.js'
import { isJson, matchesMediaTypeRange, parseMediaTypeList } from './media-type.js'
import { DEFAULT_SERIALIZATIONS } from './compile.js'
import type {
  BodyPlan,
  FileFieldPlan,
  FormEncoding,
  RequestPlan,
  Serialization,
  SerializationOptions
} from './compile.js'
import type { ParameterLocation } from './operations.js'

/** Thrown when a tool call's arguments cannot be serialized into a valid HTTP request. */
export class RequestBuildError extends Error {
  override readonly name = 'RequestBuildError'
}

/**
 * Percent-encoded RFC 3986 reserved characters left unencoded when
 * `allowReserved` is enabled (`encodeURIComponent` already leaves `!`, `'`,
 * `(`, `)`, and `*` unencoded). Excludes `#`, `[`, `]` (invalid in queries)
 * and `&`, `=`, `+` (query/form delimiters).
 */
const RESERVED = /%(3A|2F|3F|40|24|2C|3B)/gi

/**
 * Percent-encodes a string. When `allowReserved` is `true`, safe RFC 3986
 * reserved characters and existing `%XX` triples (such as `%20`) are preserved.
 */
function encode(value: string, allowReserved = false): string {
  const encoded = encodeURIComponent(value)
  if (!allowReserved) {
    return encoded
  }
  return encoded
    .replaceAll(RESERVED, (escape) => decodeURIComponent(escape))
    .replaceAll(/%25([0-9A-Fa-f]{2})/g, '%$1')
}

/** Percent-encodes a value for `application/x-www-form-urlencoded` (spaces as `+`). */
function formComponent(value: string): string {
  return encodeURIComponent(value).replaceAll('%20', '+')
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/** Converts a primitive to text, or serializes any other value as JSON. */
function text(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  return JSON.stringify(value)
}

function serializationOf(
  plan: RequestPlan,
  location: ParameterLocation,
  name: string
): Serialization {
  return plan.serializations?.get(`${location}:${name}`) ?? DEFAULT_SERIALIZATIONS[location]
}

/**
 * Returns flat `[key, value]` entries for an array or object, or `undefined`
 * for a primitive or `null`.
 *
 * @throws {RequestBuildError} If `value` is not a valid JSON value or contains nested values.
 */
function compoundMembers(field: string, value: unknown): Array<[string, string]> | undefined {
  if (Array.isArray(value) || isObject(value)) {
    return members(field, value)
  }
  if (value !== null && !isPrimitive(value)) {
    throw new RequestBuildError(`${field} must be a string, number, boolean, array or object`)
  }
  return undefined
}

/** Serializes a `content`-described parameter according to its declared media type. */
function serializeContentParam(
  field: string,
  serialization: Serialization,
  value: unknown,
  options: SerializationOptions | undefined,
  endpoint: Endpoint
): string {
  switch (serialization.contentKind) {
    case 'text':
      return text(value)
    case 'form':
      return formBody(value, serialization.contentEncodings, options, endpoint)
    default:
      return JSON.stringify(value)
  }
}

/**
 * Serializes and percent-encodes a path parameter using OpenAPI's `simple`,
 * `label`, or `matrix` style, or its declared `content` media type. Treats
 * `null`, `[]`, and `{}` as RFC 6570 undefined values.
 *
 * @throws {RequestBuildError} If a `simple` or `label` parameter receives an
 *   undefined or empty value, which would produce an empty or `.` path segment.
 */
function pathValue(
  field: string,
  name: string,
  serialization: Serialization,
  value: unknown,
  options: SerializationOptions | undefined,
  endpoint: Endpoint
): string {
  if (serialization.contentType !== undefined) {
    return encode(serializeContentParam(field, serialization, value, options, endpoint))
  }
  const { style, explode } = serialization
  const encodedName = encode(name)
  if (value === '') {
    if (style === 'matrix') {
      return `;${encodedName}`
    }
    throw new RequestBuildError(`Missing path parameter ${name}: pass it as path.${name}`)
  }
  const prefix = style === 'label' ? '.' : style === 'matrix' ? `;${encodedName}=` : ''
  const compound = compoundMembers(field, value)
  if (value === null || compound?.length === 0) {
    if (style !== 'matrix') {
      throw new RequestBuildError(`Missing path parameter ${name}: pass it as path.${name}`)
    }
    return `;${encodedName}`
  }
  if (!compound) {
    return prefix + encode(text(value))
  }
  const parts: Array<string> = []
  for (const [member, item] of compound) {
    if (Array.isArray(value)) {
      parts.push(style === 'matrix' && explode ? `;${encodedName}=${encode(item)}` : encode(item))
    } else if (explode) {
      parts.push(`${encode(member)}=${encode(item)}`)
    } else {
      parts.push(encode(member), encode(item))
    }
  }
  if (Array.isArray(value) && style === 'matrix' && explode) {
    return parts.join('')
  }
  if (!explode) {
    return prefix + parts.join(',')
  }
  const joined = parts.join(style === 'label' ? '.' : style === 'matrix' ? ';' : ',')
  return style === 'matrix' && !Array.isArray(value) ? `;${joined}` : prefix + joined
}

/** Matches `.` or `..` path segments, including percent-encoded `%2e` variants. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i

/**
 * Substitutes `{name}` placeholders in `plan.path` with serialized parameter values.
 *
 * @throws {RequestBuildError} If a required path parameter is missing or
 *   produces a `.` or `..` segment that would alter URL path resolution.
 */
export function fillPath(plan: RequestPlan, values: JsonObject): string {
  const custom = plan.serializationOptions?.serialize
  const filled = plan.path.replaceAll(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = values[name]
    if (value === undefined) {
      throw new RequestBuildError(`Missing path parameter ${name}: pass it as path.${name}`)
    }
    const serialization = serializationOf(plan, 'path', name)
    const standard = () =>
      pathValue(
        `path.${name}`,
        name,
        serialization,
        value,
        plan.serializationOptions,
        plan.endpoint
      )
    let serialized: string
    if (custom) {
      const result = custom(
        { location: 'path', name, value, serialization, endpoint: plan.endpoint },
        standard
      )
      if (typeof result !== 'string') {
        throw new RequestBuildError(
          `path.${name}: serialization.serialize must return a string for path parameters`
        )
      }
      serialized = result
    } else {
      serialized = standard()
    }
    if (serialized === '') {
      throw new RequestBuildError(`Missing path parameter ${name}: pass it as path.${name}`)
    }
    return serialized
  })
  // Serialized values are percent-encoded, so `/` only splits template segments.
  const template = plan.path.split('/')
  for (const [index, segment] of filled.split('/').entries()) {
    if (DOT_SEGMENT.test(segment) && segment !== template[index]) {
      throw new RequestBuildError(
        `The path parameters make the segment ${template[index]} ${segment}, which URLs resolve to another path`
      )
    }
  }
  return filled
}

/**
 * Extracts `[key, stringValue]` entries from an array or object, rejecting
 * nested objects, arrays, or `null` (which OpenAPI style serialization does
 * not support).
 *
 * @throws {RequestBuildError} If any entry is not a string, number, or boolean.
 */
function members(
  field: string,
  value: ReadonlyArray<unknown> | JsonObject
): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (const [key, member] of Object.entries(value)) {
    if (!isPrimitive(member)) {
      throw new RequestBuildError(
        `${field}: OpenAPI defines no serialization for a value nested in ${Array.isArray(value) ? 'an array' : 'an object'}`
      )
    }
    pairs.push([key, String(member)])
  }
  return pairs
}

/** Recursively serializes nested objects and arrays in `deepObject` bracket notation (`a[b][0]=v`). */
function deepObjectBracketPairs(
  field: string,
  prefix: string,
  value: unknown,
  allowReserved: boolean,
  open: string,
  close: string,
  out: Array<string>
): void {
  if (isPrimitive(value)) {
    out.push(`${prefix}=${encode(String(value), allowReserved)}`)
    return
  }
  if (value === null) {
    out.push(`${prefix}=`)
    return
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      deepObjectBracketPairs(
        field,
        `${prefix}${open}${index}${close}`,
        item,
        allowReserved,
        open,
        close,
        out
      )
    }
    return
  }
  if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) {
        continue
      }
      deepObjectBracketPairs(
        field,
        `${prefix}${open}${encode(key, allowReserved)}${close}`,
        entry,
        allowReserved,
        open,
        close,
        out
      )
    }
    return
  }
  throw new RequestBuildError(`${field} must be a string, number, boolean, null, array or object`)
}

/**
 * Serializes a query parameter or styled form property into percent-encoded
 * `name=value` pairs according to OpenAPI's style table. Treats `null`, `[]`,
 * and `{}` as RFC 6570 undefined values.
 *
 * @throws {RequestBuildError} If the style does not support the value's shape.
 */
function queryPairs(
  field: string,
  name: string,
  serialization: Serialization,
  value: unknown,
  options: SerializationOptions | undefined,
  endpoint: Endpoint
): Array<string> {
  const { style, explode, allowReserved, contentType } = serialization
  const key = encode(name)
  if (contentType !== undefined) {
    return [
      `${key}=${encode(serializeContentParam(field, serialization, value, options, endpoint))}`
    ]
  }
  const encodeDelimiters = options?.encodeDelimiters ?? true
  const deepObjectMode = options?.deepObject ?? 'strict'
  const pair = (item: string) => `${key}=${encode(item, allowReserved)}`

  if (style === 'deepObject' && deepObjectMode === 'brackets') {
    if (!explode || !isObject(value) || Object.keys(value).length === 0) {
      const kind =
        value === null ||
        (Array.isArray(value) && value.length === 0) ||
        (isObject(value) && Object.keys(value).length === 0)
          ? 'an undefined value'
          : Array.isArray(value)
            ? 'an array'
            : isObject(value)
              ? 'an object'
              : 'a primitive'
      throw new RequestBuildError(
        `${field}: OpenAPI doesn't define style ${style} with explode ${explode} for ${kind}`
      )
    }
    const open = encodeDelimiters ? '%5B' : '['
    const close = encodeDelimiters ? '%5D' : ']'
    const parts: Array<string> = []
    deepObjectBracketPairs(field, key, value, allowReserved, open, close, parts)
    return parts
  }

  const compound = compoundMembers(field, value)
  const isUndefined = value === null || compound?.length === 0
  const kind = isUndefined
    ? 'an undefined value'
    : Array.isArray(value)
      ? 'an array'
      : compound
        ? 'an object'
        : 'a primitive'
  switch (style) {
    case 'form': {
      if (isUndefined) {
        return [`${key}=`]
      }
      if (!compound) {
        return [pair(text(value))]
      }
      const parts: Array<string> = []
      for (const [member, item] of compound) {
        if (Array.isArray(value)) {
          parts.push(explode ? pair(item) : encode(item, allowReserved))
        } else if (explode) {
          parts.push(`${encode(member, allowReserved)}=${encode(item, allowReserved)}`)
        } else {
          parts.push(encode(member, allowReserved), encode(item, allowReserved))
        }
      }
      return explode ? parts : [`${key}=${parts.join(',')}`]
    }
    case 'spaceDelimited':
    case 'pipeDelimited': {
      if (explode || isUndefined || !compound) {
        break
      }
      const parts: Array<string> = []
      for (const [member, item] of compound) {
        if (!Array.isArray(value)) {
          parts.push(encode(member, allowReserved))
        }
        parts.push(encode(item, allowReserved))
      }
      const delimiter = style === 'spaceDelimited' ? '%20' : encodeDelimiters ? '%7C' : '|'
      return [`${key}=${parts.join(delimiter)}`]
    }
    case 'deepObject': {
      if (!explode || isUndefined || !compound || Array.isArray(value)) {
        break
      }
      const open = encodeDelimiters ? '%5B' : '['
      const close = encodeDelimiters ? '%5D' : ']'
      const parts: Array<string> = []
      for (const [member, item] of compound) {
        parts.push(
          `${key}${open}${encode(member, allowReserved)}${close}=${encode(item, allowReserved)}`
        )
      }
      return parts
    }
  }
  throw new RequestBuildError(
    `${field}: OpenAPI doesn't define style ${style} with explode ${explode} for ${kind}`
  )
}

/** Builds the URL query string (including leading `?`), or returns `''` when empty. */
export function queryString(plan: RequestPlan, values: JsonObject): string {
  const custom = plan.serializationOptions?.serialize
  const pairs: Array<string> = []
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) {
      continue
    }
    const serialization = serializationOf(plan, 'query', name)
    const standard = () =>
      queryPairs(
        `query.${name}`,
        name,
        serialization,
        value,
        plan.serializationOptions,
        plan.endpoint
      )
    if (custom) {
      const result = custom(
        { location: 'query', name, value, serialization, endpoint: plan.endpoint },
        standard
      )
      if (Array.isArray(result)) {
        pairs.push(...result)
      } else if (typeof result === 'string') {
        if (result !== '') {
          pairs.push(result)
        }
      } else {
        throw new RequestBuildError(
          `query.${name}: serialization.serialize must return a string or array of strings for query parameters`
        )
      }
    } else {
      pairs.push(...standard())
    }
  }
  return pairs.length > 0 ? `?${pairs.join('&')}` : ''
}

/**
 * Serializes a header (`simple`) or cookie (`form`) value. Maps `null`, `[]`,
 * and `{}` to an empty string per OpenAPI's style table.
 */
function plainValue(
  field: string,
  serialization: Serialization,
  value: unknown,
  options: SerializationOptions | undefined,
  endpoint: Endpoint
): string {
  if (serialization.contentType !== undefined) {
    return serializeContentParam(field, serialization, value, options, endpoint)
  }
  const compound = compoundMembers(field, value)
  if (!compound) {
    return value === null ? '' : text(value)
  }
  const parts: Array<string> = []
  for (const [member, item] of compound) {
    if (Array.isArray(value)) {
      parts.push(item)
    } else if (serialization.explode) {
      parts.push(`${member}=${item}`)
    } else {
      parts.push(member, item)
    }
  }
  return parts.join(',')
}

/** Encodes a cookie parameter value, preserving literal commas when `encodeDelimiters` is `false`. */
function cookieValue(
  field: string,
  serialization: Serialization,
  value: unknown,
  options: SerializationOptions | undefined,
  endpoint: Endpoint
): string {
  if (serialization.contentType !== undefined) {
    return encode(serializeContentParam(field, serialization, value, options, endpoint))
  }
  if (serialization.explode && (Array.isArray(value) || isObject(value))) {
    throw new RequestBuildError(
      `${field}: OpenAPI doesn't define style form with explode true for ${Array.isArray(value) ? 'an array' : 'an object'}`
    )
  }
  const encodeDelimiters = options?.encodeDelimiters ?? true
  if (!encodeDelimiters && !serialization.explode && (Array.isArray(value) || isObject(value))) {
    const compound = members(field, value)
    const parts: Array<string> = []
    for (const [member, item] of compound) {
      if (Array.isArray(value)) {
        parts.push(encode(item))
      } else {
        parts.push(encode(member), encode(item))
      }
    }
    return parts.join(',')
  }
  return encode(plainValue(field, serialization, value, options, endpoint))
}

/** Builds the outgoing `Headers` from header/cookie arguments and the operation's `Accept` header. */
export function requestHeaders(
  plan: RequestPlan,
  headerValues: JsonObject,
  cookieValues: JsonObject
): Headers {
  const custom = plan.serializationOptions?.serialize
  const headers = new Headers()
  for (const [name, value] of Object.entries(headerValues)) {
    if (value === undefined) {
      continue
    }
    const serialization = serializationOf(plan, 'header', name)
    const standard = () =>
      plainValue(`headers.${name}`, serialization, value, plan.serializationOptions, plan.endpoint)
    let serialized: string
    if (custom) {
      const result = custom(
        { location: 'header', name, value, serialization, endpoint: plan.endpoint },
        standard
      )
      if (typeof result !== 'string') {
        throw new RequestBuildError(
          `headers.${name}: serialization.serialize must return a string for header parameters`
        )
      }
      serialized = result
    } else {
      serialized = standard()
    }
    try {
      headers.set(name, serialized)
    } catch (error) {
      throw new RequestBuildError(`headers.${name} is not a valid HTTP header value`, {
        cause: error
      })
    }
  }
  const cookies: Array<string> = []
  for (const [name, value] of Object.entries(cookieValues)) {
    if (value === undefined) {
      continue
    }
    const serialization = serializationOf(plan, 'cookie', name)
    const standard = () =>
      cookieValue(`cookies.${name}`, serialization, value, plan.serializationOptions, plan.endpoint)
    let serialized: string
    if (custom) {
      const result = custom(
        { location: 'cookie', name, value, serialization, endpoint: plan.endpoint },
        standard
      )
      if (typeof result !== 'string') {
        throw new RequestBuildError(
          `cookies.${name}: serialization.serialize must return a string for cookie parameters`
        )
      }
      serialized = result
    } else {
      serialized = standard()
    }
    cookies.push(`${name}=${serialized}`)
  }
  if (cookies.length > 0) {
    try {
      headers.set('cookie', cookies.join('; '))
    } catch (error) {
      throw new RequestBuildError('cookies could not be encoded as a valid Cookie header', {
        cause: error
      })
    }
  }
  if (plan.accept) {
    headers.set('accept', plan.accept)
  }
  return headers
}

function bytesOf(value: unknown, field: string): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string') {
    throw new RequestBuildError(`${field} must be a base64 string`)
  }
  try {
    return decodeBase64(value)
  } catch {
    throw new RequestBuildError(`${field} is not valid base64`)
  }
}

/**
 * Serializes a single form field value according to its `contentType` (before
 * percent-encoding).
 *
 * Primitives are converted to plain strings unless every listed media type is
 * JSON. Objects and arrays are JSON-serialized when a JSON media type is
 * listed (and objects also default to JSON when no `contentType` is given).
 * `null` is omitted unless every listed media type is JSON.
 *
 * @throws {RequestBuildError} If the value cannot be encoded in `contentType`.
 */
function formContent(
  field: string,
  value: unknown,
  contentType: string | undefined
): string | undefined {
  const types = contentType === undefined ? [] : parseMediaTypeList(contentType)
  let json = false
  let other = types.length === 0
  for (const type of types) {
    if (isJson(type)) {
      json = true
    } else {
      other = true
    }
  }
  if (isPrimitive(value)) {
    return other ? String(value) : JSON.stringify(value)
  }
  if (value === null) {
    return other ? undefined : 'null'
  }
  if (json || (types.length === 0 && isObject(value))) {
    return JSON.stringify(value)
  }
  throw new RequestBuildError(
    contentType === undefined
      ? `${field}: OpenAPI defines no default encoding for an array nested in an array`
      : `${field}: OpenAPI defines no encoding of ${Array.isArray(value) ? 'an array' : 'an object'} as ${contentType}`
  )
}

/**
 * Serializes an object as `application/x-www-form-urlencoded`. Fields with a
 * style encoding use query-parameter serialization; remaining fields use their
 * `contentType` (repeating the field name for each array item by default).
 *
 * @throws {RequestBuildError} If `body` is not an object or any field cannot be encoded.
 */
function formBody(
  body: unknown,
  encodings: ReadonlyMap<string, FormEncoding> | undefined,
  options: SerializationOptions | undefined,
  endpoint: Endpoint
): string {
  if (!isObject(body)) {
    throw new RequestBuildError('body must be an object for application/x-www-form-urlencoded')
  }
  const formObjects = options?.formObjects ?? 'json'
  const custom = options?.serialize
  const pairs: Array<string> = []
  for (const [name, value] of Object.entries(body)) {
    if (value === undefined) {
      continue
    }
    const field = `body.${name}`
    const encoding = encodings?.get(name)
    const standard = (): Array<string> => {
      if (encoding && 'serialization' in encoding) {
        return queryPairs(field, name, encoding.serialization, value, options, endpoint)
      }
      const contentType = encoding?.contentType
      if (contentType === undefined && formObjects === 'form' && isObject(value)) {
        return queryPairs(
          field,
          name,
          { style: 'form', explode: true, allowReserved: false },
          value,
          options,
          endpoint
        )
      }
      if (contentType !== undefined && parseMediaTypeList(contentType).some(isJson)) {
        const content = formContent(field, value, contentType)
        return content !== undefined ? [`${formComponent(name)}=${formComponent(content)}`] : []
      }
      const out: Array<string> = []
      for (const item of Array.isArray(value) ? value : [value]) {
        const content = formContent(field, item, contentType)
        if (content !== undefined) {
          out.push(`${formComponent(name)}=${formComponent(content)}`)
        }
      }
      return out
    }
    if (custom) {
      const result = custom({ location: 'form', name, value, encoding, endpoint }, standard)
      if (Array.isArray(result)) {
        pairs.push(...result)
      } else if (typeof result === 'string') {
        if (result !== '') {
          pairs.push(result)
        }
      } else {
        throw new RequestBuildError(
          `${field}: serialization.serialize must return a string or array of strings for form fields`
        )
      }
    } else {
      pairs.push(...standard())
    }
  }
  return pairs.join('&')
}

function appendFilePart(form: FormData, key: string, item: unknown, filePlan: FileFieldPlan): void {
  if (item === null) {
    return
  }
  if (!isObject(item)) {
    throw new RequestBuildError(
      `body.${key} must be an object with { data, filename?, contentType? }`
    )
  }
  const bytes = bytesOf(item.data, `body.${key}.data`)
  let mime: string
  if (filePlan.requiresContentType) {
    if (
      typeof item.contentType !== 'string' ||
      !matchesMediaTypeRange(item.contentType, filePlan.mediaType)
    ) {
      throw new RequestBuildError(
        `body.${key}.contentType must be a concrete media type matching ${filePlan.mediaType}`
      )
    }
    mime = item.contentType.trim()
  } else if (item.contentType !== undefined) {
    if (typeof item.contentType !== 'string' || !matchesMediaTypeRange(item.contentType, '*/*')) {
      throw new RequestBuildError(`body.${key}.contentType must be a concrete media type`)
    }
    mime = item.contentType.trim()
  } else {
    mime = filePlan.mediaType
  }
  let filename = key
  if (item.filename !== undefined) {
    if (
      typeof item.filename !== 'string' ||
      item.filename.length === 0 ||
      /[\r\n]/.test(item.filename)
    ) {
      throw new RequestBuildError(
        `body.${key}.filename must be a non-empty string without line breaks`
      )
    }
    filename = item.filename
  }
  form.append(key, new Blob([bytes], { type: mime }), filename)
}

const FILE_OBJECT_KEYS: ReadonlySet<string> = new Set(['data', 'filename', 'contentType'])

function isFileObject(value: unknown): boolean {
  if (!isObject(value) || typeof value.data !== 'string') {
    return false
  }
  return Object.keys(value).every((key) => FILE_OBJECT_KEYS.has(key))
}

function multipartBody(
  body: unknown,
  files: ReadonlyMap<string, FileFieldPlan>,
  partContentTypes: ReadonlyMap<string, string> | undefined
): FormData {
  if (!isObject(body)) {
    throw new RequestBuildError('body must be an object for multipart/form-data')
  }
  const form = new FormData()
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) {
      continue
    }
    const filePlan = files.get(key)
    const partType = partContentTypes?.get(key)
    for (const item of Array.isArray(value) ? value : [value]) {
      if (filePlan !== undefined && (!filePlan.mixed || item === null || isFileObject(item))) {
        appendFilePart(form, key, item, filePlan)
      } else if (item === null) {
        if (partType !== undefined && isJson(partType)) {
          form.append(key, new Blob(['null'], { type: partType }))
        }
      } else if (partType !== undefined) {
        const serialized =
          isJson(partType) || isObject(item) || Array.isArray(item)
            ? JSON.stringify(item)
            : text(item)
        form.append(key, new Blob([serialized], { type: partType }))
      } else if (isObject(item) || Array.isArray(item)) {
        form.append(key, new Blob([JSON.stringify(item)], { type: 'application/json' }))
      } else {
        form.append(key, text(item))
      }
    }
  }
  return form
}

function encodeWildcardBody(plan: BodyPlan, body: unknown): EncodedBody {
  if (!isObject(body)) {
    throw new RequestBuildError(
      `body must be an object with { contentType, data } for ${plan.mediaType}`
    )
  }
  if (
    typeof body.contentType !== 'string' ||
    !matchesMediaTypeRange(body.contentType, plan.mediaType)
  ) {
    throw new RequestBuildError(
      `body.contentType must be a concrete media type matching ${plan.mediaType}`
    )
  }
  const contentType = body.contentType.trim()
  if (typeof body.data !== 'string') {
    throw new RequestBuildError('body.data must be a string')
  }
  if (plan.kind === 'wildcard-text') {
    return { content: body.data, contentType }
  }
  if (plan.kind === 'wildcard-binary') {
    return { content: bytesOf(body.data, 'body.data'), contentType }
  }
  const encoding = body.encoding ?? 'base64'
  // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- IANA encoding name exposed in JSON Schema.
  if (encoding === 'utf-8') {
    return { content: body.data, contentType }
  }
  if (encoding === 'base64') {
    return { content: bytesOf(body.data, 'body.data'), contentType }
  }
  throw new RequestBuildError(`body.encoding must be 'base64' or 'utf-8'`)
}

/** Serialized request body paired with its optional `Content-Type` header. */
export interface EncodedBody {
  readonly content: BodyInit
  readonly contentType?: string
}

/**
 * Encodes `body` according to `plan` and returns its payload and `Content-Type`.
 * Multipart bodies omit `Content-Type` so `fetch` generates the boundary header.
 *
 * @throws {RequestBuildError} If `body` cannot be encoded for `plan.kind`.
 */
export function encodeBody(
  plan: BodyPlan,
  body: unknown,
  options?: SerializationOptions,
  endpoint: Endpoint = { method: 'post', path: '/' }
): EncodedBody {
  switch (plan.kind) {
    case 'json':
      return { content: JSON.stringify(body), contentType: plan.mediaType }
    case 'form':
      return {
        content: formBody(body, plan.encodings, options, endpoint),
        contentType: plan.mediaType
      }
    case 'multipart':
      return { content: multipartBody(body, plan.files, plan.partContentTypes) }
    case 'text':
      return { content: text(body), contentType: plan.mediaType }
    case 'binary':
      return { content: bytesOf(body, 'body'), contentType: plan.mediaType }
    case 'wildcard-text':
    case 'wildcard-binary':
    case 'wildcard-any':
      return encodeWildcardBody(plan, body)
  }
}
