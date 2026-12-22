import { isJSONRPCRequest, isJsonContentType, readRequestBody } from '@modelcontextprotocol/server'
import {
  RESOURCES_DIRECTORY_READ_METHOD,
  SKILLS_EXTENSION_ID,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD
} from '@modelcontextprotocol/server/ext/skills'
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Internal representation of parsed JSON objects.
type JsonRecord = { [key: string]: unknown }

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The SDK rejects batched initialize calls and emits one JSON response. */
export async function gateLegacySkillsCapability(response: Response): Promise<Response> {
  if (response.status !== 200 || !isJsonContentType(response.headers.get('content-type'))) {
    return response
  }
  const message: unknown = await response.json()
  if (isRecord(message) && isRecord(message.result)) {
    const { protocolVersion, capabilities } = message.result
    if (
      typeof protocolVersion === 'string' &&
      protocolVersion < '2025-11-25' &&
      isRecord(capabilities) &&
      isRecord(capabilities.extensions)
    ) {
      delete capabilities.extensions[SKILLS_EXTENSION_ID]
      if (Object.keys(capabilities.extensions).length === 0) {
        delete capabilities.extensions
      }
    }
  }
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return Response.json(message, { headers, statusText: response.statusText })
}

interface SkillsRequestInfo {
  readonly needsSkills: boolean
  readonly isInitialize: boolean
  readonly registerCustomListings: boolean
  readonly requiredIds: ReadonlySet<string | number>
  readonly customReadIndexes: ReadonlySet<number>
}

const requiredMethods = new Set<string>([
  SKILLS_LIST_METHOD,
  SKILLS_GET_METHOD,
  RESOURCES_DIRECTORY_READ_METHOD
])

/** Leave malformed or oversized requests untouched for the SDK's error response. */
// oxlint-disable-next-line quality/no-unknown-returns -- The SDK validates the original JSON envelope at dispatch.
export async function parseSkillsBody(request: Request): Promise<unknown> {
  try {
    const body = await readRequestBody(request.clone())
    if (!body.tooLarge) {
      return JSON.parse(body.text) as unknown
    }
  } catch {
    // The SDK owns HTTP errors.
  }
  return undefined
}

/** Inspect actual requests, not notifications or legacy Mcp-Method headers. */
export function inspectSkillsRequest(
  body: unknown,
  custom: (uri: string) => boolean
): SkillsRequestInfo {
  const items: ReadonlyArray<unknown> = Array.isArray(body) ? body : [body]
  const requiredIds = new Set<string | number>()
  const customReadIndexes = new Set<number>()
  let discover = false
  let registerCustomListings = false
  let isInitialize = false
  for (const [index, item] of items.entries()) {
    if (!isJSONRPCRequest(item)) {
      continue
    }
    const { method, id, params } = item
    if (method === 'initialize') {
      isInitialize = true
    }
    if (method === 'server/discover') {
      discover = true
    }
    if (method === 'resources/list' || method === 'resources/templates/list') {
      registerCustomListings = true
    }
    if (method === 'resources/read' && typeof params?.uri === 'string') {
      if (custom(params.uri)) {
        customReadIndexes.add(index)
      } else {
        requiredIds.add(id)
      }
    } else if (requiredMethods.has(method)) {
      requiredIds.add(id)
    }
  }
  return {
    needsSkills: discover || isInitialize || registerCustomListings || requiredIds.size > 0,
    requiredIds,
    customReadIndexes,
    isInitialize,
    registerCustomListings
  }
}
