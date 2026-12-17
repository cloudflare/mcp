import { isArray, isObject } from './document.js'
import type { JsonObject, JsonValue, References } from './document.js'

/**
 * Schema direction: `input` handles `readOnly` properties for tool arguments,
 * while `output` handles `writeOnly` properties for responses.
 */
export type SchemaDirection = 'input' | 'output'

/** How `readOnly` (on inputs) and `writeOnly` (on outputs) properties are handled. */
export type SchemaDirectionMode = 'strip' | 'keep'

/** JSON Schema keywords whose value is a single subschema. */
const SINGLE = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'contentSchema'
])

/** JSON Schema keywords whose value is an array of subschemas. */
const LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])

/** JSON Schema keywords whose value is a map of property names to subschemas. */
const MAPS = new Set(['properties', 'patternProperties', 'dependentSchemas'])

/** OpenAPI-only or meta keywords that do not affect JSON Schema validation semantics. */
const DROPPED = new Set(['discriminator', 'xml', 'externalDocs', '$schema', '$defs', 'definitions'])

/**
 * JSON Schema / OpenAPI keywords that affect validation or reference resolution
 * and cannot be silently ignored.
 */
const UNSUPPORTED = new Set(['$id', '$anchor', '$dynamicRef', '$dynamicAnchor', 'nullable'])

/** Annotation keywords that can safely be overlaid when inlining `$ref` siblings. */
const ANNOTATIONS = new Set([
  'title',
  'description',
  'default',
  'deprecated',
  'examples',
  '$comment'
])

/** Returns `true` if `pattern` compiles as a JavaScript Unicode (`u`) regular expression. */
function isValidPattern(pattern: string): boolean {
  try {
    new RegExp(pattern, 'u')
    return true
  } catch {
    return false
  }
}

/** Converted JSON Schema (boolean or object with local `#/$defs/` references). */
export type ConvertedSchema = boolean | JsonObject

/** Prefix for local definition references inside a tool's `$defs`. */
const DEFS = '#/$defs/'

/** Collects all `#/$defs/<name>` definition names referenced anywhere within `value`. */
function collectUses(value: JsonValue, uses: Set<string>): void {
  if (isArray(value)) {
    for (const item of value) {
      collectUses(item, uses)
    }
    return
  }
  if (!isObject(value)) {
    return
  }
  if (typeof value.$ref === 'string' && value.$ref.startsWith(DEFS)) {
    uses.add(value.$ref.slice(DEFS.length))
  }
  for (const child of Object.values(value)) {
    collectUses(child, uses)
  }
}

/** Derives a safe `$defs` key from a `$ref` (the component schema name, or a sanitized pointer). */
function baseName(ref: string): string {
  const component = /^#\/components\/schemas\/([^/]+)$/.exec(ref)?.[1]
  const name = component
    ? decodeURIComponent(component).replaceAll('~1', '/').replaceAll('~0', '~')
    : ref
  return name.replaceAll(/[^A-Za-z0-9_.-]+/g, '_').replaceAll(/^_+|_+$/g, '') || 'schema'
}

/** Combines a resolved `$ref` target with its sibling keywords without clobbering validation keywords. */
function combineWithSiblings(
  target: JsonValue | undefined,
  siblings: JsonObject
): JsonValue | undefined {
  if (target === false) {
    return false
  }
  if (target === true) {
    return siblings
  }
  if (!isObject(target)) {
    return target
  }
  for (const key of Object.keys(siblings)) {
    if (!ANNOTATIONS.has(key)) {
      return { allOf: [target, siblings] }
    }
  }
  return { ...target, ...siblings }
}

/** Cached converted schema for a `$ref`, along with the definitions it directly references. */
interface Definition {
  schema: ConvertedSchema
  /** Definition names directly referenced by this schema. */
  readonly uses: Set<string>
}

/**
 * Shared cache of converted `$ref` schemas for one OpenAPI document.
 *
 * Each referenced schema is converted lazily once per direction (`input` or
 * `output`) and assigned a stable `#/$defs/<name>` key. Tools include only the
 * transitive closure of definitions they actually use, supporting recursive
 * schemas.
 */
export class SchemaLibrary {
  readonly #references: References
  readonly #mode: SchemaDirectionMode
  readonly #stripExamples: boolean
  /** Maps original `$ref` pointers to their assigned `$defs` key. */
  readonly #names = new Map<string, string>()
  readonly #taken = new Set<string>()
  readonly #definitions: Record<SchemaDirection, Map<string, Definition>> = {
    input: new Map(),
    output: new Map()
  }

  constructor(references: References, mode: SchemaDirectionMode = 'strip', stripExamples = false) {
    this.#references = references
    this.#mode = mode
    this.#stripExamples = stripExamples
  }

  /** Creates a converter for a single tool schema in the given direction. */
  converter(direction: SchemaDirection): SchemaConverter {
    return new SchemaConverter(
      this,
      this.#references,
      direction,
      this.#mode,
      new Set(),
      this.#stripExamples
    )
  }

  /** Looks up a converted definition by direction and `$defs` key. */
  schemaOf(direction: SchemaDirection, name: string): ConvertedSchema | undefined {
    return this.#definitions[direction].get(name)?.schema
  }

  /** Builds a `$defs` object containing `uses` and all definitions they transitively reference. */
  closure(direction: SchemaDirection, uses: ReadonlySet<string>): JsonObject | undefined {
    if (uses.size === 0) {
      return undefined
    }
    const definitions = this.#definitions[direction]
    const defs: JsonObject = {}
    const pending = [...uses]
    for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
      const definition = definitions.get(name)
      if (!definition || Object.hasOwn(defs, name)) {
        continue
      }
      defs[name] = definition.schema
      for (const used of definition.uses) {
        pending.push(used)
      }
    }
    return defs
  }

  /**
   * Registers and converts `ref` on first use, returning its `$defs` key.
   * Inserts a placeholder before converting so recursive references resolve to
   * the same key without looping.
   *
   * @throws If `ref` cannot be resolved or contains unsupported schema constructs.
   */
  define(direction: SchemaDirection, ref: string): string {
    const existing = this.#names.get(ref)
    const definitions = this.#definitions[direction]
    if (existing !== undefined && definitions.has(existing)) {
      return existing
    }
    const target = this.#references.target(ref)
    const name = this.#nameOf(ref)
    const definition: Definition = { schema: {}, uses: new Set() }
    definitions.set(name, definition)
    definition.schema = new SchemaConverter(
      this,
      this.#references,
      direction,
      this.#mode,
      definition.uses,
      this.#stripExamples
    ).convert(target)
    return name
  }

  #nameOf(ref: string): string {
    let name = this.#names.get(ref)
    if (name === undefined) {
      const base = baseName(ref)
      name = base
      for (let suffix = 2; this.#taken.has(name); suffix++) {
        name = `${base}_${suffix}`
      }
      this.#names.set(ref, name)
      this.#taken.add(name)
    }
    return name
  }
}

/**
 * Converts OpenAPI schemas for one tool into standard JSON Schema 2020-12.
 * Rewrites `$ref` pointers to `#/$defs/<name>` entries backed by {@link SchemaLibrary}
 * and tracks referenced definitions so {@link SchemaConverter.defs} can emit them.
 */
export class SchemaConverter {
  readonly #library: SchemaLibrary
  readonly #references: References
  readonly #direction: SchemaDirection
  readonly #mode: SchemaDirectionMode
  /** Definition names directly referenced during conversion. */
  readonly #uses: Set<string>
  readonly #stripExamples: boolean

  constructor(
    library: SchemaLibrary,
    references: References,
    direction: SchemaDirection,
    mode: SchemaDirectionMode = 'strip',
    uses = new Set<string>(),
    stripExamples = false
  ) {
    this.#library = library
    this.#references = references
    this.#direction = direction
    this.#mode = mode
    this.#uses = uses
    this.#stripExamples = stripExamples
  }

  /** Converts a raw OpenAPI schema into JSON Schema (`undefined` becomes `{}`). */
  convert(schema: JsonValue | undefined): ConvertedSchema {
    if (typeof schema === 'boolean') {
      return schema
    }
    if (!isObject(schema)) {
      return {}
    }
    if (typeof schema.$ref !== 'string') {
      return this.#body(schema)
    }
    const name = this.#library.define(this.#direction, schema.$ref)
    this.#uses.add(name)
    // OpenAPI 3.1 allows sibling keywords (such as `description`) alongside `$ref`.
    const { $ref: _ref, ...siblings } = schema
    return { $ref: DEFS + name, ...this.#body(siblings, schema.$ref) }
  }

  /** Returns the `$defs` map for all definitions used by schemas converted with this instance. */
  defs(): JsonObject | undefined {
    return this.#library.closure(this.#direction, this.#uses)
  }

  /** Returns the `$defs` map for all definitions reachable from `root`. */
  defsFor(root: JsonValue): JsonObject | undefined {
    const uses = new Set<string>()
    collectUses(root, uses)
    return this.#library.closure(this.#direction, uses)
  }

  /**
   * Follows any chain of `#/$defs/` references on a converted schema and
   * combines sibling keywords (preserving conjunctive semantics via `allOf`
   * when validation keywords overlap).
   */
  resolved(converted: JsonValue | undefined): JsonValue | undefined {
    const seen = new Set<string>()
    let current = converted
    const siblingLayers: Array<JsonObject> = []
    while (isObject(current) && typeof current.$ref === 'string' && current.$ref.startsWith(DEFS)) {
      const name = current.$ref.slice(DEFS.length)
      if (seen.has(name)) {
        break
      }
      seen.add(name)
      const { $ref: _ref, ...rest } = current
      if (Object.keys(rest).length > 0) {
        siblingLayers.push(rest)
      }
      current = this.#library.schemaOf(this.#direction, name)
    }
    for (let index = siblingLayers.length - 1; index >= 0; index--) {
      const layer = siblingLayers[index]
      if (layer) {
        current = combineWithSiblings(current, layer)
      }
    }
    return current
  }

  /**
   * Returns `true` if `schema` (directly, via `$ref`, or via `allOf`) is
   * `readOnly` on input or `writeOnly` on output, respecting explicit `false`
   * overrides on outer schemas.
   */
  #isHidden(schema: JsonValue, seen = new Set<JsonValue>()): boolean {
    if (this.#mode === 'keep' || !isObject(schema) || seen.has(schema)) {
      return false
    }
    seen.add(schema)
    const keyword = this.#direction === 'input' ? 'readOnly' : 'writeOnly'
    if (typeof schema[keyword] === 'boolean') {
      return schema[keyword]
    }
    if (typeof schema.$ref === 'string') {
      if (this.#isHidden(this.#references.target(schema.$ref), seen)) {
        return true
      }
    }
    if (isArray(schema.allOf)) {
      for (const branch of schema.allOf) {
        if (this.#isHidden(branch, seen)) {
          return true
        }
      }
    }
    return false
  }

  /** Inspects `allOf` branches (following `$ref`s) to find hidden/kept properties and branch `required` sets. */
  #inspectAllOf(branches: ReadonlyArray<JsonValue>, seen = new Set<JsonValue>()) {
    const hidden = new Set<string>()
    const kept = new Set<string>()
    const required = new Set<string>()
    const visit = (raw: JsonValue | undefined): void => {
      if (raw === undefined || seen.has(raw)) {
        return
      }
      seen.add(raw)
      if (!isObject(raw)) {
        return
      }
      if (typeof raw.$ref === 'string') {
        visit(this.#references.target(raw.$ref))
      }
      const localHidden = new Set<string>()
      if (isObject(raw.properties)) {
        for (const [name, prop] of Object.entries(raw.properties)) {
          if (this.#isHidden(prop)) {
            hidden.add(name)
            localHidden.add(name)
          } else {
            kept.add(name)
          }
        }
      }
      if (isArray(raw.required)) {
        for (const name of raw.required) {
          if (typeof name === 'string' && !localHidden.has(name)) {
            required.add(name)
          }
        }
      }
      if (isArray(raw.allOf)) {
        for (const sub of raw.allOf) {
          visit(sub)
        }
      }
    }
    for (const branch of branches) {
      visit(branch)
    }
    return { hidden, kept, required }
  }

  #body(schema: JsonObject, siblingRef?: string): JsonObject {
    const out: JsonObject = {}
    for (const [key, value] of Object.entries(schema)) {
      if (UNSUPPORTED.has(key)) {
        if (key === 'nullable') {
          throw new Error(
            "Unsupported OpenAPI 3.0 keyword 'nullable' in schema: use JSON Schema 2020-12 type arrays or anyOf with { type: 'null' }"
          )
        }
        throw new Error(`Unsupported JSON Schema keyword '${key}'`)
      }
      if (DROPPED.has(key) || key.startsWith('x-')) {
        continue
      }
      if (this.#stripExamples && (key === 'example' || key === 'examples' || key === '$comment')) {
        continue
      }
      if (SINGLE.has(key)) {
        out[key] = this.convert(value)
      } else if (LISTS.has(key) && isArray(value)) {
        const items: Array<ConvertedSchema> = []
        for (const item of value) {
          items.push(this.convert(item))
        }
        out[key] = items
      } else if (MAPS.has(key) && isObject(value)) {
        out[key] = this.#map(key, value)
      } else if (key === 'enum' && isArray(value) && value.length === 0) {
        throw new Error("Invalid JSON Schema: 'enum' must contain at least one value")
      } else if (key === 'pattern' && typeof value === 'string' && !isValidPattern(value)) {
        throw new Error(
          `Invalid JSON Schema regex pattern ${JSON.stringify(value)} (fails JavaScript RegExp compilation with 'u' flag)`
        )
      } else {
        out[key] = value
      }
    }

    const inheritedBranches: Array<JsonValue> = []
    if (this.#mode === 'strip') {
      if (siblingRef !== undefined) {
        inheritedBranches.push(this.#references.target(siblingRef))
      }
      if (isArray(schema.allOf)) {
        inheritedBranches.push(...schema.allOf)
      }
    }
    const inheritedInfo =
      inheritedBranches.length > 0 ? this.#inspectAllOf(inheritedBranches) : undefined

    if (this.#mode === 'strip' && isArray(schema.required)) {
      const keptLocal = isObject(out.properties) ? out.properties : {}
      const declaredLocal = isObject(schema.properties) ? schema.properties : {}
      const required: Array<string> = []
      for (const name of schema.required) {
        if (typeof name !== 'string') {
          continue
        }
        if (Object.hasOwn(declaredLocal, name)) {
          if (Object.hasOwn(keptLocal, name)) {
            required.push(name)
          }
          continue
        }
        // Not declared locally: drop if hidden in a referenced target or allOf branch and not kept in any branch.
        if (inheritedInfo?.hidden.has(name) && !inheritedInfo.kept.has(name)) {
          continue
        }
        required.push(name)
      }
      if (required.length > 0) {
        out.required = required
      } else {
        delete out.required
      }
    }

    if (inheritedInfo) {
      const keptLocal = isObject(out.properties) ? out.properties : {}
      const declaredLocal = isObject(schema.properties) ? schema.properties : {}
      const keyword = this.#direction === 'input' ? 'readOnly' : 'writeOnly'
      for (const name of inheritedInfo.required) {
        const hiddenLocally = Object.hasOwn(declaredLocal, name) && !Object.hasOwn(keptLocal, name)
        if (
          (hiddenLocally || (inheritedInfo.hidden.has(name) && !inheritedInfo.kept.has(name))) &&
          !Object.hasOwn(keptLocal, name)
        ) {
          throw new Error(
            `Conflicting 'required' and '${keyword}' for property '${name}' across allOf branches`
          )
        }
      }
    }

    return out
  }

  #map(key: string, value: JsonObject): JsonObject {
    const out: JsonObject = {}
    for (const [name, schema] of Object.entries(value)) {
      if (key === 'patternProperties' && !isValidPattern(name)) {
        throw new Error(
          `Invalid JSON Schema patternProperties regex ${JSON.stringify(name)} (fails JavaScript RegExp compilation with 'u' flag)`
        )
      }
      if (key === 'properties' && this.#isHidden(schema)) {
        continue
      }
      out[name] = this.convert(schema)
    }
    return out
  }
}
