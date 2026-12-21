// Header mismatches must answer the HTTP request directly with a 400 Response, not a JSON-RPC error.
/* oxlint-disable typescript/only-throw-error */
import type { EventFields } from './event.js'
import {
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode
} from '@modelcontextprotocol/server'
import type { RequestId, ServerContext } from '@modelcontextprotocol/server'
import { decodeBase64, encodeBase64 } from '../../openapi/bytes.js'
import type { JsonSchema } from '../../schema.js'
import { EventErrorCode } from './runtime.js'

/** Minimum MCP protocol revision that supports `io.modelcontextprotocol/events`. */
export const MIN_EVENTS_PROTOCOL_VERSION = '2026-07-28'

const PROTOCOL_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const BASE64_SENTINEL_PREFIX = '=?base64?'
const BASE64_SENTINEL_SUFFIX = '?='
const BASE64_CHARS = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const CANONICAL_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const MCP_PARAM_PREFIX = 'Mcp-Param-'

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export interface XMcpHeaderDeclaration {
  readonly path: ReadonlyArray<string>
  readonly headerName: string
  readonly type: string | undefined
}

function isObject(value: unknown): value is EventFields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strips RFC 9110 optional whitespace (SP / HTAB) around a header value. */
function stripHttpOws(value: string): string {
  let start = 0
  while (
    start < value.length &&
    (value.codePointAt(start) === 32 || value.codePointAt(start) === 9)
  ) {
    start += 1
  }
  let end = value.length
  while (end > start && (value.codePointAt(end - 1) === 32 || value.codePointAt(end - 1) === 9)) {
    end -= 1
  }
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

/**
 * Decodes an `Mcp-Name` or `Mcp-Param-*` header value, unwrapping the SEP-2243
 * `=?base64?...?=` sentinel when present. Returns `undefined` if a sentinel is
 * malformed or not canonical Base64 / valid UTF-8.
 *
 * @internal
 */
export function decodeMcpHeaderValue(raw: string): string | undefined {
  const value = stripHttpOws(raw)
  if (!value.startsWith(BASE64_SENTINEL_PREFIX) || !value.endsWith(BASE64_SENTINEL_SUFFIX)) {
    return value
  }
  if (value.length < BASE64_SENTINEL_PREFIX.length + BASE64_SENTINEL_SUFFIX.length) {
    return undefined
  }
  const b64 = value.slice(
    BASE64_SENTINEL_PREFIX.length,
    value.length - BASE64_SENTINEL_SUFFIX.length
  )
  if (!BASE64_CHARS.test(b64)) {
    return undefined
  }
  try {
    const bytes = decodeBase64(b64)
    if (encodeBase64(bytes) !== b64) {
      return undefined
    }
    return utf8Decoder.decode(bytes)
  } catch {
    return undefined
  }
}

/** Builds the HTTP 400 + `-32020 HeaderMismatch` Response required by SEP-2243 and `ext-events`. */
function headerMismatchResponse(requestId: RequestId, header: string, detail: string): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      id: requestId,
      error: {
        code: EventErrorCode.HeaderMismatch,
        message: `Bad Request: the request headers and body disagree: ${detail}`,
        data: {
          mismatch: {
            header,
            body: detail
          }
        }
      }
    },
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  )
}

/**
 * Enforces the `>= 2026-07-28` protocol revision gate for `events/*` methods.
 * Older revisions receive `-32601 Method not found`.
 */
export function assertEventsProtocolVersion(ctx: ServerContext): void {
  const envelope = ctx.mcpReq.envelope as EventFields | undefined
  const envelopeVersion = envelope?.[PROTOCOL_VERSION_META_KEY]
  const headerVersion = ctx.http?.req?.headers.get('mcp-protocol-version') ?? undefined
  const version =
    typeof envelopeVersion === 'string'
      ? envelopeVersion
      : headerVersion
        ? stripHttpOws(headerVersion)
        : undefined
  if (
    !version ||
    !PROTOCOL_VERSION_PATTERN.test(version) ||
    version < MIN_EVENTS_PROTOCOL_VERSION
  ) {
    throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found')
  }
}

/**
 * Validates semantic `Mcp-Method` and `Mcp-Name` headers on Streamable HTTP
 * `events/*` requests via `ctx.http?.req`.
 *
 * - `Mcp-Method` MUST be present and match `method`.
 * - When `nameRule.mode === 'forbid'` (e.g. `events/list`), `Mcp-Name` MUST be absent.
 * - When `nameRule.mode === 'match'` (e.g. `events/poll`), if `nameRule.expected`
 *   is a string, `Mcp-Name` MUST be present and decode to `nameRule.expected`.
 *
 * Throws an HTTP `400 Bad Request` `Response` carrying JSON-RPC error `-32020`
 * (`HeaderMismatch`) on any violation.
 */
export function assertEventRoutingHeaders(
  ctx: ServerContext,
  method: string,
  nameRule:
    | { readonly mode: 'forbid' }
    | { readonly mode: 'match'; readonly expected: string | undefined }
): void {
  const req = ctx.http?.req
  if (!req) {
    return
  }

  const rawMethod = req.headers.get('mcp-method')
  if (rawMethod === null) {
    throw headerMismatchResponse(
      ctx.mcpReq.id,
      'Mcp-Method',
      `the body names method ${method} but the required Mcp-Method header is absent`
    )
  }
  const normalizedMethod = stripHttpOws(rawMethod)
  if (normalizedMethod !== method) {
    throw headerMismatchResponse(
      ctx.mcpReq.id,
      'Mcp-Method',
      `the body names method ${method} but the Mcp-Method header names "${normalizedMethod}"`
    )
  }

  const rawName = req.headers.get('mcp-name')
  if (nameRule.mode === 'forbid') {
    if (rawName !== null) {
      throw headerMismatchResponse(
        ctx.mcpReq.id,
        'Mcp-Name',
        `${method} has no params.name and must not carry an Mcp-Name header`
      )
    }
    return
  }

  if (nameRule.expected === undefined) {
    return
  }

  if (rawName === null) {
    throw headerMismatchResponse(
      ctx.mcpReq.id,
      'Mcp-Name',
      `the body carries params.name="${nameRule.expected}" but the required Mcp-Name header is absent`
    )
  }
  const decodedName = decodeMcpHeaderValue(rawName)
  if (decodedName === undefined) {
    throw headerMismatchResponse(
      ctx.mcpReq.id,
      'Mcp-Name',
      'the Mcp-Name header carries an invalid Base64 sentinel value'
    )
  }
  if (decodedName !== nameRule.expected) {
    throw headerMismatchResponse(
      ctx.mcpReq.id,
      'Mcp-Name',
      `the body carries params.name="${nameRule.expected}" but the Mcp-Name header names "${decodedName}"`
    )
  }
}

/**
 * Scans an event's JSON Schema `inputSchema` for `x-mcp-header` annotations.
 */
export function scanXMcpHeaders(
  schema: JsonSchema,
  prefix: ReadonlyArray<string> = []
): ReadonlyArray<XMcpHeaderDeclaration> {
  const declarations: Array<XMcpHeaderDeclaration> = []
  if (!isObject(schema.properties)) {
    return declarations
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!isObject(prop)) {
      continue
    }
    const path = [...prefix, key]
    if (typeof prop['x-mcp-header'] === 'string' && prop['x-mcp-header'].length > 0) {
      declarations.push({
        path,
        headerName: prop['x-mcp-header'],
        type: typeof prop.type === 'string' ? prop.type : undefined
      })
    }
    if (isObject(prop.properties)) {
      declarations.push(...scanXMcpHeaders(prop, path))
    }
  }
  return declarations
}

/** @internal */
// oxlint-disable-next-line quality/no-unknown-returns -- The caller owns the schema and validates or ignores this opaque value.
export function valueAtPath(root: unknown, path: ReadonlyArray<string>): unknown {
  let node = root
  for (const key of path) {
    if (!isObject(node) || !Object.hasOwn(node, key)) {
      return undefined
    }
    node = node[key]
  }
  return node
}

function primitiveToString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      return undefined
    }
    return String(value)
  }
  return undefined
}

/**
 * Validates `Mcp-Param-*` headers declared via `x-mcp-header` on an event's
 * `inputSchema` against `params.arguments`.
 */
export function assertEventParamHeaders(
  ctx: ServerContext,
  declarations: ReadonlyArray<XMcpHeaderDeclaration>,
  args: unknown
): void {
  const req = ctx.http?.req
  if (!req || declarations.length === 0) {
    return
  }

  for (const decl of declarations) {
    const headerKey = `${MCP_PARAM_PREFIX}${decl.headerName}`
    const headerValue = req.headers.get(headerKey)
    const bodyRaw = valueAtPath(args, decl.path)
    const pathLabel = `arguments.${decl.path.join('.')}`
    if (bodyRaw === undefined || bodyRaw === null) {
      if (headerValue !== null) {
        throw headerMismatchResponse(
          ctx.mcpReq.id,
          headerKey,
          `the ${headerKey} header is present but ${pathLabel} is ${bodyRaw === null ? 'null' : 'absent'} in the body`
        )
      }
      continue
    }
    if (typeof bodyRaw === 'object') {
      throw headerMismatchResponse(
        ctx.mcpReq.id,
        headerKey,
        headerValue === null
          ? `the body carries a non-primitive ${pathLabel} but the ${headerKey} header is absent`
          : `the ${headerKey} header is present but the body carries a non-primitive ${pathLabel}`
      )
    }
    const bodyString = primitiveToString(bodyRaw)
    if (bodyString === undefined) {
      if (headerValue === null) {
        continue
      }
      throw headerMismatchResponse(
        ctx.mcpReq.id,
        headerKey,
        `the ${headerKey} header cannot be compared with ${pathLabel}=${JSON.stringify(bodyRaw)}`
      )
    }
    if (headerValue === null) {
      throw headerMismatchResponse(
        ctx.mcpReq.id,
        headerKey,
        `the body carries ${pathLabel}=${JSON.stringify(bodyRaw)} but the ${headerKey} header is absent`
      )
    }
    const decoded = decodeMcpHeaderValue(headerValue)
    if (decoded === undefined) {
      throw headerMismatchResponse(
        ctx.mcpReq.id,
        headerKey,
        `the ${headerKey} header carries an invalid Base64 sentinel value`
      )
    }
    const matches =
      (decl.type === 'integer' || decl.type === 'number') &&
      CANONICAL_DECIMAL.test(decoded) &&
      typeof bodyRaw === 'number'
        ? Number(decoded) === bodyRaw
        : decoded === bodyString
    if (!matches) {
      throw headerMismatchResponse(
        ctx.mcpReq.id,
        headerKey,
        `the ${headerKey} header decodes to ${JSON.stringify(decoded)} but the body carries ${pathLabel}=${JSON.stringify(bodyRaw)}`
      )
    }
  }
}
