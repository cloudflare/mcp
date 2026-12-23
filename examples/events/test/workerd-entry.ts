import { env as bindings } from 'cloudflare:workers'
import { createEventHub, workersEventRuntime } from '@cloudflare/mcp/beta/events/workers'
import type { Env } from '../src/index.ts'
import { deprovisionUpstreamSubscription } from '../src/index.ts'
import { createMemoryProvisioner } from '../src/events.ts'
import { SERVER_NAME, createDemoWorker, createEventsServer } from '../src/server.ts'

const env = bindings as Cloudflare.Env & Env

const eventRuntime = workersEventRuntime(() => ({
  hub: env.EVENT_HUB,
  queue: env.EVENT_QUEUE,
  secretKey: env.MCP_EVENTS_SECRET,
  strictlyPublicFetch: true,
  serverName: SERVER_NAME,
  userAgent: 'mcp-events-example/1.0'
}))

const memoryProvisioner = createMemoryProvisioner()

const { server, events } = createEventsServer({
  eventRuntime,
  provisioner: {
    provision: (input, ctx) => memoryProvisioner.provision(input, ctx),
    deprovision: async (input, ctx) => {
      await memoryProvisioner.deprovision(input, ctx)
      if (!ctx) {
        await deprovisionUpstreamSubscription(env, input.subscriptionId)
      }
    }
  }
})

const app = createDemoWorker({
  server,
  events,
  upstreamWebhookSecret: () => env.UPSTREAM_WEBHOOK_SECRET
})

export const McpEventHub = createEventHub<Env>({
  events: [events.orderUpdated, events.upstreamActivity, events.alertIssue]
})

export default {
  fetch: (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname === '/__test/deprovisioned' && request.method === 'GET') {
      return Response.json({ deprovisioned: memoryProvisioner.deprovisioned })
    }
    return app.fetch(request)
  },
  queue: (batch) => eventRuntime.queue(batch)
} satisfies ExportedHandler<Env>
