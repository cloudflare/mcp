import { createContext, createServer, tool, withPrincipal } from '@cloudflare/mcp'
import type { EventServer, Source } from '@cloudflare/mcp'
import { eventsOf } from '@cloudflare/mcp/beta/events'
import type { EventRuntime } from '@cloudflare/mcp/beta/events'
import { z } from 'zod'
import { createEvents, kCaller, sanitizeScopeTokens } from './events.ts'
import type { CallerIdentity, CreateEventsOptions, ExampleEvents } from './events.ts'

export const SERVER_NAME = 'mcp-events-example'

export interface CreateEventsServerOptions extends CreateEventsOptions {
  /** Omit to default to `memoryEventRuntime()` for local dev and unit tests. */
  readonly eventRuntime?: EventRuntime
}

const inboundAlertSchema = z.object({
  correlationId: z.string().min(1),
  accountId: z.string().min(1),
  service: z.string().min(1),
  severity: z.enum(['info', 'warning', 'critical']),
  summary: z.string().min(1),
  firedAt: z.string().datetime().optional()
})

const revokeBodySchema = z.object({
  principal: z.string().min(1),
  event: z.string().min(1).optional(),
  reason: z.string().min(1).optional()
})

const utf8Encoder = new TextEncoder()

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', utf8Encoder.encode(a)),
    crypto.subtle.digest('SHA-256', utf8Encoder.encode(b))
  ])
  const bytesA = new Uint8Array(hashA)
  const bytesB = new Uint8Array(hashB)
  let diff = 0
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i]! ^ bytesB[i]!
  }
  return diff === 0
}

interface OrderRecord {
  readonly orderId: string
  readonly status: 'placed' | 'paid' | 'fulfilled' | 'cancelled'
  readonly version: number
  readonly updatedAt: string
  readonly notes?: string
}

/**
 * Builds the infrastructure-neutral MCP server (zero Cloudflare Workers binding imports).
 * Tools publish thin "doorbell" events via `eventsOf(ctx).publish(...)` without closing
 * over `server`, and expose a companion `get_order` read tool for full order details.
 * HTTP routes and tests interact with `server.events.publish(...)` and `server.events.revoke(...)`.
 */
export function createEventsServer(options: CreateEventsServerOptions = {}) {
  const events = createEvents(options)
  const now = options.now ?? (() => Date.now())
  // Demo-only isolate-local state; production servers should use persistent storage (D1, KV, or a DO).
  const orders = new Map<string, OrderRecord>()

  const getOrderTool = tool({
    name: 'get_order',
    description:
      'Fetches full details for an order by orderId. Companion read tool for order.updated events.',
    inputSchema: z.object({
      orderId: z.string().min(1)
    }),
    handle: async ({ orderId }) => {
      const record = orders.get(orderId)
      if (!record) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Order ${orderId} not found` }]
        }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(record) }]
      }
    }
  })

  const updateOrderTool = tool({
    name: 'update_order',
    description: 'Updates an order status and publishes a thin order.updated doorbell event.',
    inputSchema: z.object({
      orderId: z.string().min(1),
      status: z.enum(['placed', 'paid', 'fulfilled', 'cancelled']),
      version: z.number().int().positive(),
      notes: z.string().optional()
    }),
    handle: async ({ orderId, status, version, notes }, ctx) => {
      orders.set(orderId, {
        orderId,
        status,
        version,
        updatedAt: new Date(now()).toISOString(),
        ...(notes !== undefined && { notes })
      })
      const published = await eventsOf(ctx).publish(events.orderUpdated, {
        // Include entity + version scope in `eventId` for idempotent journal ingestion.
        eventId: `order_${orderId}:v${version}`,
        // Send only thin doorbell fields; clients call `get_order` for full order details.
        data: { orderId, status, version }
      })
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              orderId,
              status,
              version,
              eventId: published.eventId,
              deduplicated: published.deduplicated
            })
          }
        ]
      }
    }
  })

  const ordersSource: Source = {
    tools: [getOrderTool, updateOrderTool],
    events: [events.orderUpdated]
  }
  const server = createServer({
    name: SERVER_NAME,
    version: '1.0.0',
    sources: [ordersSource],
    events: [events.upstreamActivity, events.alertIssue],
    ...(options.eventRuntime !== undefined && { eventRuntime: options.eventRuntime })
  })

  return { server, events }
}

/**
 * Extracts caller identity from request headers for local demos and tests.
 * In production, authenticate `/mcp` with `createOAuth({ resolveGrant })` (or verify a signed JWT) instead.
 */
function parseDemoCaller(request: Request, now: () => number): CallerIdentity | undefined {
  const principal = request.headers.get('x-demo-user')?.trim()
  if (!principal) {
    return undefined
  }
  const scopesHeader = request.headers.get('x-demo-scopes')
  const scopes =
    scopesHeader !== null
      ? sanitizeScopeTokens(
          scopesHeader
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      : ['orders.read', 'activity.read', 'alerts.read', 'alerts.write']

  const accountsHeader = request.headers.get('x-demo-accounts')
  const allowedAccounts = accountsHeader
    ? accountsHeader
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined

  const ttlHeader = request.headers.get('x-demo-token-ttl-ms')
  const parsedTtl = ttlHeader ? Number.parseInt(ttlHeader, 10) : Number.NaN
  const tokenExpiresAtMs =
    Number.isFinite(parsedTtl) && parsedTtl > 0 ? now() + parsedTtl : undefined

  const authHeader = request.headers.get('authorization')
  const upstreamToken = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : 'demo-upstream-token'

  return {
    principal,
    scopes,
    ...(allowedAccounts !== undefined && { allowedAccounts }),
    ...(tokenExpiresAtMs !== undefined && { tokenExpiresAtMs }),
    ...(upstreamToken.length > 0 && { upstreamToken })
  }
}

async function isAuthorizedUpstreamRequest(
  request: Request,
  expectedSecret: string
): Promise<boolean> {
  const provided = request.headers.get('x-upstream-secret')
  if (!provided || expectedSecret.length === 0) {
    return false
  }
  return constantTimeEqual(provided, expectedSecret)
}

export interface CreateWorkerAppOptions {
  readonly server: EventServer
  readonly events: ExampleEvents
  readonly upstreamWebhookSecret: string | (() => string)
  readonly getDeprovisioned?: () => ReadonlyArray<unknown>
  readonly now?: () => number
}

/**
 * Infrastructure-neutral HTTP router combining:
 * - `/mcp` (Streamable HTTP MCP endpoint)
 * - `POST /webhooks/upstream/:subscriptionId` (authenticated per-subscription upstream webhook ingress)
 * - `POST /admin/revoke` (authenticated principal revocation endpoint)
 */
export function createWorkerApp(options: CreateWorkerAppOptions): {
  fetch(request: Request): Promise<Response>
} {
  const { server, events, upstreamWebhookSecret } = options
  const now = options.now ?? (() => Date.now())
  const resolveUpstreamSecret = (): string =>
    typeof upstreamWebhookSecret === 'function' ? upstreamWebhookSecret() : upstreamWebhookSecret

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)

      if (url.pathname === '/health' && request.method === 'GET') {
        return Response.json({ ok: true })
      }

      if (url.pathname === '/mcp') {
        const caller = parseDemoCaller(request, now)
        const context = caller ? withPrincipal(caller.principal).set(kCaller, caller) : createContext()
        return server.fetch(request, { context })
      }

      // Authenticated inbound upstream webhook route (per-subscription ingress).
      const webhookMatch = /^\/webhooks\/upstream\/([^/]+)$/.exec(url.pathname)
      if (webhookMatch && request.method === 'POST') {
        if (!(await isAuthorizedUpstreamRequest(request, resolveUpstreamSecret()))) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }

        let rawBody: unknown
        try {
          rawBody = await request.json()
        } catch {
          return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
        }

        const parsed = inboundAlertSchema.safeParse(rawBody)
        if (!parsed.success) {
          return Response.json(
            { error: 'Invalid alert payload', issues: parsed.error.issues },
            { status: 400 }
          )
        }

        let subscriptionId: string
        try {
          subscriptionId = decodeURIComponent(webhookMatch[1]!)
        } catch {
          return Response.json({ error: 'Invalid subscriptionId encoding' }, { status: 400 })
        }
        const alert = parsed.data
        const published = await server.events.publish(
          events.alertIssue,
          {
            // Use an account-scoped upstream event ID; `{ subscriptionId }` below is only for routing.
            eventId: `${alert.accountId}:${alert.correlationId}`,
            ...(alert.firedAt !== undefined && { timestamp: alert.firedAt }),
            data: {
              accountId: alert.accountId,
              service: alert.service,
              severity: alert.severity,
              summary: alert.summary
            }
          },
          // Route delivery strictly to this subscription (never visible to other subscribers or pollers).
          { subscriptionId }
        )

        return Response.json(
          { accepted: true, eventId: published.eventId, deduplicated: published.deduplicated },
          { status: 202 }
        )
      }

      // Authenticated revocation hook: terminates active streams & webhook subscriptions for a principal.
      if (url.pathname === '/admin/revoke' && request.method === 'POST') {
        if (!(await isAuthorizedUpstreamRequest(request, resolveUpstreamSecret()))) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }

        let rawBody: unknown
        try {
          rawBody = await request.json()
        } catch {
          return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
        }

        const parsed = revokeBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          return Response.json(
            { error: 'Invalid revoke payload', issues: parsed.error.issues },
            { status: 400 }
          )
        }

        const result = await server.events.revoke({
          principal: parsed.data.principal,
          ...(parsed.data.event !== undefined && { event: parsed.data.event }),
          ...(parsed.data.reason !== undefined && { reason: parsed.data.reason })
        })
        return Response.json(result)
      }

      if (url.pathname === '/admin/deprovisioned' && request.method === 'GET') {
        if (!(await isAuthorizedUpstreamRequest(request, resolveUpstreamSecret()))) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }
        return Response.json({ deprovisioned: options.getDeprovisioned?.() ?? [] })
      }

      return Response.json({ error: 'Not found' }, { status: 404 })
    }
  }
}
