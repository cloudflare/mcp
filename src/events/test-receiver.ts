// DO NOT MERGE. A throwaway subscriber for live MCP Events tests on a per-PR preview.
// It answers only on pr-<n>.mcp.cloudflare.com. POST echoes the verification challenge
// and keeps each delivery in KV for an hour; GET ?subscription=<id> returns them, so
// the test checks signatures itself. `?status=<code>` sets the answer to an event.

import type { CallbackResult } from './callback-outcome'

export const TEST_RECEIVER_PATH = '/events/test-receiver'
const PREVIEW_HOST = /^pr-\d+\.mcp\.cloudflare\.com$/
const SUBSCRIPTION_ID = /^sub_[a-f0-9]{64}$/
const MOST_KEPT_BYTES = 64 * 1024
const PREFIX = 'mcp-events-test-receiver:'

export function testReceiverEnabled(mcpResource: string): boolean {
  return PREVIEW_HOST.test(new URL(mcpResource).hostname)
}

const ATTEMPTS = 'mcp-events-preview-attempt:'

export async function recordPreviewAttempt(
  kv: KVNamespace,
  id: string,
  outcome: CallbackResult['outcome']
) {
  await kv.put(`${ATTEMPTS}${id}:${Date.now()}:${outcome}`, '1', { expirationTtl: 3600 })
}

export async function handleTestReceiver(request: Request, kv: KVNamespace): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'GET') {
    const subscription = url.searchParams.get('subscription') ?? ''
    if (!SUBSCRIPTION_ID.test(subscription)) {
      return new Response(null, { status: 400 })
    }
    if (url.searchParams.has('attempts')) {
      const prefix = `${ATTEMPTS}${subscription}:`
      const { keys } = await kv.list({ prefix })
      return Response.json(
        keys.map(({ name }) => name.slice(prefix.length)),
        {
          headers: { 'Cache-Control': 'no-store' }
        }
      )
    }
    const { keys } = await kv.list({ prefix: `${PREFIX}${subscription}:` })
    const deliveries = await Promise.all(keys.map(({ name }) => kv.get(name, 'json')))
    return Response.json({ deliveries: deliveries.filter(Boolean) })
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405 })
  }
  const body = (await request.text()).slice(0, MOST_KEPT_BYTES)
  const headers = Object.fromEntries(
    ['webhook-id', 'webhook-timestamp', 'webhook-signature', 'x-mcp-subscription-id'].map(
      (name) => [name, request.headers.get(name)]
    )
  )
  const subscription = headers['x-mcp-subscription-id'] ?? ''
  if (SUBSCRIPTION_ID.test(subscription)) {
    await kv.put(
      `${PREFIX}${subscription}:${Date.now()}:${crypto.randomUUID()}`,
      JSON.stringify({ receivedAt: Date.now(), headers, body }),
      { expirationTtl: 3600 }
    )
  }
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
  const status = Number(url.searchParams.get('status') ?? 204)
  return new Response(null, {
    status: Number.isInteger(status) && status >= 200 && status <= 599 ? status : 204
  })
}
