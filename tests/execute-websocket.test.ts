import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { API_BASE, mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { callTool, toolText } from './helpers/mcp'

const ACCOUNT_ID = '00000000000000000000000000000001'
const API_TOKEN = 'test-api-token-execute-websocket'
const TAIL_URL = 'wss://tail.developers.workers.dev/abc123/ws?secret=1'

afterEach(() => clearKv(env.OAUTH_KV))

/** Run `code` in execute and return the tool result. */
function run(code: string) {
  mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Acc' }] })
  return callTool(API_TOKEN, 'execute', { code })
}

/**
 * Run code that constructs a WebSocket to `url`, a fixed test URL with no quotes, and
 * returns "constructed".
 */
function openWebSocket(url: string, protocol?: string) {
  const protocolArg = protocol ? `, "${protocol}"` : ''
  return run(`async () => { new WebSocket("${url}"${protocolArg}); return "constructed"; }`)
}

// GlobalOutbound refuses an upgrade outside the API base with a 403 whose body
// says why, but a WebSocket drops that body: the code saw the 403 without the reason.
describe('execute: new WebSocket()', () => {
  it('throws for a Workers live tail URL, naming its host, the API base and what to use instead', async () => {
    const result = await openWebSocket(TAIL_URL, 'trace-v1')

    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('WebSocket not opened')
    expect(text).toContain('wss://tail.developers.workers.dev')
    expect(text).toContain(API_BASE)
    expect(text).toContain('POST /accounts/{account_id}/workers/observability/telemetry/query')
    expect(text).not.toContain('abc123')
    expect(text).not.toContain('secret=1')
  })

  it('throws for a URL object with no protocols, marked as a policy refusal that was not sent', async () => {
    const result = await run(`async () => {
      try {
        new WebSocket(new URL("${TAIL_URL}"));
        return "constructed";
      } catch (e) {
        return { message: e.message, errorKind: e.errorKind, notSent: e.notSent };
      }
    }`)

    const caught = JSON.parse(toolText(result))
    expect(caught).toMatchObject({ errorKind: 'policy_refused', notSent: true })
    expect(caught.message).toContain('wss://tail.developers.workers.dev is outside it')
  })

  it('names another host without the live tail hint', async () => {
    const result = await openWebSocket('wss://example.com/socket')

    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('wss://example.com is outside it')
    expect(text).not.toContain('live tail')
  })

  it('throws for the API host outside the API base, without the path', async () => {
    const apiOrigin = new URL(API_BASE).origin.replace(/^http/, 'ws')
    const result = await openWebSocket(`${apiOrigin}/client/v3/secret-path`)

    const text = toolText(result)
    expect(result.result?.isError).toBe(true)
    expect(text).toContain('this path is outside it')
    expect(text).not.toContain('secret-path')
  })

  it('leaves a URL that is not ws: or wss: to the native constructor', async () => {
    const result = await openWebSocket('ftp://example.com/x')

    expect(result.result?.isError).toBe(true)
    expect(toolText(result)).not.toContain('WebSocket not opened')
  })

  it('constructs a WebSocket under the API base', async () => {
    const apiBase = API_BASE.replace(/^http/, 'ws')
    const result = await openWebSocket(`${apiBase}/accounts/${ACCOUNT_ID}/some/socket`, 'trace-v1')

    expect(result.result?.isError).toBeFalsy()
    expect(toolText(result)).toContain('constructed')
  })
})
