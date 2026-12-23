import { env as bindings } from 'cloudflare:workers'
import { createEventHub, workersEventRuntime } from '@cloudflare/mcp/beta/events/workers'
import type { WorkersQueueMessage } from '@cloudflare/mcp/beta/events/workers'
import { createMemoryProvisioner } from './events.ts'
import { SERVER_NAME, createDemoWorker, createEventsServer } from './server.ts'

export interface Env {
  /** SQLite-backed Durable Object storing event journals, subscriptions, and verification cache. */
  readonly EVENT_HUB: DurableObjectNamespace
  /** Cloudflare Queue driving asynchronous webhook deliveries and retries. */
  readonly EVENT_QUEUE: Queue<WorkersQueueMessage>
  /** 32-byte Base64 AES-256-GCM key encrypting client `whsec_` webhook secrets at rest. */
  readonly MCP_EVENTS_SECRET: string
  /** Shared secret authenticating inbound `/webhooks/upstream/:subscriptionId` and `/admin/revoke`. */
  readonly UPSTREAM_WEBHOOK_SECRET: string
}

// The local Vitest harness provides the example bindings, not the root Worker's.
const env = bindings as Cloudflare.Env & Env

/**
 * Upstream teardown helper invoked from `delivery.webhook.onUnsubscribe` when
 * background cleanup (such as DO `alarm()` TTL expiry or revocation) runs
 * without user OAuth tokens, using app-level credentials from `env`.
 */
export async function deprovisionUpstreamSubscription(
  _env: Env,
  _subscriptionId: string
): Promise<void> {
  // Replace with your upstream API teardown call (e.g. deleting an external alerting rule using an app-level secret in `_env`).
}

const eventRuntime = workersEventRuntime(() => ({
  hub: env.EVENT_HUB,
  queue: env.EVENT_QUEUE,
  secretKey: env.MCP_EVENTS_SECRET,
  // Explicitly affirms `compatibilityFlags: ['global_fetch_strictly_public']` in `vitest.workerd.config.ts`.
  strictlyPublicFetch: true,
  serverName: SERVER_NAME,
  userAgent: 'mcp-events-example/1.0',
  onDelivery: ({ kind, event, subscriptionId, webhookId, outcome, attempt, status, reason }) => {
    if (outcome !== 'delivered') {
      console.warn('[events] webhook delivery', {
        kind,
        event,
        subscriptionId,
        webhookId,
        outcome,
        attempt,
        status,
        reason
      })
    }
  }
}))

const memoryProvisioner = createMemoryProvisioner()

const { server, events } = createEventsServer({
  eventRuntime,
  provisioner: {
    provision: (input, ctx) => memoryProvisioner.provision(input, ctx),
    deprovision: async (input, ctx) => {
      await memoryProvisioner.deprovision(input, ctx)
      if (!ctx) {
        // Background teardown (for example, DO `alarm()` TTL expiry or revocation) runs
        // without user OAuth tokens; use app-level bindings from `env` to clean up upstream rules.
        await deprovisionUpstreamSubscription(env, input.subscriptionId)
      }
    }
  }
})
// Demo-only Worker router wrapping `server.fetch` with example inbound webhook/admin routes.
const app = createDemoWorker({
  server,
  events,
  // Demo-only shared secret for /webhooks/upstream/* and /admin/revoke (not a @cloudflare/mcp API).
  upstreamWebhookSecret: () => env.UPSTREAM_WEBHOOK_SECRET
})

/**
 * SQLite Durable Object class exported for `EVENT_HUB`.
 *
 * Passing `events` to `createEventHub` binds each event's `matches` predicate
 * (which otherwise fails closed for filtered events) and its
 * `delivery.webhook.onUnsubscribe` hook directly into cold DO isolates so
 * background `alarm()` TTL expirations run cleanup using app-level `env`
 * bindings with no user OAuth tokens.
 */
export const McpEventHub = createEventHub<Env>({
  events: [events.orderUpdated, events.upstreamActivity, events.alertIssue]
})

export default {
  fetch: (request) => app.fetch(request),
  queue: (batch) => eventRuntime.queue(batch)
} satisfies ExportedHandler<Env>
