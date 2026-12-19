import { describe, expect, it } from 'vitest'
import { MAX_REQUEST_BODY_SIZE } from '../src/constants'
import { handleAuthenticatedMcpRequest } from '../src/mcp-handler'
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

/** `json` with `PADDING` swapped for as many `x`s as make it exactly `size` bytes. */
function padded(json: string, size: number): string {
  const length = new TextEncoder().encode(json).byteLength - PADDING.length
  return json.replace(PADDING, 'x'.repeat(size - length))
}

/**
 * A 2025-era `ping` whose body is exactly `size` bytes. A Request built here has
 * no Content-Length until it is sent, so it is set as a client would.
 */
function legacyPing(size: number, headers: Record<string, string> = {}): Request {
  const json = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'ping',
    params: { _meta: { padding: PADDING } }
  })
  return new Request(MCP_URL, {
    method: 'POST',
    headers: {
      Host: MCP_HOST,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': String(size),
      ...headers
    },
    body: padded(json, size)
  })
}

/** A 2026-07-28 `tools/list` whose body is exactly `size` bytes, with its Content-Length. */
async function modernToolList(size: number): Promise<Request> {
  const request = modernMcpRequest('body-limit-token', 'tools/list', { padding: PADDING })
  const headers = new Headers(request.headers)
  headers.set('Content-Length', String(size))
  return new Request(request, { headers, body: padded(await request.text(), size) })
}

/** A 2025-era `ping` of `size` bytes sent as a stream with no Content-Length, counting what is read. */
function streamedPing(size: number): { request: Request; read: () => number } {
  const json = padded(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { _meta: { padding: PADDING } }
    }),
    size
  )
  const bytes = new TextEncoder().encode(json)
  const chunk = 64 * 1024
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(bytes.slice(offset, offset + chunk))
      offset += chunk
    }
  })
  const request = new Request(MCP_URL, {
    method: 'POST',
    headers: {
      Host: MCP_HOST,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body
  })
  return { request, read: () => Math.min(offset, bytes.byteLength) }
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
    const response = await handle(await modernToolList(MAX_REQUEST_BODY_SIZE))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: expect.any(Array) }
    })
  })

  it('answers a 2025-era body one byte over with the JSON-RPC 413, after reading it all', async () => {
    const request = legacyPing(MAX_REQUEST_BODY_SIZE + 1, { Origin: ORIGIN })
    const response = await handle(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(request.bodyUsed).toBe(true)
  })

  it('answers a 2026-07-28 body one byte over with the JSON-RPC 413, after reading it all', async () => {
    const request = await modernToolList(MAX_REQUEST_BODY_SIZE + 1)
    const response = await handle(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(request.bodyUsed).toBe(true)
  })

  it('serves a streamed body without Content-Length of exactly the limit', async () => {
    const { request, read } = streamedPing(MAX_REQUEST_BODY_SIZE)
    expect(request.headers.get('Content-Length')).toBeNull()
    const response = await handle(request)
    expect(response.status).toBe(200)
    expect(read()).toBe(MAX_REQUEST_BODY_SIZE)
  })

  it('reads a streamed body without Content-Length to its end before answering 413', async () => {
    const size = MAX_REQUEST_BODY_SIZE + 1024 * 1024
    const { request, read } = streamedPing(size)
    const response = await handle(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual(TOO_LARGE)
    expect(read()).toBe(size)
  })
})
