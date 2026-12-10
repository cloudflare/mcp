import type { JSONObject } from '@modelcontextprotocol/server'
import { operation } from '../generated/forge-mcp/_/tool'
import type { Tool } from '../generated/forge-mcp/_/tool'
import { isAnalyticsSqlQueryTemplate } from '../analytics-sql'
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
 * - The Analytics SQL query tools are marked read-only and idempotent and
 *   list their output schema variants as `anyOf`.
 *
 * When that leaves no path parameter required, `path` itself is optional.
 * The tool's operation is kept, so calls build the same requests.
 */
export function cloudflareTool(tool: Tool): Tool {
  if (isAnalyticsSqlQueryTemplate(operation(tool).path)) {
    markAnalyticsSqlTool(tool)
  }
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

/**
 * Marks an Analytics SQL query tool read-only and idempotent and lists its output
 * variants as `anyOf`. It changes the generated tool in place: each generated tool
 * has its own `annotations` and `outputSchema` objects, and the response check
 * reads `operation(tool).responses`, which this leaves alone.
 */
function markAnalyticsSqlTool(tool: Tool): void {
  if (tool.annotations) {
    tool.annotations.readOnlyHint = true
    tool.annotations.idempotentHint = true
  }
  const schema = tool.outputSchema
  // Every generated query tool's schema is a root oneOf; leave any other shape alone.
  if (schema && Array.isArray(schema.oneOf)) {
    // The generated JSON variants overlap: a response with statistics also matches { data, rows }.
    // The root keeps $defs, so the variants' local references still resolve.
    schema.anyOf = schema.oneOf
    delete schema.oneOf
  }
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
