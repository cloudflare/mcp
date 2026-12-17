// DO NOT MERGE. A throwaway subscriber for live MCP Events tests on a per-PR preview.
// It answers only on pr-<n>.mcp.cloudflare.com, echoes the verification challenge and
// logs each delivery whole, so the test reads it with `wrangler tail` and checks the
// signature itself. `?status=<code>` sets the answer to an event, to test ANS retries.

export const TEST_RECEIVER_PATH = '/events/test-receiver'
const PREVIEW_HOST = /^pr-\d+\.mcp\.cloudflare\.com$/
const MOST_LOGGED_BYTES = 64 * 1024

export function testReceiverEnabled(mcpResource: string): boolean {
  return PREVIEW_HOST.test(new URL(mcpResource).hostname)
}

export async function handleTestReceiver(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405 })
  }
  const body = (await request.text()).slice(0, MOST_LOGGED_BYTES)
  const headers = Object.fromEntries(
    ['webhook-id', 'webhook-timestamp', 'webhook-signature', 'x-mcp-subscription-id'].map(
      (name) => [name, request.headers.get(name)]
    )
  )
  console.log(JSON.stringify({ event: 'mcp_events_test_receiver', headers, body }))
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return new Response(null, { status: 400 })
  }
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'type' in parsed &&
    parsed.type === 'verification' &&
    'challenge' in parsed &&
    typeof parsed.challenge === 'string'
  ) {
    return Response.json({ challenge: parsed.challenge })
  }
  const status = Number(new URL(request.url).searchParams.get('status') ?? 204)
  return new Response(null, {
    status: Number.isInteger(status) && status >= 200 && status <= 599 ? status : 204
  })
}
