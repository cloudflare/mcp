import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { MAX_REQUEST_BODY_SIZE } from '../src/constants'
import { handleAuthenticatedMcpRequest, MAX_DISCARDED_BODY_SIZE } from '../src/mcp-handler'
import type { AuthProps } from '../src/auth/types'
import { MCP_HOST, MCP_URL, modernMcpRequest } from './helpers/mcp'

const PROPS: AuthProps = {
  type: 'account_token',
  accessToken: 'body-limit-token',
  account: { id: '00000000000000000000000000000001', name: 'Body Limit' }
}

const ORIGIN = 'https://mcp.cloudflare.com'

const TOO_LARGE = {
  jsonrpc: '2.0',
  error: {
    code: -32000,
    message: `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BODY_SIZE} bytes`
  },
  id: null
}

const PADDING = '<padding>'

const LEGACY_HEADERS = {
  Host: MCP_HOST,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream'
}

/** `json` with `PADDING` swapped for as many `x`s as make it exactly `size` bytes. */
function padded(json: string, size: number): string {
  const length = new TextEncoder().encode(json).byteLength - PADDING.length
  return json.replace(PADDING, 'x'.repeat(size - length))
}

/** A 2025-era `ping` body of exactly `size` bytes. */
function legacyPingBody(size: number): string {
  return padded(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { _meta: { padding: PADDING } }
    }),
    size
  )
}

/** A request body that counts the bytes pulled from it and whether it was cancelled. */
interface CountedBody {
  readonly body: ReadableStream<Uint8Array>
  /** The bytes the server has pulled. */
  readonly read: () => number
  readonly cancelled: () => boolean
}

/** A stream of `size` bytes, `chunk` bytes at a time, taken from `bytesAt`. */
function countedBody(
  size: number,
  chunk: number,
  bytesAt: (offset: number, length: number) => Uint8Array
): CountedBody {
  let offset = 0
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= size) {
        controller.close()
        return
      }
      const length = Math.min(chunk, size - offset)
      controller.enqueue(bytesAt(offset, length))
      offset += length
    },
    cancel() {
      cancelled = true
    }
  })
  return { body, read: () => offset, cancelled: () => cancelled }
}

/** `text` as a counted stream, in 64 KiB chunks. */
function countedText(text: string): CountedBody {
  const bytes = new TextEncoder().encode(text)
  return countedBody(bytes.byteLength, 64 * 1024, (offset, length) =>
    bytes.slice(offset, offset + length)
  )
}

/**
 * A 2025-era `ping` of exactly `size` bytes. A Request built here has no
 * Content-Length until it is sent, so it is set as a client would.
 */
function legacyPing(size: number): Request {
  return new Request(MCP_URL, {
    method: 'POST',
    headers: { ...LEGACY_HEADERS, 'Content-Length': String(size) },
    body: legacyPingBody(size)
  })
}

/** A 2026-07-28 `tools/list` body of exactly `size` bytes, and its headers with that Content-Length. */
async function modernToolList(size: number): Promise<{ headers: Headers; body: string }> {
  const request = modernMcpRequest('body-limit-token', 'tools/list', { padding: PADDING })
  const headers = new Headers(request.headers)
  headers.set('Content-Length', String(size))
  return { headers, body: padded(await request.text(), size) }
}

function handle(request: Request): Promise<Response> {
  return handleAuthenticatedMcpRequest(request, PROPS)
}

describe('MCP request body limit', () => {
  it('is 4 MiB', () => {
    expect(MAX_REQUEST_BODY_SIZE).toBe(4 * 1024 * 1024)
  })

  it('serves a 2025-era body of exactly the limit', async () => {
    const request = legacyPing(MAX_REQUEST_BODY_SIZE)
    expect(request.headers.get('Content-Length')).toBe(String(MAX_REQUEST_BODY_SIZE))
    const response = await handle(request)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: 1, result: {} })
  })

  it('serves a 2026-07-28 body of exactly the limit', async () => {
    const { headers, body } = await modernToolList(MAX_REQUEST_BODY_SIZE)
    const response = await handle(new Request(MCP_URL, { method: 'POST', headers, body }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: expect.any(Array) }
    })
  })

  it('reads all of a 2025-era body declared one byte over before answering the JSON-RPC 413', async () => {
    const size = MAX_REQUEST_BODY_SIZE + 1
    const { body, read, cancelled } = countedText(legacyPingBody(size))
    const request = new Request(MCP_URL, {
      method: 'POST',
      headers: { ...LEGACY_HEADERS, 'Content-Length': String(size), Origin: ORIGIN },
      body
    })
    expect(request.headers.get('Content-Length')).toBe(String(size))
    const response = await handle(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(read()).toBe(size)
    expect(cancelled()).toBe(false)
  })

  it('reads all of a 2026-07-28 body declared one byte over before answering the JSON-RPC 413', async () => {
    const size = MAX_REQUEST_BODY_SIZE + 1
    const { headers, body: text } = await modernToolList(size)
    const { body, read, cancelled } = countedText(text)
    const response = await handle(new Request(MCP_URL, { method: 'POST', headers, body }))
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(read()).toBe(size)
    expect(cancelled()).toBe(false)
  })

  it('serves a streamed body without Content-Length of exactly the limit', async () => {
    const { body, read } = countedText(legacyPingBody(MAX_REQUEST_BODY_SIZE))
    const request = new Request(MCP_URL, { method: 'POST', headers: LEGACY_HEADERS, body })
    expect(request.headers.get('Content-Length')).toBeNull()
    const response = await handle(request)
    expect(response.status).toBe(200)
    expect(read()).toBe(MAX_REQUEST_BODY_SIZE)
  })

  it('reads a streamed body without Content-Length to its end before answering 413', async () => {
    const size = MAX_REQUEST_BODY_SIZE + 1024 * 1024
    const { body, read } = countedText(legacyPingBody(size))
    const request = new Request(MCP_URL, { method: 'POST', headers: LEGACY_HEADERS, body })
    const response = await handle(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(read()).toBe(size)
  })

  it('cancels a body past the drain cap and still answers 413', async () => {
    const size = MAX_DISCARDED_BODY_SIZE + 16 * 1024 * 1024
    const chunk = 1024 * 1024
    const filler = new Uint8Array(chunk).fill(0x78)
    const { body, read, cancelled } = countedBody(size, chunk, (_, length) =>
      filler.subarray(0, length)
    )
    const request = new Request(MCP_URL, {
      method: 'POST',
      headers: { ...LEGACY_HEADERS, 'Content-Length': String(size) },
      body
    })
    const response = await handle(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(cancelled()).toBe(true)
    expect(read()).toBeGreaterThan(MAX_DISCARDED_BODY_SIZE)
    // The stream may pull a chunk or two ahead of the reader, no more.
    expect(read()).toBeLessThanOrEqual(MAX_DISCARDED_BODY_SIZE + 2 * chunk)
  })
  it('leaves an unauthenticated over-limit body to the OAuth provider, which answers 401 unread', async () => {
    const size = MAX_REQUEST_BODY_SIZE + 1024 * 1024
    const { body, read } = countedText(legacyPingBody(size))
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: { ...LEGACY_HEADERS, 'Content-Length': String(size) },
        body
      })
    )
    expect(response.status).toBe(401)
    expect(read()).toBeLessThan(size)
  })
})
