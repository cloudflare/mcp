import { normalize, upgrade } from '@scalar/openapi-parser'
import type { OperationObject as OperationObject31 } from '@scalar/openapi-types/3.1'
import type { OperationObject as OperationObject32 } from '@scalar/openapi-types/3.2'

/** Any valid JSON value. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | JsonObject

/** A JSON object with string keys. */
export interface JsonObject {
  [key: string]: JsonValue
}

/** Raw OpenAPI 3.1 or 3.2 operation object with `$ref` entries left unresolved. */
export type OperationObject = OperationObject31 | OperationObject32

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

export function isObject(value: JsonValue | undefined): value is JsonObject
export function isObject(value: unknown): value is JsonObject
export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrows a JSON value to a readonly array of JSON values (`Array.isArray` otherwise widens to `any[]`). */
export function isArray(value: JsonValue | undefined): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value)
}

/**
 * Parses and normalizes an OpenAPI or Swagger document from a JSON/YAML string
 * or object using `@scalar/openapi-parser`.
 *
 * Swagger 2.0 and OpenAPI 3.0 inputs are upgraded to 3.1 (leaving 3.2 as-is)
 * so all schemas use JSON Schema 2020-12. `$ref` links remain unresolved until
 * read through {@link References}, and the document is not schema-validated.
 *
 * Upgrading mutates object inputs in place to avoid cloning large documents;
 * pass a copy if you need to preserve the original.
 *
 * @param input - JSON/YAML string or parsed document object.
 * @throws If `input` is not a supported OpenAPI or Swagger document.
 */
// oxlint-disable-next-line quality/no-object-parameters -- A parsed document of any static type, read as JSON.
export function loadDocument(input: string | object): JsonObject {
  // Parses a string as JSON or YAML, and returns an object as-is.
  const parsed: unknown = normalize(input)
  if (!isObject(parsed)) {
    throw new Error('Not an OpenAPI document: expected a JSON or YAML object')
  }
  // `upgrade` preserves 3.2 documents even though its type signature says 3.1.
  const { specification } = upgrade(parsed)
  if (
    !isObject(specification) ||
    typeof specification.openapi !== 'string' ||
    !/^3\.[12]\.\d+(?:[-+].*)?$/.test(specification.openapi)
  ) {
    throw new Error('Not an OpenAPI document: no supported `openapi` or `swagger` version')
  }
  return specification
}

/** Decodes a single RFC 6901 JSON Pointer token from a URI fragment. */
function unescapeToken(token: string, ref: string): string {
  try {
    return decodeURIComponent(token).replaceAll('~1', '/').replaceAll('~0', '~')
  } catch (error) {
    throw new Error(`Can't resolve reference: ${ref}`, { cause: error })
  }
}

/** Resolves internal JSON Pointer `$ref` links within a single document. */
export class References {
  readonly #document: JsonObject

  constructor(document: JsonObject) {
    this.#document = document
  }

  /**
   * Looks up the value targeted by a local `$ref` (for example, `#/components/schemas/Pet`).
   *
   * @throws If `ref` is external, malformed, or does not exist in the document.
   */
  target(ref: string): JsonValue {
    if (!ref.startsWith('#')) {
      throw new Error(`Can't resolve external reference: ${ref.split('#', 1)[0]}`)
    }
    if (ref === '#') {
      return this.#document
    }
    if (!ref.startsWith('#/')) {
      throw new Error(`Can't resolve reference: ${ref}`)
    }
    let value: JsonValue = this.#document
    for (const token of ref.slice(2).split('/')) {
      const key = unescapeToken(token, ref)
      const next: JsonValue | undefined =
        isArray(value) && /^(?:0|[1-9]\d*)$/.test(key)
          ? value[Number(key)]
          : isObject(value) && Object.hasOwn(value, key)
            ? value[key]
            : undefined
      if (next === undefined) {
        throw new Error(`Can't resolve reference: ${ref}`)
      }
      value = next
    }
    return value
  }

  /**
   * Follows any chain of `$ref` objects starting at `value` and returns the
   * final target, or `value` itself if it is not a reference.
   *
   * @throws If any reference cannot be resolved or forms a cycle.
   */
  resolve(value: JsonValue | undefined): JsonValue | undefined {
    const seen = new Set<string>()
    let current = value
    while (isObject(current) && typeof current.$ref === 'string') {
      if (seen.has(current.$ref)) {
        throw new Error(`Reference cycle at ${current.$ref}`)
      }
      seen.add(current.$ref)
      current = this.target(current.$ref)
    }
    return current
  }

  /**
   * Resolves an OpenAPI 3.1 Reference Object (`Parameter`, `RequestBody`,
   * `Response`), preserving outermost `summary` and `description` sibling
   * overrides on the referencing object per OpenAPI 3.1.
   *
   * @throws If any reference cannot be resolved or forms a cycle.
   */
  resolveReferenceObject(value: JsonValue | undefined): JsonValue | undefined {
    const seen = new Set<string>()
    let current = value
    let summary: string | undefined
    let description: string | undefined
    while (isObject(current) && typeof current.$ref === 'string') {
      if (seen.has(current.$ref)) {
        throw new Error(`Reference cycle at ${current.$ref}`)
      }
      seen.add(current.$ref)
      if (summary === undefined && typeof current.summary === 'string') {
        summary = current.summary
      }
      if (description === undefined && typeof current.description === 'string') {
        description = current.description
      }
      current = this.target(current.$ref)
    }
    if (!isObject(current) || (summary === undefined && description === undefined)) {
      return current
    }
    return {
      ...current,
      ...(summary !== undefined && { summary }),
      ...(description !== undefined && { description })
    }
  }

  /**
   * Resolves a Path Item Object `$ref` chain. Non-conflicting sibling fields
   * are merged onto the resolved Path Item; conflicting sibling fields (present
   * in both the referencing object and the referenced target, whose behavior
   * OpenAPI 3.1 leaves undefined) throw an explicit error.
   *
   * @throws If any reference cannot be resolved, forms a cycle, or has conflicting siblings.
   */
  resolvePathItem(path: string, value: JsonValue | undefined): JsonValue | undefined {
    const seen = new Set<string>()
    const layers: Array<JsonObject> = []
    let current = value
    while (isObject(current) && typeof current.$ref === 'string') {
      if (seen.has(current.$ref)) {
        throw new Error(`Reference cycle at ${current.$ref}`)
      }
      seen.add(current.$ref)
      const { $ref: _ref, ...siblings } = current
      if (Object.keys(siblings).length > 0) {
        layers.push(siblings)
      }
      current = this.target(current.$ref)
    }
    if (!isObject(current) || layers.length === 0) {
      return current
    }
    const merged: JsonObject = { ...current }
    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index]
      if (!layer) {
        continue
      }
      for (const [key, entry] of Object.entries(layer)) {
        if (Object.hasOwn(merged, key)) {
          throw new Error(
            `Path ${JSON.stringify(path)} has a '$ref' with conflicting sibling field '${key}', which OpenAPI leaves undefined`
          )
        }
        merged[key] = entry
      }
    }
    return merged
  }
}
