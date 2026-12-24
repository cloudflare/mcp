import { env } from 'cloudflare:workers'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  API_BASE,
  cfAccountsSuccess,
  cfError,
  cfSuccess,
  mockIdentityProbe
} from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { clearSpec, seedSpec } from './helpers/spec'
import { callTool, toolText } from './helpers/mcp'
import { server } from './setup/msw'
import { MOST_IN_FLIGHT, setWaitBudgetMs } from '../src/rate-limit'

/**
 * Behaviour tests for the code executors, run through the REAL worker: a
 * tools/call for `execute` loads actual code into a Worker Loader isolate whose
 * cloudflare.request() is forwarded by the real GlobalOutbound, and `search`
 * runs against a real seeded SPEC_BUCKET. The only mock is the Cloudflare API
 * boundary (MSW). This replaces the old string-grep assertions on the generated
 * worker source, which never compiled or ran the code.
 */

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'test-api-token-executor'

afterEach(async () => {
  setWaitBudgetMs()
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

/** Run an `execute` tool call whose code hits `path`, with MSW returning `body`. */
async function runExecute(
  path: string,
  body: unknown,
  init?: ResponseInit,
  readAs?: 'json' | 'text' | 'arrayBuffer'
): Promise<string> {
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  server.use(
    http.get(`${API_BASE}${path}`, () =>
      typeof body === 'string'
        ? new HttpResponse(body, init)
        : HttpResponse.json(body as object, init)
    )
  )
  const result = await callTool(API_TOKEN, 'execute', {
    code: readAs
      ? `async () => (await cloudflare.request({ method: "GET", path: "${path}", as: "response" })).${readAs}()`
      : `async () => cloudflare.request({ method: "GET", path: "${path}" })`
  })
  return toolText(result)
}

describe('codemode tool titles', () => {
  it('exposes a title on the execute tool', async () => {
    await seedSpec({})
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callTool(API_TOKEN, 'execute', null, { method: 'tools/list' })
    const tool = result.result?.tools?.find((t: { name: string }) => t.name === 'execute')
    expect(tool?.annotations).toMatchObject({
      title: 'Cloudflare API Code Executor',
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: true
    })
    expect(tool?.title).toBe('Cloudflare API Code Executor')
  })

  it('exposes a title on the search tool', async () => {
    await seedSpec({})
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })

    const result = await callTool(API_TOKEN, 'search', null, { method: 'tools/list' })
    const tool = result.result?.tools?.find((t: { name: string }) => t.name === 'search')
    expect(tool?.title).toBe('Cloudflare API Spec Search')
    expect(tool?.annotations).toMatchObject({
      title: 'Cloudflare API Spec Search',
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false
    })
  })
})

describe('execute: REST responses', () => {
  it('returns the success envelope as the API sends it', async () => {
    const text = await runExecute(
      `/accounts/${ACCOUNT_ID}/tokens/verify`,
      cfSuccess({ status: 'active' })
    )
    expect(text).toContain('"status": "active"')
    expect(text).toContain('"success": true')
  })

  it('surfaces a clean "Cloudflare API error" for a failure envelope with errors', async () => {
    const text = await runExecute(
      `/accounts/${ACCOUNT_ID}/tokens/verify`,
      {
        success: false,
        errors: [{ code: 1000, message: 'Invalid API Token' }],
        messages: [],
        result: null
      },
      { status: 403 }
    )
    expect(text).toContain('Cloudflare API error')
    expect(text).toContain('"code": 1000')
    expect(text).toContain('"message": "Invalid API Token"')
  })

  it('handles a failure envelope with NO errors array without crashing', async () => {
    // Regression: the REST branch must not assume data.errors is an array.
    // A {success:false} body with a missing errors array (e.g. a gateway/proxy
    // envelope) previously threw "Cannot read properties of undefined (map)".
    const text = await runExecute(
      `/accounts/${ACCOUNT_ID}/tokens/verify`,
      { success: false, result: null },
      { status: 502 }
    )
    expect(text).toContain('Cloudflare API error')
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('is not a function')
  })

  it('returns non-JSON responses as raw text', async () => {
    const text = await runExecute(`/accounts/${ACCOUNT_ID}/something`, 'raw-value', {
      headers: { 'Content-Type': 'text/plain' }
    })
    expect(text).toContain('raw-value')
  })

  it.each(['GET', 'POST'])('returns default SQL JSON through %s', async (method) => {
    const body = {
      meta: [{ name: 'value', type: 'UInt64' }],
      data: [{ value: '1' }],
      rows: 1,
      statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 8 }
    }
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(http.all(`${API_BASE}/analytics/sql`, () => HttpResponse.json(body)))
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({
        method: ${JSON.stringify(method)}, path: "/analytics/sql",
        ${method === 'POST' ? 'body' : 'query'}: { query: "SELECT 1 AS value" }
      })`
    })
    expect(result.result?.isError).toBeFalsy()
    expect(JSON.parse(toolText(result))).toEqual(body)
  })

  it.each([
    { name: 'array', body: [{ id: 'one' }] },
    { name: 'null', body: null },
    { name: 'boolean', body: false },
    { name: 'number', body: 42 },
    { name: 'string', body: 'value' },
    { name: 'empty object', body: {} },
    { name: 'domain fields', body: { success: 0, status: 'ready', result: [1], errors: [] } }
  ])('returns a bare JSON $name as it is', async ({ body }) => {
    const text = await runExecute('/direct-json', JSON.stringify(body), {
      headers: { 'Content-Type': 'application/json' }
    })
    // The tool prints a string result as it is, and anything else as JSON.
    expect(typeof body === 'string' ? text : JSON.parse(text)).toEqual(body)
  })

  it.each(['application/scim+json', 'Application/SCIM+JSON; charset=utf-8'])(
    'keeps %s results structured',
    async (contentType) => {
      const body = { Resources: [{ id: 'g1', displayName: 'Admins' }], totalResults: 1 }
      const text = await runExecute('/scim/Groups', body, {
        headers: { 'Content-Type': contentType }
      })
      expect(JSON.parse(text)).toEqual(body)
    }
  )

  it('returns a success envelope whole, without adding to it', async () => {
    const body = {
      ...cfSuccess([{ id: 'one' }]),
      result_info: { page: 1, total_pages: 2 },
      extra: { retained: true }
    }
    const text = await runExecute('/envelope', body, { status: 201 })
    expect(JSON.parse(text)).toEqual(body)
  })

  it('preserves direct .result and .result_info access for saved snippets', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const body = { ...cfSuccess([{ id: 'one' }, { id: 'two' }]), result_info: { total_pages: 2 } }
    server.use(http.get(`${API_BASE}/envelope`, () => HttpResponse.json(body)))
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const response = await cloudflare.request({ method: "GET", path: "/envelope" });
        return { ids: (response.result ?? []).map(zone => zone.id), pages: response.result_info.total_pages };
      }`
    })
    expect(result.result?.isError).toBeFalsy()
    expect(JSON.parse(toolText(result))).toEqual({ ids: ['one', 'two'], pages: 2 })
  })

  it('rejects an explicit failure envelope even with HTTP 200', async () => {
    const text = await runExecute('/envelope', cfError([{ code: 1000, message: 'Denied' }]))
    expect(text).toContain('Cloudflare API error: GET /envelope returned HTTP 200.')
    expect(text).toContain('"message": "Denied"')
  })

  it('leaves an HTTP 200 failure envelope on the native response', async () => {
    const body = cfError([{ code: 1000, message: 'Denied' }])
    expect(JSON.parse(await runExecute('/envelope', body, undefined, 'json'))).toEqual(body)
  })

  it('shows the error body as the API sent it, with the Ray ID', async () => {
    // An Access error with a code and no message once read "1010: undefined" (#292).
    const body = {
      success: false,
      errors: [
        { code: 1010, error_chain: [{ code: 12130, message: 'session_duration is invalid' }] }
      ],
      messages: [],
      result: null
    }
    const text = await runExecute('/failure', body, {
      status: 400,
      headers: { 'cf-ray': '8f2a1b3c4d5e6f70-SJC' }
    })
    expect(text).toBe(
      'Error: Cloudflare API error: GET /failure returned HTTP 400 (Ray ID 8f2a1b3c4d5e6f70-SJC).\n\n' +
        JSON.stringify(body, null, 2)
    )
  })

  it.each([
    { name: 'success envelope', body: cfSuccess([]) },
    { name: 'direct object', body: { message: 'Denied' } },
    { name: 'null', body: null }
  ])('rejects HTTP failures with a $name body', async ({ body }) => {
    const text = await runExecute('/failure', body, { status: 403 })
    expect(text).toContain('Cloudflare API error: GET /failure returned HTTP 403')
  })

  it('preserves the JSONEachRow workaround as text', async () => {
    const body = '{"value":"1"}\n'
    const text = await runExecute('/analytics/sql', body, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    })
    expect(text).toBe(body)
  })
})

describe('execute: requests to other hosts', () => {
  it('refuses them without sending, marked as this server refusing them', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const response = await fetch("https://example.com/");
        return {
          status: response.status,
          notSent: response.headers.get("X-Cloudflare-MCP-Not-Sent"),
          kind: response.headers.get("X-Cloudflare-MCP-Error-Kind")
        };
      }`
    })

    expect(JSON.parse(toolText(result))).toEqual({
      status: 403,
      notSent: '1',
      kind: 'policy_refused'
    })
  })
})

describe('execute: binary responses', () => {
  // A JPEG's first bytes: invalid UTF-8, so decoding them as text loses them (#322).
  const JPEG = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x80, 0xfe
  ])
  const PATH = '/accounts/' + ACCOUNT_ID + '/r2/buckets/b/objects/photo.jpg'

  function serve(type: string) {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(
        `${API_BASE}${PATH}`,
        () => new HttpResponse(JPEG, { headers: { 'Content-Type': type } })
      )
    )
  }

  it.each(['image/jpeg', 'application/octet-stream', 'application/pdf', ''])(
    'returns %s as lossless bytes',
    async (type) => {
      serve(type)
      const result = await callTool(API_TOKEN, 'execute', {
        code: `async () => cloudflare.request({ method: "GET", path: "${PATH}" })`
      })
      const bytes = JSON.parse(toolText(result))
      expect(bytes).toEqual({ base64: btoa(String.fromCharCode(...JPEG)), byteLength: JPEG.length })
    }
  )

  it('gives the code a Uint8Array it can use', async () => {
    serve('image/jpeg')
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const result = await cloudflare.request({ method: "GET", path: "${PATH}" });
        return { isBytes: result instanceof Uint8Array, first: result[0], length: result.length };
      }`
    })
    expect(JSON.parse(toolText(result))).toEqual({
      isBytes: true,
      first: 0xff,
      length: JPEG.length
    })
  })

  it('lets the code inspect bytes read from the native response', async () => {
    serve('image/jpeg')
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const response = await cloudflare.request({ method: "GET", path: "${PATH}", as: "response" });
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { first: bytes[0], length: bytes.length };
      }`
    })
    expect(JSON.parse(toolText(result))).toEqual({
      first: 0xff,
      length: JPEG.length
    })
  })

  it('returns a UTF-8 KV value served as application/octet-stream as text', async () => {
    const text = await runExecute(
      `/accounts/${ACCOUNT_ID}/storage/kv/namespaces/ns/values/k`,
      'hello, kv ✓',
      {
        headers: { 'Content-Type': 'application/octet-stream' }
      }
    )
    expect(text).toBe('hello, kv ✓')
  })

  it('returns an image as bytes even when they are valid UTF-8', async () => {
    const text = await runExecute(`/accounts/${ACCOUNT_ID}/images/v1/i/blob`, 'GIF89a', {
      headers: { 'Content-Type': 'image/gif' }
    })
    expect(JSON.parse(text)).toEqual({ base64: btoa('GIF89a'), byteLength: 6 })
  })

  it.each(['text/csv', 'application/xml', 'application/x-ndjson', 'application/x-pem-file'])(
    'still returns %s as text',
    async (type) => {
      const text = await runExecute(`/accounts/${ACCOUNT_ID}/export`, 'a,b\n1,2', {
        headers: { 'Content-Type': type }
      })
      expect(text).toBe('a,b\n1,2')
    }
  )
})

describe('execute: streamed and bounded responses', () => {
  it.each([false, true])(
    'bounds multipart parsing even without Content-Length (oversized: %s)',
    async (oversized) => {
      mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
      const path = `/accounts/${ACCOUNT_ID}/workers/scripts/example/content/v2`
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder()
          controller.enqueue(
            encoder.encode(
              '--example\r\nContent-Disposition: form-data; name="worker.js"; filename="worker.js"\r\nContent-Type: application/javascript+module\r\n\r\nexport default {};'
            )
          )
          if (oversized) {
            controller.enqueue(new Uint8Array(4 * 1024 * 1024).fill(0x20))
          } else {
            controller.enqueue(encoder.encode('\r\n--example--\r\n'))
            controller.close()
          }
        }
      })
      server.use(
        http.get(
          `${API_BASE}${path}`,
          () =>
            new HttpResponse(upstream, {
              headers: { 'Content-Type': 'multipart/form-data; boundary=example' }
            })
        )
      )

      const result = await callTool(API_TOKEN, 'execute', {
        code: `async () => {
        const response = await cloudflare.request({ method: "GET", path: "${path}", as: "response" });
        let bytes = 0;
        const bounded = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
          if ((bytes += chunk.byteLength) > 4 * 1024 * 1024) throw new Error("Bundle exceeds 4 MiB; stream its parts instead");
          controller.enqueue(chunk);
        } }));
        const file = (await new Response(bounded, { headers: response.headers }).formData()).get("worker.js");
        return file.text();
      }`
      })

      if (oversized) {
        expect(result.result?.isError).toBe(true)
        expect(toolText(result)).toContain('Bundle exceeds 4 MiB')
      } else {
        expect(result.result?.isError).toBeFalsy()
        expect(toolText(result)).toBe('export default {};')
      }
    }
  )

  it.each([
    {
      path: `/accounts/${ACCOUNT_ID}/workers/scripts/example/content/v2`,
      contentType: 'multipart/form-data; boundary=example',
      firstChunk: '--example\r\nContent-Type: application/javascript+module\r\n\r\n'
    },
    {
      path: `/accounts/${ACCOUNT_ID}/r2/buckets/b/objects/large.bin`,
      contentType: 'application/octet-stream',
      firstChunk: '\u0000\u0001'
    },
    {
      path: '/analytics/sql',
      contentType: 'application/x-ndjson',
      firstChunk: '{"value":"1"}\n'
    },
    {
      path: `/accounts/${ACCOUNT_ID}/export`,
      contentType: 'application/json',
      firstChunk: '{"result":['
    }
  ])('reads a prefix and returns before EOF for $contentType', async (fixture) => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const bytes = new TextEncoder().encode(fixture.firstChunk)
    let authorization: string | null = null
    let accept: string | null = null
    let query: string | null = null
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
      }
    })
    server.use(
      http.get(`${API_BASE}${fixture.path}`, ({ request }) => {
        authorization = request.headers.get('authorization')
        accept = request.headers.get('accept')
        query = new URL(request.url).searchParams.get('sample')
        return new HttpResponse(upstream, { headers: { 'Content-Type': fixture.contentType } })
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const response = await cloudflare.request({
          method: "GET", path: ${JSON.stringify(fixture.path)}, as: "response", query: { sample: true },
          headers: { Accept: ${JSON.stringify(fixture.contentType)} }
        });
        if (!(response instanceof Response) || response.bodyUsed) throw new Error("Expected an unread Response");
        const reader = response.body.getReader();
        const received = new Uint8Array(${bytes.byteLength});
        let offset = 0;
        try {
          while (offset < received.length) {
            const { value, done } = await reader.read();
            if (done) throw new Error("Unexpected EOF");
            const prefix = value.subarray(0, received.length - offset);
            received.set(prefix, offset);
            offset += prefix.byteLength;
          }
        } finally {
          await reader.cancel();
        }
        return { status: response.status, contentType: response.headers.get("content-type"), bytes: [...received] };
      }`
    })

    expect(result.result?.isError).toBeFalsy()
    expect(JSON.parse(toolText(result))).toEqual({
      status: 200,
      contentType: fixture.contentType,
      bytes: [...bytes]
    })
    expect(authorization).toBe(`Bearer ${API_TOKEN}`)
    expect(accept).toBe(fixture.contentType)
    expect(query).toBe('true')
  })

  it.each(['application/json', 'application/octet-stream'])(
    'streams a %s body beyond 8 MiB without Content-Length or EOF',
    async (contentType) => {
      mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
      const path = `/accounts/${ACCOUNT_ID}/large-response`
      const size = 9 * 1024 * 1024
      let remaining = size
      const chunk = new Uint8Array(1024 * 1024).fill(0x20)
      const upstream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (remaining > 0) {
            remaining -= chunk.byteLength
            controller.enqueue(chunk)
          }
        }
      })
      server.use(
        http.get(
          `${API_BASE}${path}`,
          () => new HttpResponse(upstream, { headers: { 'Content-Type': contentType } })
        )
      )

      const result = await callTool(API_TOKEN, 'execute', {
        code: `async () => {
          const response = await cloudflare.request({ method: "GET", path: "${path}", as: "response" });
          const reader = response.body.getReader();
          let received = 0;
          try {
            while (received < ${size}) {
              const { value, done } = await reader.read();
              if (done) throw new Error("Unexpected EOF");
              received += value.byteLength;
            }
          } finally {
            await reader.cancel();
          }
          return received;
        }`,
        truncate: false
      })

      expect(result.result?.isError).toBeFalsy()
      expect(toolText(result)).toBe(String(size))
    }
  )

  it.each(['response', 'response.body'])(
    'asks code to consume %s before returning',
    async (value) => {
      mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
      server.use(http.get(`${API_BASE}/export`, () => HttpResponse.text('content')))

      const result = await callTool(API_TOKEN, 'execute', {
        code: `async () => {
        const response = await cloudflare.request({ method: "GET", path: "/export", as: "response" });
        return ${value};
      }`
      })

      expect(result.result?.isError).toBe(true)
      expect(toolText(result)).toContain('Return data from the response')
    }
  )

  it('throws a bounded HTTP error for an oversized JSON 403', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"' + 'x'.repeat(128 * 1024)))
      }
    })
    server.use(
      http.get(
        `${API_BASE}/oversized-error`,
        () =>
          new HttpResponse(upstream, {
            status: 403,
            headers: { 'Content-Type': 'application/json' }
          })
      )
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: 'async () => cloudflare.request({ method: "GET", path: "/oversized-error" })',
      truncate: false
    })

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('GET /oversized-error returned HTTP 403.')
    expect(toolText(result)).toContain('API error body exceeded 64 KiB')
  })
})

describe('execute: retries', () => {
  it('resends the request body when the Cloudflare API rate-limits a write', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const path = `/accounts/${ACCOUNT_ID}/workers/scripts/my-worker/secrets`
    const received: string[] = []
    server.use(
      http.put(`${API_BASE}${path}`, async ({ request }) => {
        received.push(await request.text())
        return received.length === 1
          ? HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
              status: 429,
              headers: { 'Retry-After': '1' }
            })
          : HttpResponse.json(cfSuccess({ name: 'API_KEY', type: 'secret_text' }))
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "PUT", path: "${path}", body: { name: "API_KEY", text: "s3cret", type: "secret_text" } })`
    })

    const text = toolText(result)
    expect(text).toContain('"success": true')
    expect(text).toContain('API_KEY')
    // GlobalOutbound retried the 429 with the same body, not an already-read stream.
    const body = JSON.stringify({ name: 'API_KEY', text: 's3cret', type: 'secret_text' })
    expect(received).toEqual([body, body])
  })
})

describe('execute: rate-limit waits', () => {
  it('returns the 429 at once when the API asks to wait longer than 5 seconds', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const path = `/accounts/${ACCOUNT_ID}/workers/scripts`
    let calls = 0
    server.use(
      http.get(`${API_BASE}${path}`, () => {
        calls++
        return HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
          status: 429,
          headers: { 'Retry-After': '30' }
        })
      })
    )

    const started = Date.now()
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "${path}" })`
    })

    // Retrying sooner than 30 s would only spend the user's quota on another 429.
    expect(calls).toBe(1)
    expect(Date.now() - started).toBeLessThan(3000)
    expect(toolText(result)).toContain('rate limited')
  })

  it('waits for the Ratelimit reset instead of retrying blindly', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const path = `/accounts/${ACCOUNT_ID}/workers/scripts`
    const resetAt = Date.now() + 2000
    let calls = 0
    server.use(
      http.get(`${API_BASE}${path}`, () => {
        calls++
        // Like the API: limited until the window resets, saying when in the Ratelimit header.
        const wait = Math.ceil((resetAt - Date.now()) / 1000)
        return wait > 0
          ? HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
              status: 429,
              headers: { Ratelimit: `"default";r=0;t=${wait}` }
            })
          : HttpResponse.json(cfSuccess([]))
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "${path}" })`
    })

    expect(toolText(result)).toContain('"success": true')
    // One wait for the reset, one retry; blind backoff retries early and needs more calls.
    expect(calls).toBe(2)
  })
})

describe('execute: GraphQL responses', () => {
  async function runGraphql(body: unknown, native = false): Promise<string> {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(http.post(`${API_BASE}/graphql`, () => HttpResponse.json(body as object)))
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { __typename } }" }${native ? ', as: "response"' : ''} })${native ? '.then(response => response.json())' : ''}`
    })
    return toolText(result)
  }

  it('returns a successful GraphQL response as the API sends it', async () => {
    const body = { data: { viewer: { __typename: 'Viewer' } } }
    expect(JSON.parse(await runGraphql(body))).toEqual(body)
  })

  it('returns a partial response, data and errors, as the API sends it', async () => {
    const body = {
      data: { viewer: null },
      errors: [{ message: 'boom', path: ['viewer', 'zones'], extensions: { code: 'X' } }]
    }
    expect(JSON.parse(await runGraphql(body))).toEqual(body)
  })

  it('throws "GraphQL error" on complete failure (no data, only errors)', async () => {
    const text = await runGraphql({ data: null, errors: [{ message: 'totally broken' }] })
    expect(text).toContain('GraphQL error')
    expect(text).toContain('totally broken')
  })

  it('leaves other GraphQL errors on the native response', async () => {
    const body = { data: null, errors: [{ message: 'totally broken' }] }
    expect(JSON.parse(await runGraphql(body, true))).toEqual(body)
  })

  it('preserves HTTP error details for non-2xx REST envelopes on /graphql', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.post(`${API_BASE}/graphql`, () =>
        HttpResponse.json(cfError([{ code: 10000, message: 'Authentication error' }]), {
          status: 401
        })
      )
    )
    const result = await callTool(API_TOKEN, 'execute', {
      code: 'async () => cloudflare.request({ method: "POST", path: "/graphql", body: { query: "{ viewer { __typename } }" } })'
    })
    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('Cloudflare API error: POST /graphql returned HTTP 401.')
    expect(text).toContain('Authentication error')
  })
})

describe('execute: no account resolved (multi-account user token)', () => {
  // A user token spanning >1 account: account_id can't be auto-resolved, so an
  // execute call without account_id binds no usable `accountId`.
  function mockMultiAccountUser() {
    mockIdentityProbe({
      user: { id: 'u1', email: 'u@example.com' },
      accounts: [
        { id: ACCOUNT_ID, name: 'Acc One' },
        { id: '00000000000000000000000000000002', name: 'Acc Two' }
      ]
    })
  }

  it('runs account-independent calls that never read accountId', async () => {
    mockMultiAccountUser()
    server.use(
      http.get(`${API_BASE}/accounts`, () =>
        HttpResponse.json(cfAccountsSuccess([{ id: ACCOUNT_ID, name: 'Acc One' }]))
      )
    )
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "/accounts" })`
    })
    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toContain('"success": true')
  })

  it("fails fast with the session's accounts when code reads the unset accountId", async () => {
    mockMultiAccountUser()
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts\` })`
    })
    const text = toolText(result)
    expect(text).toContain(
      "No account selected. Pass account_id with one of this session's accounts:"
    )
    expect(text).toContain(`- ${ACCOUNT_ID} (Acc One)`)
    expect(text).toContain('- 00000000000000000000000000000002 (Acc Two)')
    // Must not have silently produced an /accounts//... request.
    expect(text).not.toContain('/accounts//')
  })
})

describe('execute: account resolution', () => {
  const OTHER_ACCOUNT_ID = '00000000000000000000000000000002'
  const listWorkers =
    'async () => cloudflare.request({ method: "GET", path: `/accounts/${accountId}/workers/scripts` })'

  function mockUnauthorized(accountId: string) {
    server.use(
      http.get(`${API_BASE}/accounts/${accountId}/workers/scripts`, () =>
        HttpResponse.json(
          cfError([{ code: 9109, message: 'Unauthorized to access requested resource' }]),
          {
            status: 403
          }
        )
      )
    )
  }

  it("lists the session's accounts when a failed call used an unknown account_id", async () => {
    mockIdentityProbe({
      user: { id: 'u1', email: 'u@example.com' },
      accounts: [
        { id: ACCOUNT_ID, name: 'Acc One' },
        { id: OTHER_ACCOUNT_ID, name: 'Acc Two' }
      ]
    })
    mockUnauthorized('not-my-account')
    const result = await callTool(API_TOKEN, 'execute', {
      code: listWorkers,
      account_id: 'not-my-account'
    })
    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('"code": 9109')
    expect(text).toContain("account_id not-my-account is not one of this session's accounts:")
    expect(text).toContain(`- ${ACCOUNT_ID} (Acc One)`)
  })

  it("adds no account hint when a failed call used one of the session's accounts", async () => {
    mockIdentityProbe({
      user: { id: 'u1', email: 'u@example.com' },
      accounts: [
        { id: ACCOUNT_ID, name: 'Acc One' },
        { id: OTHER_ACCOUNT_ID, name: 'Acc Two' }
      ]
    })
    mockUnauthorized(OTHER_ACCOUNT_ID)
    const result = await callTool(API_TOKEN, 'execute', {
      code: listWorkers,
      account_id: OTHER_ACCOUNT_ID
    })
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).not.toContain('is not one of')
  })

  it('pre-sets accountId when the session has exactly one account', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const result = await callTool(API_TOKEN, 'execute', { code: 'async () => accountId' })
    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toContain(ACCOUNT_ID)
  })

  it('uses an explicit account_id over the auto-resolved account', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const result = await callTool(API_TOKEN, 'execute', {
      code: 'async () => accountId',
      account_id: OTHER_ACCOUNT_ID
    })
    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toContain(OTHER_ACCOUNT_ID)
  })
})

describe('search: the pinned spec, in the forge tools service', () => {
  // The API-token path resolves identity before any tool runs.
  beforeEach(() => mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] }))

  it('evaluates code against the pinned spec', async () => {
    const result = await callTool(API_TOKEN, 'search', {
      code: `async () => spec.paths['/accounts/{account_id}/workers/scripts'].get.summary`
    })
    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toContain('List Worker Scripts')
  })

  it("returns the code's error as the tool's error", async () => {
    const result = await callTool(API_TOKEN, 'search', {
      code: `async () => { throw new Error('no such product') }`
    })
    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).toContain('no such product')
  })

  it('has no network access (globalOutbound is null for search)', async () => {
    const result = await callTool(API_TOKEN, 'search', {
      code: `async () => { await fetch("https://api.cloudflare.com/client/v4/user"); return "should not reach" }`
    })
    // The search isolate cannot make outbound requests.
    expect(toolText(result)).not.toContain('should not reach')
    expect(result.result?.isError).toBe(true)
  })
})

describe('execute: rate limit holds', () => {
  const LIMITED = { 'Retry-After': '300', Ratelimit: '"rtwo_gw_apigw";r=0;t=300' }
  const bucket = `/accounts/${ACCOUNT_ID}/r2/buckets/b`

  /** Rate limit every GET of an object in the bucket, and collect the keys asked for. */
  async function limitObjects(headers: Record<string, string> = LIMITED): Promise<string[]> {
    const keys: string[] = []
    await seedSpec({
      '/accounts/{account_id}/r2/buckets': { get: { summary: 'List buckets' } },
      '/accounts/{account_id}/r2/buckets/{bucket_name}/objects/{object_name}': {
        get: { summary: 'Get object' }
      }
    })
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    server.use(
      http.get(`${API_BASE}${bucket}/objects/*`, ({ request }) => {
        keys.push(new URL(request.url).pathname.split('/objects/')[1]!)
        return HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
          status: 429,
          headers
        })
      })
    )
    return keys
  }

  it('tells the agent how long Cloudflare asks to wait', async () => {
    await limitObjects()

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "${bucket}/objects/a" })`
    })

    const text = toolText(result)
    expect(text).toContain(`GET ${bucket}/objects/a returned HTTP 429`)
    expect(text).toContain(
      'Cloudflare rate limited this request (limit "rtwo_gw_apigw") and asks to wait 300 seconds.'
    )
  })

  it('sends no more requests to the operation, even when the code catches the error', async () => {
    const keys = await limitObjects()

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const errors = [];
        for (const key of ["a", "dir/b.json", "c", "d"]) {
          try {
            await cloudflare.request({ method: "GET", path: "${bucket}/objects/" + key });
          } catch (error) {
            errors.push(error.message);
          }
        }
        return errors;
      }`
    })

    expect(keys).toEqual(['a'])
    const errors = JSON.parse(toolText(result)) as string[]
    expect(errors[0]).toContain('returned HTTP 429')
    expect(errors[1]).toContain(
      `Cloudflare API request not sent: GET ${bucket}/objects/dir/b.json.`
    )
    expect(errors[3]).toContain('limit \\"rtwo_gw_apigw\\"')
    expect(errors[3]).toMatch(/asks to wait (299|300) more seconds/)
  })

  it('still sends requests to other operations', async () => {
    await limitObjects()
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/r2/buckets`, () =>
        HttpResponse.json(cfSuccess({ buckets: [{ name: 'b' }] }))
      )
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        await cloudflare.request({ method: "GET", path: "${bucket}/objects/a" }).catch(() => {});
        return cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/r2/buckets" });
      }`
    })

    expect(toolText(result)).toContain('"name": "b"')
  })

  it('sends nothing more once the limit every endpoint shares is exhausted', async () => {
    await limitObjects({ 'Retry-After': '120', Ratelimit: '"default";r=0;t=120' })
    let scripts = 0
    server.use(
      http.get(`${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts`, () => {
        scripts++
        return HttpResponse.json(cfSuccess([]))
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        await cloudflare.request({ method: "GET", path: "${bucket}/objects/a" }).catch(() => {});
        return cloudflare.request({ method: "GET", path: "/accounts/${ACCOUNT_ID}/workers/scripts" });
      }`
    })

    expect(scripts).toBe(0)
    expect(toolText(result)).toContain('Cloudflare API request not sent: GET')
  })

  it('gives raw fetch the 429 with Retry-After for a request it does not send', async () => {
    const keys = await limitObjects()

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const url = "${API_BASE}${bucket}/objects/";
        await fetch(url + "a");
        const second = await fetch(url + "b");
        return { status: second.status, retryAfter: second.headers.get("Retry-After") };
      }`
    })

    expect(keys).toEqual(['a'])
    expect(JSON.parse(toolText(result))).toMatchObject({ status: 429 })
    expect(toolText(result)).toMatch(/"retryAfter": "(299|300)"/)
  })

  it('stops a run that keeps retrying a request the hold does not send', async () => {
    const keys = await limitObjects()

    const started = Date.now()
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const errors = [];
        for (;;) {
          try {
            return await cloudflare.request({ method: "GET", path: "${bucket}/objects/a" });
          } catch (error) {
            errors.push(error.message);
          }
        }
      }`
    })

    expect(keys).toEqual(['a'])
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result.result?.isError).toBe(true)
    const text = toolText(result)
    expect(text).toContain('This code was stopped')
    expect(text).toContain('1000 requests were not sent')
    expect(text).toContain('limit "rtwo_gw_apigw"')
  })

  it('slows down close to a limit instead of emptying it', async () => {
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const path = `/accounts/${ACCOUNT_ID}/workers/scripts`
    const times: number[] = []
    server.use(
      http.get(`${API_BASE}${path}`, () => {
        times.push(Date.now())
        // 10 requests a second, a reserve of 5 and 2 left: 3 short, so 300 ms.
        return HttpResponse.json(cfSuccess([]), {
          headers: { Ratelimit: '"default";r=2;t=10', 'Ratelimit-Policy': '"default";q=100;w=10' }
        })
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        await cloudflare.request({ method: "GET", path: "${path}" });
        return cloudflare.request({ method: "GET", path: "${path}" });
      }`
    })

    expect(toolText(result)).toContain('"success": true')
    expect(times).toHaveLength(2)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(250)
  })

  it('counts a wait that requests sent together share once', async () => {
    setWaitBudgetMs(1000)
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const path = `/accounts/${ACCOUNT_ID}/workers/scripts`
    let calls = 0
    server.use(
      http.get(`${API_BASE}${path}`, () => {
        calls++
        // 300 ms of pacing after every response.
        return HttpResponse.json(cfSuccess([]), {
          headers: { Ratelimit: '"default";r=2;t=10', 'Ratelimit-Policy': '"default";q=100;w=10' }
        })
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const get = () => cloudflare.request({ method: "GET", path: "${path}" });
        await get();
        return (await Promise.all([get(), get(), get(), get()])).length;
      }`
    })

    // The four wait out the same 300 ms: one wait of the budget's 1,000, not four,
    // with room for one that wakes late and waits out the next hold too.
    expect(toolText(result)).toBe('4')
    expect(calls).toBe(5)
  })

  it('stops pacing once the run has waited its budget, and says how far it got', async () => {
    setWaitBudgetMs(500)
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
    const path = `/accounts/${ACCOUNT_ID}/workers/scripts`
    let calls = 0
    server.use(
      http.get(`${API_BASE}${path}`, () => {
        calls++
        // 300 ms of pacing after every response.
        return HttpResponse.json(cfSuccess([]), {
          headers: { Ratelimit: '"default";r=2;t=10', 'Ratelimit-Policy': '"default";q=100;w=10' }
        })
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        let done = 0;
        try {
          for (let i = 0; i < 10; i++) {
            await cloudflare.request({ method: "GET", path: "${path}" });
            done++;
          }
        } catch (error) {
          return { done, error: error.message };
        }
      }`
    })

    // One wait fits the budget, a second would not.
    expect(calls).toBe(2)
    const { done, error } = JSON.parse(toolText(result)) as { done: number; error: string }
    expect(done).toBe(2)
    expect(error).toContain(`Cloudflare API request not sent: GET ${path}.`)
    expect(error).toContain("close to Cloudflare's rate limit")
    expect(error).toContain('Send the remaining requests in another call')
  })
})

describe('execute: rate-limited requests are sent again by the sandbox', () => {
  const bucket = `/accounts/${ACCOUNT_ID}/r2/buckets/b`
  const scripts = `/accounts/${ACCOUNT_ID}/workers/scripts`

  async function seedOperations(): Promise<void> {
    await seedSpec({
      '/accounts/{account_id}/r2/buckets/{bucket_name}/objects/{object_name}': {
        get: { summary: 'Get object' }
      },
      '/accounts/{account_id}/workers/scripts': { get: { summary: 'List scripts' } }
    })
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  }

  /** Answer every GET of the scripts list with a 429, and count them. */
  function refuseScripts(headers: Record<string, string>): { calls: number } {
    const seen = { calls: 0 }
    server.use(
      http.get(`${API_BASE}${scripts}`, () => {
        seen.calls++
        return HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
          status: 429,
          headers
        })
      })
    )
    return seen
  }

  it('holds every request when a 429 says the shared limit is exhausted too', async () => {
    await seedOperations()
    let scriptCalls = 0
    server.use(
      http.get(`${API_BASE}${bucket}/objects/*`, () =>
        HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
          status: 429,
          headers: {
            'Retry-After': '300',
            Ratelimit: '"rtwo_gw_apigw";r=0;t=300, "default";r=0;t=60'
          }
        })
      ),
      http.get(`${API_BASE}${scripts}`, () => {
        scriptCalls++
        return HttpResponse.json(cfSuccess([]))
      })
    )

    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        await cloudflare.request({ method: "GET", path: "${bucket}/objects/a" }).catch(() => {});
        return cloudflare.request({ method: "GET", path: "${scripts}" }).catch((e) => e.message);
      }`
    })

    // Cloudflare asked for 60 s on `default`, which every endpoint shares.
    expect(scriptCalls).toBe(0)
    expect(toolText(result)).toContain('Cloudflare API request not sent')
  })

  it("holds the run's other requests while a refused one waits to be sent again", async () => {
    await seedOperations()
    let refusedAt: number | undefined
    const otherAt: number[] = []
    server.use(
      http.get(`${API_BASE}${bucket}/objects/*`, () => {
        if (refusedAt !== undefined) return HttpResponse.json(cfSuccess({}))
        refusedAt = Date.now()
        return HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
          status: 429,
          headers: { 'Retry-After': '2', Ratelimit: '"default";r=0;t=2' }
        })
      }),
      http.get(`${API_BASE}${scripts}`, () => {
        otherAt.push(Date.now())
        return HttpResponse.json(cfSuccess([]))
      })
    )

    await callTool(API_TOKEN, 'execute', {
      code: `async () => Promise.all([
        cloudflare.request({ method: "GET", path: "${bucket}/objects/a" }),
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 500));
          return cloudflare.request({ method: "GET", path: "${scripts}" });
        })()
      ])`
    })

    expect(refusedAt).toBeDefined()
    expect(otherAt).toHaveLength(1)
    // Cloudflare asked every request under `default` to wait 2 s.
    expect(otherAt[0]! - refusedAt!).toBeGreaterThanOrEqual(2000)
  })

  it("counts the waits between attempts against the run's budget", async () => {
    setWaitBudgetMs(1000)
    await seedOperations()
    const seen = refuseScripts({ 'Retry-After': '1', Ratelimit: '"default";r=0;t=300' })

    const started = Date.now()
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => cloudflare.request({ method: "GET", path: "${scripts}" })`
    })

    // One wait of a second fits the budget; a second one would not, so the code gets the 429.
    expect(seen.calls).toBe(2)
    expect(Date.now() - started).toBeLessThan(2500)
    expect(toolText(result)).toContain(`GET ${scripts} returned HTTP 429`)
  })

  it('backs off after a 429 that gives no wait, within the budget and for the whole run', async () => {
    setWaitBudgetMs(1000)
    await seedOperations()
    // As D1, KV and URL Scanner answer: no Retry-After and no exhausted limit.
    const seen = refuseScripts({})

    const started = Date.now()
    const result = await callTool(API_TOKEN, 'execute', {
      code: `async () => {
        const errors = [];
        for (let i = 0; i < 5; i++) {
          await cloudflare.request({ method: "GET", path: "${scripts}" }).catch((e) => errors.push(e.message));
        }
        return errors;
      }`
    })

    // 1 s of backoff fits the budget and the 2 s after it does not. The other four
    // requests are then not sent: before, each slept through 7 s of retries of its own.
    expect(seen.calls).toBe(2)
    expect(Date.now() - started).toBeLessThan(3000)
    const errors = JSON.parse(toolText(result)) as string[]
    expect(errors[0]).toContain('returned HTTP 429')
    expect(errors[4]).toContain('Cloudflare API request not sent')
  })
})

describe('execute: requests sent together', () => {
  const bucket = `/accounts/${ACCOUNT_ID}/r2/buckets/b`

  async function seedObjects(): Promise<void> {
    await seedSpec({
      '/accounts/{account_id}/r2/buckets/{bucket_name}/objects/{object_key}': {
        get: { summary: 'Get object' }
      }
    })
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  }

  const getAll = (count: number) => `async () => {
    const keys = Array.from({ length: ${count} }, (_, i) => "dir/" + i + ".jpg");
    const results = await Promise.allSettled(
      keys.map((key) => cloudflare.request({ method: "GET", path: "${bucket}/objects/" + key }))
    );
    return {
      ok: results.filter((r) => r.status === "fulfilled").length,
      refused: results.filter((r) => r.status === "rejected" && r.reason.message.includes("returned HTTP 429")).length,
      notSent: results.filter((r) => r.status === "rejected" && r.reason.message.includes("request not sent")).length
    };
  }`

  it('has a bounded number in flight, and still answers them all', async () => {
    await seedObjects()
    let inFlight = 0
    let most = 0
    server.use(
      http.get(`${API_BASE}${bucket}/objects/*`, async () => {
        most = Math.max(most, ++inFlight)
        await new Promise((resolve) => setTimeout(resolve, 20))
        inFlight--
        return HttpResponse.json(cfSuccess({}))
      })
    )

    const result = await callTool(API_TOKEN, 'execute', { code: getAll(60) })

    expect(JSON.parse(toolText(result))).toEqual({ ok: 60, refused: 0, notSent: 0 })
    expect(most).toBeLessThanOrEqual(MOST_IN_FLIGHT)
    expect(most).toBeGreaterThan(1)
  })

  it('holds the rest of a batch once the first answers say the limit is exhausted', async () => {
    await seedObjects()
    let calls = 0
    server.use(
      http.get(`${API_BASE}${bucket}/objects/*`, () => {
        calls++
        // As R2 answers once its limit is spent.
        return HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), {
          status: 429,
          headers: { 'Retry-After': '300', Ratelimit: '"rtwo_gw_apigw";r=0;t=300' }
        })
      })
    )

    const result = await callTool(API_TOKEN, 'execute', { code: getAll(125) })

    // Before the cap all 125 were in flight before the first 429 came back, and all were refused.
    expect(calls).toBeLessThanOrEqual(MOST_IN_FLIGHT)
    const counts = JSON.parse(toolText(result)) as { refused: number; notSent: number }
    expect(counts.refused).toBe(calls)
    expect(counts.notSent).toBe(125 - calls)
  })
})
