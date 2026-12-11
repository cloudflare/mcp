import type { CallToolResult, ContentBlock } from '@modelcontextprotocol/server'
import { encodeBase64 } from './bytes.js'
import { isObject } from './document.js'
import { charsetOf, essenceOf, isJson, isText } from './media-type.js'

/** Decoded HTTP response body: empty, parsed JSON, text, binary bytes, or a decode failure. */
export type ResponseBody =
  | { readonly kind: 'empty' }
  | { readonly kind: 'json'; readonly value: unknown; readonly text: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly kind: 'decode-error'; readonly message: string; readonly text?: string }

function decodeText(
  bytes: Uint8Array,
  charset: string,
  mediaType: string
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(charset, { fatal: true, ignoreBOM: false })
  } catch {
    return {
      ok: false,
      message: `Unsupported charset ${JSON.stringify(charset)} in ${mediaType} response`
    }
  }
  try {
    return { ok: true, text: decoder.decode(bytes) }
  } catch {
    return {
      ok: false,
      message: `Invalid ${charset} byte sequence in ${mediaType} response`
    }
  }
}

/**
 * Reads and classifies an HTTP response body strictly from its `Content-Type`
 * header and `charset` parameter (defaulting missing `Content-Type` to
 * `application/octet-stream` per RFC 9110).
 */
export async function readBody(response: Response): Promise<ResponseBody> {
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length === 0) {
    return { kind: 'empty' }
  }
  const header = response.headers.get('content-type') ?? ''
  const mediaType = essenceOf(header) || 'application/octet-stream'
  // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTTP/WHATWG IANA charset label.
  const charset = charsetOf(header) ?? 'utf-8'

  if (isJson(mediaType)) {
    const decoded = decodeText(bytes, charset, mediaType)
    if (!decoded.ok) {
      return { kind: 'decode-error', message: decoded.message }
    }
    try {
      return { kind: 'json', value: JSON.parse(decoded.text), text: decoded.text }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        kind: 'decode-error',
        message: `Invalid JSON in ${mediaType} response: ${reason}`,
        text: decoded.text
      }
    }
  }

  if (isText(mediaType)) {
    const decoded = decodeText(bytes, charset, mediaType)
    if (!decoded.ok) {
      return { kind: 'decode-error', message: decoded.message }
    }
    return { kind: 'text', text: decoded.text }
  }

  return { kind: 'binary', bytes, mediaType }
}

/** Converts binary bytes into an MCP `image`, `audio`, or embedded `resource` content block. */
function binaryContent(bytes: Uint8Array, mediaType: string, uri: string): ContentBlock {
  const data = encodeBase64(bytes)
  if (mediaType.startsWith('image/')) {
    return { type: 'image', data, mimeType: mediaType }
  }
  if (mediaType.startsWith('audio/')) {
    return { type: 'audio', data, mimeType: mediaType }
  }
  return { type: 'resource', resource: { uri, mimeType: mediaType, blob: data } }
}

function statusLine(response: Response): string {
  return `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
}

function bodyText(body: ResponseBody): string | undefined {
  switch (body.kind) {
    case 'empty':
      return undefined
    case 'json':
      return body.text
    case 'text':
      return body.text
    case 'binary':
      return `[${body.bytes.length} bytes of ${body.mediaType}]`
    case 'decode-error':
      return body.message
  }
}

function describeBody(body: ResponseBody): string {
  switch (body.kind) {
    case 'empty':
      return 'an empty body'
    case 'json':
      return body.value === null
        ? 'JSON null'
        : Array.isArray(body.value)
          ? 'a JSON array'
          : `a JSON ${typeof body.value}`
    case 'text':
      return 'a text body'
    case 'binary':
      return `a binary ${body.mediaType} body`
    case 'decode-error':
      return body.message
  }
}

/**
 * Converts an HTTP response into an MCP `CallToolResult`.
 *
 * 2xx responses return raw JSON text, decoded text, or binary MCP content (and
 * attach `structuredContent` for JSON objects when `structured` is `true`,
 * failing explicitly if a structured tool receives a non-object response).
 * Non-2xx responses return an error result with the HTTP status line, any
 * `Location` header on `3xx` responses, and the body.
 */
export async function toolResult(
  response: Response,
  { url, structured = false }: { url: string; structured?: boolean }
): Promise<CallToolResult> {
  const body = await readBody(response)
  if (!response.ok) {
    const location =
      response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    const errorBody =
      body.kind === 'decode-error' && body.text !== undefined ? body.text : bodyText(body)
    const text = [statusLine(response), location ? `Location: ${location}` : undefined, errorBody]
      .filter(Boolean)
      .join('\n\n')
    return { content: [{ type: 'text', text }], isError: true }
  }
  if (body.kind === 'decode-error') {
    return { content: [{ type: 'text', text: body.message }], isError: true }
  }
  if (structured && (body.kind !== 'json' || !isObject(body.value))) {
    return {
      content: [
        {
          type: 'text',
          text: `Expected a JSON object response to match outputSchema, got ${describeBody(body)}`
        }
      ],
      isError: true
    }
  }
  if (body.kind === 'binary') {
    return { content: [binaryContent(body.bytes, body.mediaType, response.url || url)] }
  }
  const text = bodyText(body) ?? statusLine(response)
  return {
    content: [{ type: 'text', text }],
    ...(structured &&
      body.kind === 'json' &&
      isObject(body.value) && { structuredContent: body.value })
  }
}
