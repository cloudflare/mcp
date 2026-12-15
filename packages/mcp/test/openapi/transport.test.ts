/// <reference types="node" />
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ToolError, createContext, createContextKey } from '../../src/index.js'
import { BASE_URL, PROTOCOL_ERAS, base64, doc, errorOf, jsonOf, openApi } from './harness.js'

function portOf(server: HttpServer): number {
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error(`Expected a TCP address, got ${String(address)}`)
  }
  return address.port
}

const TOKEN_KEY = createContextKey<string | undefined>(undefined, { description: 'token' })

const TRANSPORT_DOC = doc({
  '/me': {
    get: {
      operationId: 'getMe',
      responses: { '200': { description: 'OK', content: { 'application/json': {} } } }
    }
  },
  '/redirect': {
    get: {
      operationId: 'downloadRedirect',
      responses: { '302': { description: 'Redirect' } }
    }
  },
  '/jobs/{job}/wait': {
    get: {
      operationId: 'waitForJob',
      parameters: [{ name: 'job', in: 'path', required: true, schema: { type: 'string' } }],
      responses: { '200': { description: 'OK' } }
    }
  }
})

describe('custom fetch option', () => {
  it.each(PROTOCOL_ERAS)(
    'passes request context into fetch so callers can inject credentials (%s client)',
    async (era) => {
      const seenAuth: Array<string | null> = []
      const { mcp } = await openApi(TRANSPORT_DOC, {
        era,
        context: () => createContext().set(TOKEN_KEY, 'secret_123'),
        fetch: async (request, context) => {
          request.headers.set('authorization', `Bearer ${context.get(TOKEN_KEY)}`)
          seenAuth.push(request.headers.get('authorization'))
          return Response.json({ subject: context.get(TOKEN_KEY) })
        }
      })
      expect(jsonOf(await mcp.send('getMe'))).toEqual({ subject: 'secret_123' })
      expect(seenAuth).toEqual(['Bearer secret_123'])
    }
  )

  it.each(PROTOCOL_ERAS)(
    'answers the MCP request with a Response thrown by fetch (%s client)',
    async (era) => {
      const statuses: Array<number> = []
      const { mcp } = await openApi(TRANSPORT_DOC, {
        era,
        onResponse: (response) => statuses.push(response.status),
        fetch: () => {
          throw new Response(null, {
            status: 401,
            headers: { 'www-authenticate': 'Bearer realm="api"' }
          })
        }
      })
      await expect(mcp.call('getMe')).rejects.toMatchObject({ status: 401 })
      expect(statuses.at(-1)).toBe(401)
    }
  )

  it('preserves a ToolError or ProtocolError thrown by fetch without wrapping it', async () => {
    const { mcp: toolErrMcp } = await openApi(TRANSPORT_DOC, {
      fetch: () => {
        throw new ToolError('scope required', {
          _meta: { 'mcp/www_authenticate': ['Bearer error="insufficient_scope"'] }
        })
      }
    })
    expect(await toolErrMcp.client.callTool({ name: 'getMe', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'scope required' }],
      isError: true,
      _meta: { 'mcp/www_authenticate': ['Bearer error="insufficient_scope"'] }
    })

    const { mcp: protoErrMcp } = await openApi(TRANSPORT_DOC, {
      fetch: () => {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'bad request')
      }
    })
    await expect(protoErrMcp.call('getMe')).rejects.toThrow('bad request')
  })

  it('formats fetch rejections as error results naming the method and URL', async () => {
    const { mcp: errMcp } = await openApi(TRANSPORT_DOC, {
      fetch: () => Promise.reject(new TypeError('connection reset'))
    })
    expect(errorOf(await errMcp.call('getMe'))).toBe(`GET ${BASE_URL}/me failed: connection reset`)

    const { mcp: strMcp } = await openApi(TRANSPORT_DOC, {
      // oxlint-disable-next-line eslint/prefer-promise-reject-errors -- Verifies formatting of non-Error rejection reasons.
      fetch: () => Promise.reject('offline')
    })
    expect(errorOf(await strMcp.call('getMe'))).toBe(`GET ${BASE_URL}/me failed: offline`)
  })
})

describe('real HTTP transport (default global fetch)', () => {
  let httpServer: HttpServer
  let baseUrl: string
  const jobs = new Map<string, { waiting: number; abandoned: number }>()
  const ARCHIVE_BYTES = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef])

  beforeAll(async () => {
    httpServer = createHttpServer((req, res) => {
      const url = req.url ?? '/'
      if (url === '/v1/me') {
        if (req.headers.authorization) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ auth: req.headers.authorization }))
        } else {
          res.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': 'Bearer'
          })
          res.end(JSON.stringify({ error: 'unauthorized' }))
        }
        return
      }
      if (url === '/v1/redirect') {
        res.writeHead(302, { location: `${baseUrl}/files/archive.tar.gz` })
        res.end()
        return
      }
      if (url === '/v1/files/archive.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(Buffer.from(ARCHIVE_BYTES))
        return
      }
      const waitMatch = /^\/v1\/jobs\/([^/]+)\/wait$/.exec(url)
      if (waitMatch?.[1]) {
        const job = waitMatch[1]
        const state = jobs.get(job) ?? { waiting: 0, abandoned: 0 }
        jobs.set(job, state)
        state.waiting += 1
        res.on('close', () => {
          if (!res.writableEnded) {
            state.waiting -= 1
            state.abandoned += 1
          }
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    baseUrl = `http://127.0.0.1:${portOf(httpServer)}/v1`
  })

  afterAll(async () => {
    httpServer.closeAllConnections()
    httpServer.close()
    await once(httpServer, 'close')
  })

  it.each(PROTOCOL_ERAS)(
    'uses global fetch by default without credentials (%s client)',
    async (era) => {
      const { mcp } = await openApi(TRANSPORT_DOC, { baseUrl, era, useRealFetch: true })
      expect(errorOf(await mcp.call('getMe'))).toBe(
        'HTTP 401 Unauthorized\n\n{"error":"unauthorized"}'
      )
    }
  )

  it('follows redirects and reports the final URL on binary resources', async () => {
    const { mcp } = await openApi(TRANSPORT_DOC, { baseUrl, useRealFetch: true })
    expect(await mcp.send('downloadRedirect')).toEqual({
      content: [
        {
          type: 'resource',
          resource: {
            uri: `${baseUrl}/files/archive.tar.gz`,
            mimeType: 'application/gzip',
            blob: base64(ARCHIVE_BYTES)
          }
        }
      ]
    })
  })

  it('aborts the upstream HTTP request when a modern MCP client cancels the call', async () => {
    const { mcp } = await openApi(TRANSPORT_DOC, { baseUrl, useRealFetch: true })
    const job = `job-${crypto.randomUUID()}`
    const controller = new AbortController()
    const pending = mcp.client.callTool(
      { name: 'waitForJob', arguments: { path: { job } } },
      { signal: controller.signal }
    )
    await expect.poll(() => jobs.get(job)).toEqual({ waiting: 1, abandoned: 0 })
    controller.abort()
    await expect(pending).rejects.toThrow(/abort|cancel/i)
    await expect.poll(() => jobs.get(job)).toEqual({ waiting: 0, abandoned: 1 })
  })

  it('reports connection failures as error results', async () => {
    const closed = createHttpServer()
    closed.listen(0, '127.0.0.1')
    await once(closed, 'listening')
    const port = portOf(closed)
    closed.close()
    await once(closed, 'close')

    const { mcp } = await openApi(TRANSPORT_DOC, {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      useRealFetch: true
    })
    expect(errorOf(await mcp.call('getMe'))).toMatch(
      new RegExp(`^GET http://127\\.0\\.0\\.1:${port}/v1/me failed: `)
    )
  })

  it('invokes global fetch bound to globalThis with only the Request argument', async () => {
    const originalFetch = globalThis.fetch
    let boundToGlobal = false
    let callArgCount = -1
    globalThis.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
      boundToGlobal = this === globalThis
      callArgCount = args.length
      return Promise.resolve(Response.json({ ok: true }))
    }
    try {
      const { mcp } = await openApi(TRANSPORT_DOC, { baseUrl, useRealFetch: true })
      await mcp.send('getMe')
      expect(boundToGlobal).toBe(true)
      expect(callArgCount).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
