# Worker diagram App

`workers_diagram` is a read-only tool in both Code Mode and direct mode. It serves a self-contained MCP App at `ui://cloudflare/worker-diagram.html`; clients without Apps read the same diagram as JSON text and structured content.

## What it shows

Given an exact Worker name (and optionally its account), the collector makes a bounded scan (at most 48 fixed GET reads, 45 seconds) of the Worker's configured one-hop relationships: incoming and outgoing service bindings, resource bindings (D1, KV, Durable Objects and others, joined to friendly names), queues and dead letters, custom domains, routes, workers.dev, cron schedules, tails and version preview URLs. Each category carries its own coverage (`complete`, `partial` with reasons, `denied`, `unsupported`, `failed`, `notAttempted`).

**Configuration is not observed traffic.** Incomplete or unknown coverage is not absence. Email input triggers are unsupported; email sending bindings are shown as bindings.

## Implementation

Built on the shared MCP Apps foundation (`docs/mcp-apps.md`).

- `src/worker-diagram/contract.ts`: input and output schemas and tool metadata.
- `src/worker-diagram/collect.ts`, `data.ts`, `project.ts`: the collector. It reads with the generated tools' plans and `apiCallResult`, so refusals and scope step-up match the direct tools.
- `src/worker-diagram/tool.ts`: `workerDiagramApp`, a `defineMcpApp` around the collector.
- `src/worker-diagram/app/`: the React/Kumo view, mounted with the shared `mountMcpApp`. `presentation.ts` turns the validated `structuredContent` into the view model `Diagram.tsx` renders; `worker-diagram.css` styles it.
- `npm run app:build -- worker-diagram` regenerates `app-html.generated.ts`.

Tests are in `tests/worker-diagram/`.
