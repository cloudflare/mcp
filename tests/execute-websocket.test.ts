import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { API_BASE, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { callTool, toolText } from './helpers/mcp'

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'test-api-token-execute-websocket'

afterEach(() => clearKv(env.OAUTH_KV))

/** Run code that opens a WebSocket to `url` and reports how it went. */
function openWebSocket(url: string) {
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  return callTool(API_TOKEN, 'execute', {
    code: `async () => {
      const ws = new WebSocket(${JSON.stringify(url)}, "trace-v1");
      return "constructed";
    }`
  })
}

// GlobalOutbound refuses an upgrade outside the API base with a 403 whose body
// says why, but a WebSocket drops that body: the code saw only an error event.
describe('execute: new WebSocket()', () => {
  it('throws for a Workers live tail URL, naming its host, the API base and what to use instead', async () => {
    const result = await openWebSocket('wss://tail.developers.workers.dev/abc123/ws?secret=1')

    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('WebSocket not opened')
    expect(text).toContain('wss://tail.developers.workers.dev')
    expect(text).toContain(API_BASE)
    expect(text).toContain('POST /accounts/{account_id}/workers/observability/telemetry/query')
    expect(text).not.toContain('abc123')
    expect(text).not.toContain('secret=1')
  })

  it('throws for the API host outside the API base, without the path', async () => {
    const apiOrigin = new URL(API_BASE).origin.replace(/^http/, 'ws')
    const result = await openWebSocket(`${apiOrigin}/client/v3/secret-path`)

    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('this path is outside it')
    expect(text).not.toContain('secret-path')
  })

  it('leaves a WebSocket under the API base to connect', async () => {
    const apiBase = API_BASE.replace(/^http/, 'ws')
    const result = await openWebSocket(`${apiBase}/accounts/${ACCOUNT_ID}/some/socket`)

    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toContain('constructed')
  })
})
