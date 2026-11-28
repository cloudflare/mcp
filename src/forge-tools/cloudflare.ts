import type { JSONObject } from '@modelcontextprotocol/server'
import { operation } from '../generated/forge-mcp/_/tool'
import type { Tool } from '../generated/forge-mcp/_/tool'
import {
  ACCOUNT_OR_ZONE_ID_DESCRIPTION,
  FORGE_ACCOUNT_ID_DESCRIPTION,
  PERMISSIONS_EXTENSION
} from './policy'

/** The account path parameters the server can fill in, with their descriptions. */
// oxlint-disable-next-line quality/no-known-value-widening -- The table is indexed by generated path parameter names.
const OPTIONAL_PATH_PARAMS: Readonly<Record<string, string>> = {
  account_id: FORGE_ACCOUNT_ID_DESCRIPTION,
  account_or_zone_id: ACCOUNT_OR_ZONE_ID_DESCRIPTION
}

/**
 * The Cloudflare policy on top of a generated tool:
 *
 * - `path.account_id` is optional with one description, so tool lists don't
 *   depend on the session; the server fills it in when the session has one
 *   account.
 * - Forge merges methods that exist under both accounts and zones into
 *   `/{account_or_zone}/{account_or_zone_id}/…`. The document gives
 *   `account_or_zone` its two values (cloudflare/forge#59);
 *   `path.account_or_zone_id` is optional here like `path.account_id`, since
 *   the server fills in the session's account for `accounts`.
 *
 * - `oneOf` branches that differ only in their annotations collapse into one
 *   branch. The spec gives some parameters, such as an Access application's
 *   `app_id`, a union of an identifier and a UUID that are both plain strings.
 *   Any string matches both branches, so a client that validates the schema
 *   rejects every value ("matches exactly one subschema (2 matches)").
 *
 * When that leaves no path parameter required, `path` itself is optional.
 * The tool's operation is kept, so calls build the same requests.
 */
export function cloudflareTool(tool: Tool): Tool {
  const collapsed = collapseIdenticalOneOf(tool.inputSchema)
  return accountPathPolicy(
    collapsed === tool.inputSchema || !isObject(collapsed)
      ? tool
      : { ...tool, inputSchema: { ...collapsed, type: 'object' } }
  )
}

/** Schema keywords that describe a value without constraining it. */
const ANNOTATIONS = new Set(['description', 'title', 'example', 'examples'])

/** A JSON object, not an array or `null`. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A schema node holds arbitrary JSON Schema keywords.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The constraints of `schema`, without its annotations, as a comparable string. */
function constraintsOf(schema: unknown): string {
  if (!isObject(schema)) {
    return JSON.stringify(schema)
  }
  const constraints = Object.entries(schema)
    .filter(([key]) => !ANNOTATIONS.has(key))
    .sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify(constraints)
}

/** `branches` with those that only differ in their annotations joined into one. */
function joinBranches(branches: Array<unknown>): Array<unknown> {
  const groups = new Map<string, Array<unknown>>()
  for (const branch of branches) {
    const key = constraintsOf(branch)
    groups.set(key, [...(groups.get(key) ?? []), branch])
  }
  return [...groups.values()].map((group) => {
    const [first] = group
    const descriptions = new Set<string>()
    for (const branch of group) {
      const description = isObject(branch) ? branch.description : undefined
      if (typeof description === 'string') {
        descriptions.add(description)
      }
    }
    return isObject(first) && descriptions.size > 0
      ? { ...first, description: [...descriptions].join(' / ') }
      : first
  })
}

/**
 * `value` with every `oneOf` collapsed whose branches differ only in their
 * annotations: the branches' descriptions join into one, and a `oneOf` left
 * with one branch is replaced by that branch. A `value` with no such `oneOf`
 * is returned as is.
 */
// oxlint-disable-next-line quality/no-unknown-returns -- The walker returns a schema node of any JSON shape.
function collapseIdenticalOneOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(collapseIdenticalOneOf)
    return items.some((item, index) => item !== value[index]) ? items : value
  }
  if (!isObject(value)) {
    return value
  }

  let changed = false
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A schema node holds arbitrary JSON Schema keywords.
  const schema: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    const collapsed = collapseIdenticalOneOf(child)
    changed ||= collapsed !== child
    schema[key] = collapsed
  }

  const { oneOf, ...rest } = schema
  if (Array.isArray(oneOf)) {
    const branches = joinBranches(oneOf)
    if (branches.length < oneOf.length) {
      const [only] = branches
      // oxlint-disable-next-line quality/no-known-value-widening -- The branch is an element of a schema array, typed by the guard.
      return branches.length === 1 && isObject(only)
        ? { ...only, ...rest }
        : { ...rest, oneOf: branches }
    }
  }
  return changed ? schema : value
}

/** The account path parameters of `tool` made optional; see {@link cloudflareTool}. */
function accountPathPolicy(tool: Tool): Tool {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Forge emits this shape for the generated path schema.
  const path = tool.inputSchema.properties?.path as PathSchema | undefined
  const params = path?.properties
  if (!path || !params || !Object.keys(params).some((key) => key in OPTIONAL_PATH_PARAMS)) {
    return tool
  }

  const changed: JSONObject = { ...params }
  for (const [key, description] of Object.entries(OPTIONAL_PATH_PARAMS)) {
    if (key in changed) {
      changed[key] = { type: 'string', description }
    }
  }
  const pathRequired = (path.required ?? []).filter((key) => !(key in OPTIONAL_PATH_PARAMS))
  const { required: _pathRequired, ...pathRest } = path
  const pathSchema: JSONObject = {
    ...pathRest,
    properties: changed,
    ...(pathRequired.length > 0 && { required: pathRequired })
  }

  const required = (tool.inputSchema.required ?? []).filter(
    (key) => key !== 'path' || pathRequired.length > 0
  )
  const { required: _required, ...schema } = tool.inputSchema
  const inputSchema: Tool['inputSchema'] = {
    ...schema,
    properties: { ...tool.inputSchema.properties, path: pathSchema },
    ...(required.length > 0 && { required })
  }
  return { ...tool, inputSchema }
}

/** The `path` argument of a generated tool: an object of its path parameters. */
type PathSchema = JSONObject & { properties?: JSONObject; required?: Array<string> }

/** The API token permissions `tool` accepts, if its method lists them. */
export function permissionsOf(tool: Tool): Array<string> | undefined {
  const value = operation(tool).extensions?.[PERMISSIONS_EXTENSION]
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every((item): item is string => typeof item === 'string') &&
    value.every((item) => item.length > 0)
    ? value
    : undefined
}
