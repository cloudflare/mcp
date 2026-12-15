import { env } from 'cloudflare:workers'
import fc from 'fast-check'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { MOST_IN_FLIGHT, MOST_UNSENT_REQUESTS, setWaitBudgetMs } from '../src/rate-limit'
import { API_BASE, cfError, cfSuccess, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { callTool, toolText } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'
import { server } from './setup/msw'

/**
 * Properties of the rate limit holds in an `execute` run, over random workloads.
 *
 * Each one is an invariant a past change broke (#391 reverted in #395, then
 * #396, #409, #411, #412). The run is the real one: the sandbox's fetch wrapper
 * in src/tools/execute.ts behind the real GlobalOutbound, with MSW as the API.
 * The properties only look at what reaches the API and what the code gets back.
 */

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'test-api-token-rate-limit-properties'
const BUCKET = `/accounts/${ACCOUNT_ID}/r2/buckets/b`
const SCRIPTS = `/accounts/${ACCOUNT_ID}/workers/scripts`

afterEach(async () => {
  setWaitBudgetMs()
  await clearKv(env.OAUTH_KV)
  await clearSpec()
})

async function seed(): Promise<void> {
  await seedSpec({
    '/accounts/{account_id}/r2/buckets/{bucket_name}/objects/{object_name}': {
      get: { summary: 'Get object' }
    },
    '/accounts/{account_id}/workers/scripts': { get: { summary: 'List scripts' } }
  })
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
}

const refused = (headers: Record<string, string>) =>
  HttpResponse.json(cfError([{ code: 10429, message: 'rate limited' }]), { status: 429, headers })

/** A 429 that asks for longer than a run waits, from R2's own limit or the shared one. */
const longRefusal = (limit: 'rtwo_gw_apigw' | 'default') =>
  refused({ 'Retry-After': '300', Ratelimit: `"${limit}";r=0;t=300` })

/** Code that sends `paths` together and counts how each ended. */
const sendTogether = (paths: Array<string>) => `async () => {
  const results = await Promise.allSettled(
    ${JSON.stringify(paths)}.map((path) => cloudflare.request({ method: "GET", path }))
  );
  return {
    ok: results.filter((r) => r.status === "fulfilled").length,
    refused: results.filter((r) => r.status === "rejected" && r.reason.message.includes("returned HTTP 429")).length,
    notSent: results.filter((r) => r.status === "rejected" && r.reason.message.includes("request not sent")).length
  };
}`

interface Counts {
  ok: number
  refused: number
  notSent: number
}

// Each property runs the real execute path many times: one alone takes up to ~6 s, so a busy CI run
// with every file in parallel could pass the 15 s default.
const PROPERTY_TIMEOUT_MS = 60_000

describe('execute rate limit holds: properties', () => {
  // #411: every request of a Promise.all was in flight before the first 429
  // came back, so a hold reached none of them (limited=125 not_sent=0).
  it(
    'a hold reaches every request not yet sent: at most MOST_IN_FLIGHT are refused',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom('object', 'script'), {
            minLength: 1,
            maxLength: 120,
            size: 'max'
          }),
          fc.constantFrom('rtwo_gw_apigw' as const, 'default' as const),
          fc.integer({ min: 0, max: 15 }),
          async (kinds, limit, latencyMs) => {
            server.resetHandlers()
            await seed()
            const api = { inFlight: 0, most: 0, objects: 0, scripts: 0 }
            const answer = async (refuse: boolean) => {
              api.most = Math.max(api.most, ++api.inFlight)
              await new Promise((resolve) => setTimeout(resolve, latencyMs))
              api.inFlight--
              return refuse ? longRefusal(limit) : HttpResponse.json(cfSuccess({}))
            }
            server.use(
              http.get(`${API_BASE}${BUCKET}/objects/*`, () => (api.objects++, answer(true))),
              http.get(`${API_BASE}${SCRIPTS}`, () => (api.scripts++, answer(false)))
            )
            const paths = kinds.map((kind, i) =>
              kind === 'object' ? `${BUCKET}/objects/dir/${i}.jpg` : SCRIPTS
            )

            const result = await callTool(API_TOKEN, 'execute', { code: sendTogether(paths) })
            const counts = JSON.parse(toolText(result)) as Counts
            const objects = kinds.filter((kind) => kind === 'object').length

            // Never more in flight than the cap.
            expect(api.most).toBeLessThanOrEqual(MOST_IN_FLIGHT)
            // The R2 refusals the API saw are the ones the code got back, and no more than the cap.
            expect(api.objects).toBeLessThanOrEqual(MOST_IN_FLIGHT)
            expect(counts.refused).toBe(api.objects)
            // Every request is answered: sent and answered, refused, or held and not sent.
            expect(counts.ok + counts.refused + counts.notSent).toBe(kinds.length)
            if (limit === 'rtwo_gw_apigw') {
              // R2's limit holds R2 objects only: every script list is sent.
              expect(api.scripts).toBe(kinds.length - objects)
              expect(counts.notSent).toBe(objects - api.objects)
            }
          }
        ),
        { numRuns: 10 }
      )
    },
    PROPERTY_TIMEOUT_MS
  )

  // #391 (reverted in #395): a held request is answered without I/O, so code
  // that retried it in a loop spun until the Worker ran out of memory.
  it(
    'a run that keeps retrying held requests is stopped, and sends nothing more',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 3 }),
          fc.integer({ min: MOST_UNSENT_REQUESTS + 1, max: MOST_UNSENT_REQUESTS + 400 }),
          async (loops, tries) => {
            server.resetHandlers()
            await seed()
            let calls = 0
            server.use(
              http.get(`${API_BASE}${BUCKET}/objects/*`, () => {
                calls++
                return longRefusal('rtwo_gw_apigw')
              })
            )
            // `loops` branches retry until `tries` is spent, so the run goes past the
            // most "not sent" answers it may have unless it is stopped.
            const code = `async () => {
            const perLoop = Math.ceil(${tries} / ${loops}) + 1;
            await Promise.all(Array.from({ length: ${loops} }, async (_, i) => {
              for (let n = 0; n < perLoop; n++) {
                try { await cloudflare.request({ method: "GET", path: "${BUCKET}/objects/" + i }); } catch {}
              }
            }));
            return "finished";
          }`

            const result = await callTool(API_TOKEN, 'execute', { code })

            expect(result.result?.isError).toBe(true)
            expect(toolText(result)).toContain('This code was stopped')
            // Only each loop's first request reached the API: every later one was held.
            expect(calls).toBeLessThanOrEqual(loops)
          }
        ),
        { numRuns: 4 }
      )
    },
    PROPERTY_TIMEOUT_MS
  )

  // #396: requests sent together wait out the same hold at the same time, which
  // is one wait for the run's budget, not one each.
  it(
    'requests waiting out the same hold spend the wait budget once',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 2, max: 20 }),
          fc.integer({ min: 1, max: 3 }),
          async (count, windowSeconds) => {
            server.resetHandlers()
            await seed()
            // The shared bucket of 10 is empty and refills one request every
            // windowSeconds / 10: a pacing hold of 100 ms per window second on every request.
            const holdMs = 100 * windowSeconds
            setWaitBudgetMs(holdMs * 1.5)
            server.use(
              http.get(`${API_BASE}${SCRIPTS}`, () =>
                HttpResponse.json(cfSuccess([]), {
                  headers: {
                    Ratelimit: '"default";r=0;t=1',
                    'Ratelimit-Policy': `"default";q=10;w=${windowSeconds}`
                  }
                })
              ),
              http.get(`${API_BASE}${BUCKET}/objects/*`, () => HttpResponse.json(cfSuccess({})))
            )
            const code = `async () => {
            await cloudflare.request({ method: "GET", path: "${SCRIPTS}" });
            return (${sendTogether(Array.from({ length: count }, (_, i) => `${BUCKET}/objects/${i}`))})();
          }`

            const result = await callTool(API_TOKEN, 'execute', { code })

            expect(JSON.parse(toolText(result))).toEqual({ ok: count, refused: 0, notSent: 0 })
          }
        ),
        { numRuns: 6 }
      )
    },
    PROPERTY_TIMEOUT_MS
  )
})
