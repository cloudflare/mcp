# MCP Events Example (Beta)

Run a complete Cloudflare Worker with Model Context Protocol (MCP) events. It supports polling, Server-Sent Events (SSE), and signed webhooks.

> **Beta:** This example imports from `@cloudflare/mcp/beta/events*`. The API is experimental and subject to breaking changes.

## Run locally

From the repository root:

```sh
npm ci
npm run build --workspace packages/mcp
cd examples/events
npm run typecheck
npm test
```

This example uses the repository's dependencies, not a separate install. The
[Node tests](./test/events.test.ts) inject a mock `fetch` into the in-memory
runtime for webhook verification and delivery. They call `runtime.flush()` to
drain due deliveries and retries on a controlled clock. The production-like
[workerd suite](./test/workerd.test.ts) uses the Workers Vitest
plugin with local Durable Object and Queue bindings. No deployed Worker or
real credentials are required.

> **Warning:** This example trusts demo headers. Do not expose it as a service.
> Replace `parseDemoCaller` with authenticated identity and scope checks first.

## Included events

This Worker defines three events in [`src/events.ts`](./src/events.ts) and connects Cloudflare bindings in [`src/index.ts`](./src/index.ts):

- `order.updated`: Publishes thin order status updates from `update_order` across `poll`, `push`, and `webhook` delivery. Filters occurrences by `orderId` and pairs with the `get_order` read tool for full order details.
- `upstream.activity`: Queries an external activity feed on demand during `events/poll` without Durable Object (DO) or Queue storage. (defaults to the in-memory DEMO_ACTIVITY dataset unless a custom fetcher is supplied)
- `alert.issue`: Checks caller scopes, checks account access, and caps webhook lifetime. Provisions external rules in `onSubscribe` and `onUnsubscribe`, and accepts inbound alerts at `POST /webhooks/upstream/:subscriptionId`. (enforces account allowlisting when `allowedAccounts` is configured)

> **Note:** Open SSE streams (`push`) keep the DO active and prevent hibernation. Prefer `poll` and `webhook` for high-scale production Workers.

For the full walkthrough, refer to the [MCP Events guide](../../packages/mcp/docs/events.md).
