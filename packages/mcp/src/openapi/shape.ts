// Kinds of value are bit sets, unioned with | and intersected with &.
/* oxlint-disable oxc/bad-bitwise-operator */
import { isArray, isObject } from './document.js'
import type { JsonObject, JsonValue } from './document.js'
import { isJson } from './media-type.js'
import type { ParameterLocation } from './operations.js'
import type { ConvertedSchema, SchemaConverter } from './schema.js'

// The kinds of value a schema can accept, as bits. An array or object is
// flat when its members are strings, numbers or booleans, and nested when
// one is an object, an array or null.
const NULL = 1
const PRIMITIVE = 2
const EMPTY_ARRAY = 4
const FLAT_ARRAY = 8
const NESTED_ARRAY = 16
const EMPTY_OBJECT = 32
const FLAT_OBJECT = 64
const NESTED_OBJECT = 128
const ARRAYS = EMPTY_ARRAY | FLAT_ARRAY | NESTED_ARRAY
const OBJECTS = EMPTY_OBJECT | FLAT_OBJECT | NESTED_OBJECT
const ANY = NULL | PRIMITIVE | ARRAYS | OBJECTS

/** Maximum depth {@link kindsOf} traverses through compositions and `$ref` chains before assuming `ANY`. */
const MAX_DEPTH = 8

/**
 * Set of value shapes allowed by a serialization format. `kinds` is a bitmask
 * used to skip wrapping schemas that already satisfy the format; `schema` is
 * the JSON Schema constraint applied when they do not.
 */
export interface Shape {
  readonly kinds: number
  readonly schema: JsonObject
}

const PRIMITIVE_TYPES = ['string', 'number', 'boolean']
const PRIMITIVE_SCHEMA = { type: PRIMITIVE_TYPES }

/** Cookie parameter with `explode: true`: `null` or a primitive (arrays and objects are unsupported). */
const SCALAR: Shape = {
  kinds: NULL | PRIMITIVE,
  schema: { type: ['null', ...PRIMITIVE_TYPES] }
}

/** Standard style-table values: `null`, a primitive, or a flat array/object (empty or non-empty). */
const FLAT: Shape = {
  kinds: NULL | PRIMITIVE | EMPTY_ARRAY | FLAT_ARRAY | EMPTY_OBJECT | FLAT_OBJECT,
  schema: {
    type: ['null', ...PRIMITIVE_TYPES, 'array', 'object'],
    items: PRIMITIVE_SCHEMA,
    additionalProperties: PRIMITIVE_SCHEMA
  }
}

/**
 * Path parameter with `simple` or `label` style: same as {@link FLAT}, but
 * disallows `null`, `[]`, and `{}` so the path segment cannot collapse to `''` or `.`.
 */
const FLAT_DEFINED: Shape = {
  kinds: PRIMITIVE | FLAT_ARRAY | FLAT_OBJECT,
  schema: {
    type: [...PRIMITIVE_TYPES, 'array', 'object'],
    minItems: 1,
    minProperties: 1,
    items: PRIMITIVE_SCHEMA,
    additionalProperties: PRIMITIVE_SCHEMA
  }
}

/** `spaceDelimited` and `pipeDelimited` styles: non-empty flat array or object. */
const DELIMITED: Shape = {
  kinds: FLAT_ARRAY | FLAT_OBJECT,
  schema: {
    type: ['array', 'object'],
    minItems: 1,
    minProperties: 1,
    items: PRIMITIVE_SCHEMA,
    additionalProperties: PRIMITIVE_SCHEMA
  }
}

/** `deepObject` style (strict OpenAPI): non-empty flat object. */
const DEEP_OBJECT: Shape = {
  kinds: FLAT_OBJECT,
  schema: { type: 'object', minProperties: 1, additionalProperties: PRIMITIVE_SCHEMA }
}

/** `deepObject` style (`brackets` opt-in): non-empty object allowing nested objects and arrays. */
const DEEP_OBJECT_BRACKETS: Shape = {
  kinds: FLAT_OBJECT | NESTED_OBJECT,
  schema: { type: 'object', minProperties: 1 }
}

/** Default URL-encoded form field (`formObjects: 'json'`): any value except an array containing nested arrays. */
const DEFAULT_CONTENT: Shape = {
  kinds: NULL | PRIMITIVE | EMPTY_ARRAY | FLAT_ARRAY | OBJECTS,
  schema: { items: { type: ['null', ...PRIMITIVE_TYPES, 'object'] } }
}

/** Default URL-encoded form field (`formObjects: 'form'`): primitives, `null`, flat arrays, or flat objects. */
const DEFAULT_CONTENT_FORM: Shape = {
  kinds: NULL | PRIMITIVE | EMPTY_ARRAY | FLAT_ARRAY | EMPTY_OBJECT | FLAT_OBJECT,
  schema: {
    type: ['null', ...PRIMITIVE_TYPES, 'array', 'object'],
    items: { type: ['null', ...PRIMITIVE_TYPES] },
    additionalProperties: PRIMITIVE_SCHEMA
  }
}

/** Non-JSON form field encoding: `null`, a primitive, or an array of them. */
const TEXT_CONTENT: Shape = {
  kinds: NULL | PRIMITIVE | EMPTY_ARRAY | FLAT_ARRAY,
  schema: {
    type: ['null', ...PRIMITIVE_TYPES, 'array'],
    items: { type: ['null', ...PRIMITIVE_TYPES] }
  }
}

/** Returns the allowed value shape for an OpenAPI parameter `style`, `location`, and `explode` setting. */
export function styleShape(
  location: ParameterLocation,
  style: string,
  explode: boolean,
  deepObject: 'strict' | 'brackets' = 'strict'
): Shape {
  switch (style) {
    case 'deepObject':
      return deepObject === 'brackets' ? DEEP_OBJECT_BRACKETS : DEEP_OBJECT
    case 'spaceDelimited':
    case 'pipeDelimited':
      return DELIMITED
    case 'simple':
    case 'label':
      return location === 'path' ? FLAT_DEFINED : FLAT
    default:
      // `form` and `matrix`; cookie `form` with `explode: true` only allows primitives and `null`.
      return location === 'cookie' && explode ? SCALAR : FLAT
  }
}

/** Returns the allowed value shape for a form field's `contentType` list, or `undefined` if JSON is allowed. */
export function contentShape(
  contentType: string | undefined,
  formObjects: 'json' | 'form' = 'json'
): Shape | undefined {
  if (contentType === undefined) {
    return formObjects === 'form' ? DEFAULT_CONTENT_FORM : DEFAULT_CONTENT
  }
  return contentType.split(',').some(isJson) ? undefined : TEXT_CONTENT
}

function valueKinds(value: JsonValue | undefined): number {
  if (value === null) {
    return NULL
  }
  if (isArray(value) || isObject(value)) {
    const members = Object.values(value)
    const [empty, flat, nested] = isArray(value)
      ? [EMPTY_ARRAY, FLAT_ARRAY, NESTED_ARRAY]
      : [EMPTY_OBJECT, FLAT_OBJECT, NESTED_OBJECT]
    if (members.length === 0) {
      return empty
    }
    for (const member of members) {
      if (member === null || typeof member === 'object') {
        return nested
      }
    }
    return flat
  }
  return PRIMITIVE
}

function typeKinds(type: JsonValue): number {
  let kinds = 0
  for (const name of isArray(type) ? type : [type]) {
    if (name === 'null') {
      kinds |= NULL
    } else if (name === 'array') {
      kinds |= ARRAYS
    } else if (name === 'object') {
      kinds |= OBJECTS
    } else if (typeof name === 'string') {
      kinds |= PRIMITIVE
    } else {
      return ANY
    }
  }
  return kinds
}

/** Maps allowed member kinds into the corresponding `flat` and `nested` container bits. */
function membersKinds(members: number, flat: number, nested: number): number {
  return (members & PRIMITIVE ? flat : 0) | (members & ~PRIMITIVE ? nested : 0)
}

/** Computes which array value kinds (`EMPTY_ARRAY`, `FLAT_ARRAY`, `NESTED_ARRAY`) `schema` can accept. */
function arrayKinds(converter: SchemaConverter, schema: JsonObject, depth: number): number {
  let items = schema.items === undefined ? ANY : kindsOf(converter, schema.items, depth + 1, false)
  if (isArray(schema.prefixItems)) {
    for (const item of schema.prefixItems) {
      items |= kindsOf(converter, item, depth + 1, false)
    }
  }
  const minItems = typeof schema.minItems === 'number' ? schema.minItems : 0
  const maxItems = typeof schema.maxItems === 'number' ? schema.maxItems : Infinity
  return (
    (minItems < 1 ? EMPTY_ARRAY : 0) |
    (maxItems >= 1 ? membersKinds(items, FLAT_ARRAY, NESTED_ARRAY) : 0)
  )
}

/** Computes which object value kinds (`EMPTY_OBJECT`, `FLAT_OBJECT`, `NESTED_OBJECT`) `schema` can accept. */
function objectKinds(converter: SchemaConverter, schema: JsonObject, depth: number): number {
  let values =
    schema.additionalProperties === undefined
      ? ANY
      : kindsOf(converter, schema.additionalProperties, depth + 1, false)
  for (const key of ['properties', 'patternProperties']) {
    const map = schema[key]
    if (isObject(map)) {
      for (const value of Object.values(map)) {
        values |= kindsOf(converter, value, depth + 1, false)
      }
    }
  }
  const required = isArray(schema.required) && schema.required.length > 0
  const minProperties = typeof schema.minProperties === 'number' ? schema.minProperties : 0
  return (
    (!required && minProperties < 1 ? EMPTY_OBJECT : 0) |
    membersKinds(values, FLAT_OBJECT, NESTED_OBJECT)
  )
}

/**
 * Over-approximates the bitmask of value kinds a converted schema can accept
 * (inspecting `type`, `const`, `enum`, compositions, and member keywords).
 * When `members` is `false`, nested array/object members are skipped.
 */
function kindsOf(
  converter: SchemaConverter,
  value: JsonValue | undefined,
  depth = 0,
  members = true
): number {
  const schema = converter.resolved(value)
  if (schema === false) {
    return 0
  }
  if (!isObject(schema) || depth > MAX_DEPTH) {
    return ANY
  }
  let kinds = members
    ? NULL |
      PRIMITIVE |
      arrayKinds(converter, schema, depth) |
      objectKinds(converter, schema, depth)
    : ANY
  if (schema.type !== undefined) {
    kinds &= typeKinds(schema.type)
  }
  if ('const' in schema) {
    kinds &= valueKinds(schema.const)
  }
  if (isArray(schema.enum)) {
    let allowed = 0
    for (const item of schema.enum) {
      allowed |= valueKinds(item)
    }
    kinds &= allowed
  }
  for (const key of ['anyOf', 'oneOf']) {
    const branches = schema[key]
    if (isArray(branches)) {
      let allowed = 0
      for (const branch of branches) {
        allowed |= kindsOf(converter, branch, depth + 1, members)
      }
      kinds &= allowed
    }
  }
  if (isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      kinds &= kindsOf(converter, branch, depth + 1, members)
    }
  }
  return kinds
}

/** Returns `true` if `schema` accepts only JSON objects (including via `allOf`/`anyOf`/`oneOf`). */
export function isObjectOnlySchema(converter: SchemaConverter, schema: ConvertedSchema): boolean {
  const kinds = kindsOf(converter, schema)
  return kinds !== 0 && (kinds & ~OBJECTS) === 0
}

/** Returns `true` if `schema` can accept at least one JSON object. */
export function acceptsObjects(converter: SchemaConverter, schema: ConvertedSchema): boolean {
  return (kindsOf(converter, schema) & OBJECTS) !== 0
}

/** Returns `true` if `schema` can accept a string value. */
export function acceptsStrings(converter: SchemaConverter, schema: ConvertedSchema): boolean {
  const resolved = converter.resolved(schema)
  if (resolved === false) {
    return false
  }
  if (!isObject(resolved)) {
    return true
  }
  if (resolved.type !== undefined) {
    const types = isArray(resolved.type) ? resolved.type : [resolved.type]
    if (!types.includes('string')) {
      return false
    }
  }
  if ('const' in resolved && typeof resolved.const !== 'string') {
    return false
  }
  if (isArray(resolved.enum) && !resolved.enum.some((item) => typeof item === 'string')) {
    return false
  }
  return (kindsOf(converter, schema) & PRIMITIVE) !== 0
}

/** Wraps `schema` in an `allOf` with `shape.schema` if `schema` allows values outside `shape`. */
export function constrain(
  converter: SchemaConverter,
  schema: ConvertedSchema,
  shape: Shape | undefined
): ConvertedSchema {
  if (!shape || (kindsOf(converter, schema) & ~shape.kinds) === 0) {
    return schema
  }
  return { allOf: [schema, shape.schema] }
}

/**
 * Restricts a URL-encoded form body schema so it only accepts objects whose
 * properties match their encoding shapes (`shapes` for fields with explicit
 * `encoding` entries, and the default form content shape for all other fields).
 * Returns `schema` unchanged if it already satisfies these constraints.
 */
export function constrainForm(
  converter: SchemaConverter,
  schema: ConvertedSchema,
  shapes: ReadonlyMap<string, Shape | undefined>,
  formObjects: 'json' | 'form' = 'json'
): ConvertedSchema {
  const defaultShape = formObjects === 'form' ? DEFAULT_CONTENT_FORM : DEFAULT_CONTENT
  const resolved = converter.resolved(schema)
  const declared = isObject(resolved) && isObject(resolved.properties) ? resolved.properties : {}
  const additional =
    isObject(resolved) && resolved.additionalProperties !== undefined
      ? resolved.additionalProperties
      : true
  const properties: JsonObject = {}
  let restricted = (kindsOf(converter, schema) & ~OBJECTS) !== 0
  for (const [name, shape] of shapes) {
    const property = Object.hasOwn(declared, name) ? declared[name] : additional
    if (shape && (kindsOf(converter, property) & ~shape.kinds) !== 0) {
      properties[name] = shape.schema
      restricted = true
    } else {
      properties[name] = true
    }
  }
  let rest =
    isObject(resolved) && isObject(resolved.patternProperties)
      ? ANY
      : kindsOf(converter, additional)
  for (const [name, property] of Object.entries(declared)) {
    if (!shapes.has(name)) {
      rest |= kindsOf(converter, property)
    }
  }
  const restRestricted = (rest & ~defaultShape.kinds) !== 0
  if (!restricted && !restRestricted) {
    return schema
  }
  return {
    allOf: [
      schema,
      {
        type: 'object',
        ...(shapes.size > 0 && { properties }),
        ...(restRestricted && { additionalProperties: defaultShape.schema })
      }
    ]
  }
}
