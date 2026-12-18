import type { JSONObject } from '@modelcontextprotocol/server'
import { WORKERS_ASSET_UPLOAD_TOOL } from '../asset-upload-token'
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
 * When that leaves no path parameter required, `path` itself is optional.
 * The tool's operation is kept, so calls build the same requests.
 *
 * The tool that uploads Workers assets also takes `upload_token`: the endpoint
 * accepts only the upload JWT as its bearer, never the session's token.
 */
export function cloudflareTool(tool: Tool): Tool {
  return takesUploadToken({ method: operation(tool).method, template: operation(tool).path })
    ? withUploadToken(accountPolicy(tool))
    : accountPolicy(tool)
}

/** Whether a request is the Workers asset upload, whose bearer is the upload JWT. */
export function takesUploadToken({
  method,
  template
}: {
  method: string
  template: string
}): boolean {
  return (
    method === WORKERS_ASSET_UPLOAD_TOOL.method && template === WORKERS_ASSET_UPLOAD_TOOL.template
  )
}

/**
 * `tool` with the `upload_token` argument, which {@link takesUploadToken} calls send as the bearer.
 * It stays optional here: the call is planned against this schema without the token, and
 * `callGeneratedTool` refuses a missing one with its own message.
 */
function withUploadToken(tool: Tool): Tool {
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        [WORKERS_ASSET_UPLOAD_TOOL.argument]: {
          type: 'string',
          description:
            'The upload JWT from workers_assets_upload_createSession (`result.jwt`). It is sent as the bearer instead of the session token, which this endpoint refuses.'
        }
      }
    }
  }
}

function accountPolicy(tool: Tool): Tool {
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
