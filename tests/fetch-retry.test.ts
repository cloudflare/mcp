import { http, HttpResponse, type DefaultBodyType, type StrictRequest } from 'msw'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  fetchWithRetry,
  computeRetryDelay,
  serverRetryDelayMs,
  type RetryOptions
} from '../src/utils/fetch-retry'
import { server } from './setup/msw'

describe('computeRetryDelay', () => {
  // computeRetryDelay takes the resolved options without `caller`.
  const defaults: Required<Omit<RetryOptions, 'caller'>> = {
    maxRetries: 3,
    baseDelayMs: 1000,
    backoffFactor: 2,
    maxDelayMs: 30_000,
    jitter: false,
    retryRateLimited: true,
    retryNetworkErrors: true
  }

  it('computes exponential delays without jitter', () => {
    expect(computeRetryDelay(0, defaults)).toBe(1000) // 1000 * 2^0
    expect(computeRetryDelay(1, defaults)).toBe(2000) // 1000 * 2^1
    expect(computeRetryDelay(2, defaults)).toBe(4000) // 1000 * 2^2
    expect(computeRetryDelay(3, defaults)).toBe(8000) // 1000 * 2^3
  })

  it('caps delay at maxDelayMs', () => {
    expect(computeRetryDelay(5, defaults)).toBe(30_000) // 1000 * 2^5 = 32000, capped at 30000
  })

  it('honours a server-given wait exactly, with no jitter', () => {
    expect(computeRetryDelay(0, { ...defaults, jitter: true }, 5000)).toBe(5000)
    expect(computeRetryDelay(2, defaults, 0)).toBe(0)
  })

  it('does not retry when the server asks for longer than maxDelayMs', () => {
    // Retrying at 30s against a 60s wait only spends the same quota on another 429.
    expect(computeRetryDelay(0, defaults, 60_000)).toBeUndefined()
  })

  it('applies jitter between 50% and 100%', () => {
    const opts = { ...defaults, jitter: true }
    const results = new Set<number>()
    for (let i = 0; i < 50; i++) {
      const delay = computeRetryDelay(0, opts)
      expect(delay).toBeGreaterThanOrEqual(500)
      expect(delay).toBeLessThanOrEqual(1000)
      results.add(Math.round(delay))
    }
    // With 50 samples, we should get some variation
    expect(results.size).toBeGreaterThan(1)
  })
})

describe('serverRetryDelayMs', () => {
  const headers = (init: Record<string, string>) => new Headers(init)

  it('reads Retry-After as seconds or as an HTTP date', () => {
    expect(serverRetryDelayMs(headers({ 'Retry-After': '5' }))).toBe(5000)
    expect(serverRetryDelayMs(headers({ 'Retry-After': '0' }))).toBe(0)
    const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')
    expect(
      serverRetryDelayMs(headers({ 'Retry-After': 'Wed, 21 Oct 2026 07:28:12 GMT' }), now)
    ).toBe(12_000)
    expect(
      serverRetryDelayMs(headers({ 'Retry-After': 'Wed, 21 Oct 2026 07:27:00 GMT' }), now)
    ).toBe(0)
  })

  it("falls back to the Cloudflare API's Ratelimit reset for an exhausted limit", () => {
    expect(serverRetryDelayMs(headers({ Ratelimit: '"default";r=0;t=30' }))).toBe(30_000)
    // Quota left: no reason to wait for the reset.
    expect(serverRetryDelayMs(headers({ Ratelimit: '"default";r=50;t=30' }))).toBeUndefined()
    // Several limits: wait for every exhausted one.
    expect(serverRetryDelayMs(headers({ Ratelimit: '"burst";r=0;t=4, "default";r=0;t=120' }))).toBe(
      120_000
    )
    // Retry-After wins when both are present.
    expect(
      serverRetryDelayMs(headers({ 'Retry-After': '2', Ratelimit: '"default";r=0;t=30' }))
    ).toBe(2000)
  })

  it('ignores values it cannot read', () => {
    expect(serverRetryDelayMs(headers({ 'Retry-After': 'soon' }))).toBeUndefined()
    expect(serverRetryDelayMs(headers({ 'Retry-After': '-1' }))).toBeUndefined()
    expect(serverRetryDelayMs(headers({ 'Retry-After': '1.5' }))).toBeUndefined()
    expect(serverRetryDelayMs(headers({}))).toBeUndefined()
  })
})

/** A response MSW returns for one attempt, or `'network'` for a failed fetch. */
type Attempt =
  | number
  | Response
  | 'network'
  | ((request: StrictRequest<DefaultBodyType>) => Promise<Response | 'network'>)

/**
 * Serves `attempts` in order for every method on `url`, repeating the last one
 * once they run out, and returns the number of requests seen so far.
 */
function respondInSequence(url: string, ...attempts: Attempt[]): { calls: () => number } {
  let calls = 0
  server.use(
    http.all(url, async ({ request }) => {
      const attempt = attempts[Math.min(calls, attempts.length - 1)]
      calls++
      const result =
        typeof attempt === 'function'
          ? await attempt(request)
          : typeof attempt === 'number'
            ? new Response(attempt === 429 ? 'rate limited' : 'body', { status: attempt })
            : attempt
      // Clone so a repeated last attempt doesn't hand out an already-read body.
      return result === 'network' ? HttpResponse.error() : result.clone()
    })
  )
  return { calls: () => calls }
}

const TEST_URL = 'https://api.example.com/test'

describe('fetchWithRetry', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns immediately on 200', async () => {
    const api = respondInSequence(TEST_URL, 200)

    const result = await fetchWithRetry(TEST_URL)

    expect(result.status).toBe(200)
    expect(api.calls()).toBe(1)
  })

  it('returns immediately on non-429 errors (e.g. 401)', async () => {
    const api = respondInSequence(TEST_URL, 401)

    const result = await fetchWithRetry(TEST_URL)

    expect(result.status).toBe(401)
    expect(api.calls()).toBe(1)
  })

  it('logs caller and url when retrying 429s', async () => {
    respondInSequence('https://api.example.com/accounts', 429, 200)

    const result = await fetchWithRetry('https://api.example.com/accounts', undefined, {
      maxRetries: 1,
      baseDelayMs: 1,
      jitter: false,
      caller: 'oauth_callback_identity_probe'
    })

    expect(result.status).toBe(200)
    expect(warnSpy).toHaveBeenCalledWith(
      'fetchWithRetry: 429 caller=oauth_callback_identity_probe url=https://api.example.com/accounts on attempt 1/2, retrying in 1ms'
    )
  })

  it('retries on 429 and succeeds', async () => {
    const api = respondInSequence(TEST_URL, 429, 200)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 3,
      baseDelayMs: 10, // fast for tests
      jitter: false
    })

    expect(result.status).toBe(200)
    expect(api.calls()).toBe(2)
  })

  it('logs an error after exhausting 429 retries', async () => {
    respondInSequence('https://api.example.com/accounts', 429)

    const result = await fetchWithRetry('https://api.example.com/accounts', undefined, {
      maxRetries: 0
    })

    expect(result.status).toBe(429)
    expect(errorSpy).toHaveBeenCalledWith(
      'fetchWithRetry: failed url=https://api.example.com/accounts after 1 attempts with status 429'
    )
  })

  it('logs the rate-limit headers of the 429 it gives up on', async () => {
    server.use(
      http.get('https://api.example.com/accounts', () =>
        HttpResponse.json(
          {},
          {
            status: 429,
            headers: {
              'Retry-After': '1',
              Ratelimit: '"default";r=0;t=300',
              'Ratelimit-Policy': '"default";q=1200;w=300',
              'cf-ray': '8f1a2b3c4d5e6f70-LHR'
            }
          }
        )
      )
    )

    await fetchWithRetry('https://api.example.com/accounts', undefined, {
      maxRetries: 0,
      caller: 'api_token_identity_probe'
    })

    expect(errorSpy).toHaveBeenCalledWith(
      'fetchWithRetry: failed caller=api_token_identity_probe url=https://api.example.com/accounts after 1 attempts with status 429 retry-after=1 ratelimit="default";r=0;t=300 ratelimit-policy="default";q=1200;w=300 ray=8f1a2b3c4d5e6f70-LHR'
    )
  })

  it('returns a 429 at once when the caller waits out rate limits itself', async () => {
    const api = respondInSequence(TEST_URL, 429, 200)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      retryRateLimited: false,
      caller: 'codemode_execute_tool_call'
    })

    expect(result.status).toBe(429)
    expect(api.calls()).toBe(1)
    expect(warnSpy).toHaveBeenCalledWith(
      'fetchWithRetry: 429 caller=codemode_execute_tool_call url=https://api.example.com/test, not retried here'
    )
  })

  it('returns last 429 response after exhausting retries', async () => {
    const api = respondInSequence(TEST_URL, 429)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 2,
      baseDelayMs: 10,
      jitter: false
    })

    expect(result.status).toBe(429)
    // 1 initial + 2 retries = 3 total
    expect(api.calls()).toBe(3)
  })

  it('retries on network errors and succeeds', async () => {
    const api = respondInSequence(TEST_URL, 'network', 200)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 3,
      baseDelayMs: 10,
      jitter: false
    })

    expect(result.status).toBe(200)
    expect(api.calls()).toBe(2)
  })

  it('logs an error after exhausting network retries', async () => {
    respondInSequence('https://api.example.com/accounts', 'network')

    const failure = await fetchWithRetry('https://api.example.com/accounts', undefined, {
      maxRetries: 0
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(TypeError)
    expect(errorSpy).toHaveBeenCalledWith(
      'fetchWithRetry: failed url=https://api.example.com/accounts after 1 attempts',
      failure
    )
  })

  it('throws after exhausting retries on network errors', async () => {
    const api = respondInSequence(TEST_URL, 'network')

    await expect(
      fetchWithRetry(TEST_URL, undefined, {
        maxRetries: 1,
        baseDelayMs: 10,
        jitter: false
      })
    ).rejects.toThrow(TypeError)

    // 1 initial + 1 retry = 2 total
    expect(api.calls()).toBe(2)
  })

  it('does not retry a request its signal aborted, so a timeout is a hard limit', async () => {
    // sandmich's review of #454: an aborted fetch was retried with backoff, and each retry
    // failed at once and slept again, so a 10 s timeout took 15.7 s.
    const api = respondInSequence(TEST_URL, () => new Promise<Response>(() => {}))
    const started = Date.now()

    const failure = await fetchWithRetry(
      TEST_URL,
      { signal: AbortSignal.timeout(50) },
      {
        maxRetries: 3,
        baseDelayMs: 1000,
        jitter: false
      }
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(DOMException)
    expect(Date.now() - started).toBeLessThan(900)
    expect(api.calls()).toBe(1)
  })

  it('stops waiting after a 429 as soon as the signal aborts, and returns that 429', async () => {
    // sandmich's review: throwing the abort here turned a known 429 into an anonymous error, so
    // the caller could no longer say how long to wait.
    const api = respondInSequence(
      TEST_URL,
      new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } })
    )
    const controller = new AbortController()
    const started = Date.now()

    const pending = fetchWithRetry(TEST_URL, { signal: controller.signal }, { maxRetries: 3 })
    setTimeout(() => controller.abort(new Error('cancelled')), 50)
    const response = await pending

    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('5')
    expect(Date.now() - started).toBeLessThan(900)
    expect(api.calls()).toBe(1)
  })

  it('sends a request once and rethrows a network error without retrying, when told the request may have landed', async () => {
    const api = respondInSequence(TEST_URL, 'network', 200)

    const failure = await fetchWithRetry(
      TEST_URL,
      { method: 'POST', body: '{}' },
      { maxRetries: 3, baseDelayMs: 10, jitter: false, retryNetworkErrors: false }
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(TypeError)
    expect(api.calls()).toBe(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not retried'))
  })

  it('does not retry a network error after a 429 retry either, when told the request may have landed', async () => {
    const api = respondInSequence(TEST_URL, 429, 'network', 200)

    const failure = await fetchWithRetry(
      TEST_URL,
      { method: 'POST', body: '{}' },
      { maxRetries: 3, baseDelayMs: 10, jitter: false, retryNetworkErrors: false }
    ).catch((error: unknown) => error)

    // The 429 is retried (nothing landed); the network error on the retry is not.
    expect(failure).toBeInstanceOf(TypeError)
    expect(api.calls()).toBe(2)
  })

  it('passes through request init options and injects User-Agent', async () => {
    let received:
      | { method: string; authorization: string | null; userAgent: string | null; body: string }
      | undefined
    respondInSequence(TEST_URL, async (request) => {
      received = {
        method: request.method,
        authorization: request.headers.get('Authorization'),
        userAgent: request.headers.get('User-Agent'),
        body: await request.text()
      }
      return new Response('ok', { status: 200 })
    })

    await fetchWithRetry(TEST_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
      body: '{"key":"value"}'
    })

    expect(received).toEqual({
      method: 'POST',
      authorization: 'Bearer token',
      userAgent: 'cloudflare-mcp (+https://github.com/cloudflare/mcp)',
      body: '{"key":"value"}'
    })
  })

  it('respects Retry-After header from 429 response', async () => {
    respondInSequence(
      TEST_URL,
      new Response('rate limited', { status: 429, headers: { 'Retry-After': '1' } }),
      200
    )

    const start = Date.now()
    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 3,
      baseDelayMs: 10, // would be 10ms without Retry-After
      jitter: false
    })

    const elapsed = Date.now() - start
    expect(result.status).toBe(200)
    // Retry-After: 1 means 1000ms minimum
    expect(elapsed).toBeGreaterThanOrEqual(900) // allow small timing variance
  })

  it('returns the 429 at once when the server asks to wait beyond maxDelayMs', async () => {
    const api = respondInSequence(
      'https://api.example.com/user',
      new Response('rate limited', { status: 429, headers: { 'Retry-After': '300' } })
    )

    const result = await fetchWithRetry('https://api.example.com/user', undefined, {
      caller: 'probe'
    })

    expect(result.status).toBe(429)
    expect(result.headers.get('Retry-After')).toBe('300')
    expect(api.calls()).toBe(1)
    expect(warnSpy).toHaveBeenCalledWith(
      'fetchWithRetry: 429 caller=probe url=https://api.example.com/user on attempt 1/4, not retrying: the server asks for 300s retry-after=300'
    )
  })

  it('waits for the Ratelimit reset when there is no Retry-After', async () => {
    respondInSequence(
      TEST_URL,
      new Response('rate limited', { status: 429, headers: { Ratelimit: '"default";r=0;t=1' } }),
      200
    )

    const start = Date.now()
    const result = await fetchWithRetry(TEST_URL, undefined, { baseDelayMs: 10 })

    expect(result.status).toBe(200)
    expect(Date.now() - start).toBeGreaterThanOrEqual(900)
    expect(warnSpy).toHaveBeenCalledWith(
      'fetchWithRetry: 429 url=https://api.example.com/test on attempt 1/4, retrying in 1000ms ratelimit="default";r=0;t=1'
    )
  })

  it('by default honours a server-given wait of up to 5 seconds', async () => {
    const api = respondInSequence(
      TEST_URL,
      new Response('rate limited', { status: 429, headers: { 'Retry-After': '6' } })
    )

    // 6s is over the 5s default: no wait, the 429 goes straight back with its Retry-After.
    const result = await fetchWithRetry(TEST_URL)

    expect(result.status).toBe(429)
    expect(api.calls()).toBe(1)
  })

  it('keeps all three backoff retries when the server gives no wait', async () => {
    const api = respondInSequence(TEST_URL, 429)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      baseDelayMs: 1,
      jitter: false
    })

    expect(result.status).toBe(429)
    expect(api.calls()).toBe(4)
  })

  it('handles mixed network errors and 429s', async () => {
    const api = respondInSequence(TEST_URL, 'network', 429, 200)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 3,
      baseDelayMs: 10,
      jitter: false
    })

    expect(result.status).toBe(200)
    expect(api.calls()).toBe(3)
  })

  it('returns 429 if last response was 429 even after network errors', async () => {
    const api = respondInSequence(TEST_URL, 'network', 429)

    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 1,
      baseDelayMs: 10,
      jitter: false
    })

    expect(result.status).toBe(429)
    expect(api.calls()).toBe(2)
  })

  it('retries a Request with a body after a 429 without consuming it', async () => {
    const bodies: string[] = []
    respondInSequence(TEST_URL, async (request) => {
      bodies.push(await request.text())
      return bodies.length === 1
        ? new Response('rate limited', { status: 429 })
        : new Response('ok', { status: 200 })
    })

    const request = new Request(TEST_URL, {
      method: 'POST',
      body: '{"key":"value"}'
    })
    const result = await fetchWithRetry(request, undefined, {
      maxRetries: 3,
      baseDelayMs: 1,
      jitter: false
    })

    expect(result.status).toBe(200)
    expect(bodies).toEqual(['{"key":"value"}', '{"key":"value"}'])
  })

  it('retries a Request with a body after a network error', async () => {
    const bodies: string[] = []
    respondInSequence(
      TEST_URL,
      async (request) => {
        await request.text()
        return 'network'
      },
      async (request) => {
        bodies.push(await request.text())
        return new Response('ok', { status: 200 })
      }
    )

    const request = new Request(TEST_URL, {
      method: 'POST',
      body: '{"key":"value"}'
    })
    const result = await fetchWithRetry(request, undefined, {
      maxRetries: 1,
      baseDelayMs: 1,
      jitter: false
    })

    expect(result.status).toBe(200)
    expect(bodies).toEqual(['{"key":"value"}'])
  })

  it('does not retry a Request whose own signal is already aborted', async () => {
    const api = respondInSequence(TEST_URL, 200)
    const controller = new AbortController()
    controller.abort(new DOMException('cancelled', 'AbortError'))

    const request = new Request(TEST_URL, { signal: controller.signal })
    await expect(
      fetchWithRetry(request, undefined, { maxRetries: 3, baseDelayMs: 1, jitter: false })
    ).rejects.toThrow()

    expect(api.calls()).toBe(0)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('cancels the discarded 429 response body before retrying', async () => {
    let cancelled = false
    let attempts = 0
    server.use(
      http.get(TEST_URL, () => {
        attempts++
        if (attempts === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('rate limited'))
            },
            cancel() {
              cancelled = true
            }
          })
          return new Response(stream, { status: 429 })
        }
        return new Response('ok', { status: 200 })
      })
    )

    const result = await fetchWithRetry(TEST_URL, undefined, {
      maxRetries: 2,
      baseDelayMs: 1,
      jitter: false
    })

    expect(result.status).toBe(200)
    expect(cancelled).toBe(true)
  })

  it('preserves tuple-array init.headers and overrides lowercase user-agent', async () => {
    let authHeader: string | null = null
    let userAgent: string | null = null
    respondInSequence(TEST_URL, async (request) => {
      authHeader = request.headers.get('authorization')
      userAgent = request.headers.get('user-agent')
      return new Response('ok', { status: 200 })
    })

    await fetchWithRetry(TEST_URL, {
      headers: [
        ['Authorization', 'Bearer secret-token'],
        ['user-agent', 'custom-agent']
      ]
    })

    expect(authHeader).toBe('Bearer secret-token')
    expect(userAgent).not.toContain('custom-agent')
  })
})
