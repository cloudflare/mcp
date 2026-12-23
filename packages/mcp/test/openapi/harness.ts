/// <reference types="node" />
import { readFileSync } from 'node:fs'
import type { CallToolResult, Client, Tool } from '@modelcontextprotocol/client'
import type { Document as Document20 } from '@scalar/openapi-types/2.0'
import type { Document as Document30 } from '@scalar/openapi-types/3.0'
import type { Document as Document31 } from '@scalar/openapi-types/3.1'
import type { Document as Document32, PathsObject } from '@scalar/openapi-types/3.2'
import { createServer } from '../../src/index.js'
import type { Context, HandleContext, Server } from '../../src/index.js'
import { fromOpenApi } from '../../src/openapi/index.js'
import type { OpenApiOptions } from '../../src/openapi/index.js'
import { isObject } from '../../src/openapi/document.js'
import type { JsonObject, JsonValue } from '../../src/openapi/document.js'
import { connect } from '../helpers.js'

/** An OpenAPI 3.x or Swagger 2.0 document object accepted by `openApi`. */
export type OpenApiDocument = Document20 | Document30 | Document31 | Document32

/** Fixture files under `test/openapi/fixtures/`. */
export type FixtureName = 'acme.openapi-3.0.yaml' | 'acme.swagger.yaml'

/** Default base URL for in-memory OpenAPI tests. */
export const BASE_URL = 'https://api.example.test/v1'

/** Supported MCP protocol eras: 2026-07-28 (`modern`) and the 2025 `initialize` handshake (`legacy`). */
export const PROTOCOL_ERAS = ['modern', 'legacy'] as const

/** Error message prefix returned by `createServer` when tool arguments fail schema validation. */
export const INVALID_TOOL_ARGS = /^Invalid arguments for tool /

/** Expected tool result when an API responds with `204 No Content`. */
export const NO_CONTENT_RESULT: CallToolResult = {
  content: [{ type: 'text', text: 'HTTP 204 No Content' }]
}

/** Reads a fixture file from `test/openapi/fixtures/` as UTF-8 text. */
export function fixture(name: FixtureName): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
}

/** Builds a minimal typed OpenAPI 3.2 document around `paths`. */
export function doc(paths: PathsObject, extra: Partial<Document32> = {}): Document32 {
  return {
    openapi: '3.2.0',
    info: { title: 'Test API', version: '1.0.0' },
    paths,
    ...extra
  }
}

/**
 * Builds an untyped OpenAPI 3.2 JSON string for tests that intentionally pass
 * non-conformant OpenAPI inputs.
 */
export function rawDoc(paths: JsonObject, extra: JsonObject = {}): string {
  return JSON.stringify({
    openapi: '3.2.0',
    info: { title: 'Test API', version: '1.0.0' },
    paths,
    ...extra
  })
}

/** An outgoing API request captured from `fromOpenApi`'s `fetch` hook. */
export interface RecordedRequest {
  readonly method: string
  readonly url: string
  /** Path after the base URL's path prefix, percent-encoding preserved. */
  readonly path: string
  /** Raw query string without the leading `?`, percent-encoding preserved. */
  readonly query: string
  readonly headers: Headers
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly text: string
  readonly request: Request
  json(): JsonValue
  formData(): Promise<FormData>
}

export interface OpenApiTestOptions extends Partial<OpenApiOptions> {
  /** Defaults to `modern`. */
  readonly era?: (typeof PROTOCOL_ERAS)[number]
  /** The context each MCP request is served with. */
  readonly context?: () => Context
  /** Called with a copy of the MCP server's HTTP response to each POST. */
  readonly onResponse?: (response: Response) => void
  /** Produces the API response for each recorded request. Defaults to `200 { "ok": true }`. */
  readonly respond?: (
    request: RecordedRequest,
    context: HandleContext
  ) => Response | Promise<Response>
  /** When true, omits `options.fetch` so `fromOpenApi` uses global `fetch`. */
  readonly useRealFetch?: boolean
}

/** A connected MCP client over `fromOpenApi`, with every outgoing API request recorded. */
export interface OpenApiHarness {
  readonly mcp: Mcp
  readonly requests: Array<RecordedRequest>
  lastRequest(): RecordedRequest
  clear(): void
}

/**
 * Compiles `document` with `fromOpenApi`, serves it through `createServer`, and
 * connects a real MCP `Client` over Streamable HTTP.
 */
export async function openApi(
  document: string | OpenApiDocument | JsonObject,
  options: OpenApiTestOptions = {}
): Promise<OpenApiHarness> {
  const {
    baseUrl = BASE_URL,
    era = 'modern',
    context,
    onResponse,
    respond = () => Response.json({ ok: true }),
    useRealFetch = false,
    fetch: customFetch,
    ...rest
  } = options
  const requests: Array<RecordedRequest> = []
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, '')

  const recordingFetch: NonNullable<OpenApiOptions['fetch']> = async (request, handleContext) => {
    const recorded = await record(request, basePath)
    requests.push(recorded)
    return respond(recorded, handleContext)
  }

  const openApiOptions: OpenApiOptions = useRealFetch
    ? { baseUrl, ...rest }
    : { baseUrl, ...rest, fetch: customFetch ?? recordingFetch }

  const source = fromOpenApi(document, openApiOptions)
  const server = createServer({ name: 'test-openapi', version: '1.0.0', sources: [source] })
  const served: Pick<Server, 'fetch'> = context
    ? { fetch: (request) => server.fetch(request, { context: context() }) }
    : server
  const client = await connect(served, {
    ...(era === 'modern' && { protocolVersion: '2026-07-28' }),
    ...(onResponse && { onResponse })
  })
  return {
    mcp: new Mcp(client),
    requests,
    lastRequest() {
      const last = requests.at(-1)
      if (!last) {
        throw new Error('Expected at least one outgoing API request, but none were sent')
      }
      return last
    },
    clear() {
      requests.length = 0
    }
  }
}

async function record(request: Request, basePath: string): Promise<RecordedRequest> {
  const bytes = new Uint8Array(await request.clone().arrayBuffer())
  const text = new TextDecoder().decode(bytes)
  const parsed = new URL(request.url)
  const path =
    basePath !== '' && parsed.pathname.startsWith(basePath)
      ? parsed.pathname.slice(basePath.length) || '/'
      : parsed.pathname
  const at = request.url.indexOf('?')
  const query = at === -1 ? '' : request.url.slice(at + 1)
  return {
    method: request.method,
    url: request.url,
    path,
    query,
    headers: new Headers(request.headers),
    bytes,
    text,
    request,
    json: () => parseJson(text),
    formData: () => new Response(bytes, { headers: request.headers }).formData()
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  return (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string' ||
    Array.isArray(value) ||
    typeof value === 'object'
  )
}

function parseJson(text: string): JsonValue {
  const value: unknown = JSON.parse(text)
  if (!isJsonValue(value)) {
    throw new Error(`Expected JSON text, got: ${text}`)
  }
  return value
}

/** An MCP client connected to a server serving an OpenAPI description. */
export class Mcp {
  constructor(readonly client: Client) {}

  async tools(): Promise<Array<Tool>> {
    return (await this.client.listTools()).tools
  }

  async tool(name: string): Promise<Tool> {
    const found = (await this.tools()).find((tool) => tool.name === name)
    if (!found) {
      throw new Error(`The server lists no tool ${name}`)
    }
    return found
  }

  /** Calls a tool and strips the server identity `_meta` attached to modern responses. */
  async call(name: string, args: JsonObject = {}): Promise<CallToolResult> {
    const { _meta: _identity, ...result } = await this.client.callTool({
      name,
      arguments: args
    })
    return result
  }

  /**
   * Calls a tool and asserts that it succeeded.
   *
   * @throws If the tool returns an error result.
   */
  async send(name: string, args: JsonObject = {}): Promise<CallToolResult> {
    const result = await this.call(name, args)
    if (result.isError) {
      throw new Error(`${name} failed: ${textOf(result)}`)
    }
    return result
  }
}

/** Asserts that `value` is a JSON object and returns it. */
export function objectOf(value: unknown): JsonObject {
  if (!isObject(value)) {
    throw new Error(`Expected a JSON object, got ${JSON.stringify(value)}`)
  }
  return value
}

/** Asserts that a `FormData` entry is a `File` and returns it. */
export function fileOf(entry: FormDataEntryValue | null): File {
  // oxlint-disable-next-line @nkzw/no-instanceof -- FormDataEntryValue is narrowed by File.
  if (!(entry instanceof File)) {
    throw new Error(`Expected a File form entry, got ${String(entry)}`)
  }
  return entry
}

/** Returns the text of a tool result's first content block. */
export function textOf(result: CallToolResult): string {
  const [block] = result.content
  if (block?.type !== 'text') {
    throw new Error(`The result's first block is not text: ${JSON.stringify(result)}`)
  }
  return block.text
}

/** Asserts that a tool result is an error and returns its text. */
export function errorOf(result: CallToolResult): string {
  if (result.isError !== true) {
    throw new Error(`Expected an error result: ${JSON.stringify(result)}`)
  }
  return textOf(result)
}

/** Encodes a UTF-8 string or byte array as base64. */
export function base64(value: string | Uint8Array): string {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

/** Builds the expected `CallToolResult` for a JSON API response. */
export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

/** Parses a tool result's text content as JSON. */
export function jsonOf(result: CallToolResult): JsonValue {
  return parseJson(textOf(result))
}
