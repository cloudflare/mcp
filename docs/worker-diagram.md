# Worker diagram App

`workers_diagram` is a read-only tool in both Code Mode and direct mode. It serves a self-contained MCP App at `ui://cloudflare/worker-diagram.html`; clients without Apps read the same diagram as JSON text and structured content.

## What it shows

Given an exact Worker name (and optionally its account), the collector makes a bounded scan (at most 48 fixed GET reads, 45 seconds) of the Worker's configured one-hop relationships: incoming and outgoing service bindings, resource bindings (D1, KV, Durable Objects and others, joined to friendly names), queues and dead letters, custom domains, routes, workers.dev, cron schedules, tails and version preview URLs. Each category carries its own coverage (`complete`, `partial` with reasons, `denied`, `unsupported`, `failed`, `notAttempted`).

**Configuration is not observed traffic.** Incomplete or unknown coverage is not absence. Email input triggers are unsupported; email sending bindings are shown as bindings.

## The view

Inline, the App is one card that follows the Claude and ChatGPT inline-card rules: no drill-ins, no menus, no nested scroll, and exactly two actions at the bottom, **Full map** (fullscreen) and **Open in dashboard**. The card answers "which URL reaches this Worker" first:

- **Traffic in**: each workers.dev URL, custom domain and route with its own On/Off badge, then crons, queues and calling Workers on one line.
- **Observability and rollout**: Logs and Traces On/Off, and the deployment split (`Gradual 90/10` and its versions).
- **Bindings**: `type · NAME → resource`. All are shown up to 8; above that, 6 plus a disclosure that names every hidden type. Outgoing tails and dead-letter queues follow.
- **Footer**: what was not read (`Config only · email triggers not read`, or the partial coverage).

In-place disclosures ("Show 4 more", the preview URL, coverage details) reach every item, so hosts without fullscreen lose nothing. Taps are at least 44px at narrow widths.

Fullscreen is the canvas with a docked inspector, opened with the Worker selected. Selecting a node moves focus to the inspector's heading and calls `updateModelContext`; Escape returns focus to the node. The inspector holds per-item dashboard links and the only drafts: Add binding, Add custom domain or route, and Turn on Logs or Traces when they're off. A draft is sent to chat with `sendMessage` for the agent to carry out. For a service binding or calling Worker, **Map <worker>** calls `workers_diagram` again for that Worker; the App never writes and calls no other server tool.

## Implementation

Built on the shared MCP Apps foundation (`docs/mcp-apps.md`).

- `src/worker-diagram/contract.ts`: input and output schemas and tool metadata.
- `src/worker-diagram/collect.ts`, `data.ts`, `project.ts`: the collector. It reads with the generated tools' plans and `apiCallResult`, so refusals and scope step-up match the direct tools.
- `src/worker-diagram/tool.ts`: `workerDiagramApp`, a `defineMcpApp` around the collector.
- `src/worker-diagram/app/`: the React/Kumo view, mounted with the shared `mountMcpApp`. `presentation.ts` turns the validated `structuredContent` into the view model `Diagram.tsx` renders; `worker-diagram.css` styles it.
- `npm run app:build -- worker-diagram` regenerates `app-html.generated.ts`.

Tests are in `tests/worker-diagram/`.
