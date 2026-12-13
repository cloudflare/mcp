# Worker diagram App

`workers_diagram` is a read-only tool in both Code Mode and direct mode. It serves a self-contained MCP App at `ui://cloudflare/worker-diagram.html`; a client without Apps is listed a description that promises no card (`DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW`) and gets a plain summary of the Worker, its entry points, bindings and coverage gaps (`summary.ts`), then the whole result as JSON, with the same structured content.

## What it shows

Given an exact Worker name (and optionally its account), the collector makes a bounded scan (at most 48 fixed GET reads, each retried up to 3 times on a short 429, and 45 seconds for the whole call, finding the account included) of the Worker's configured one-hop relationships: incoming and outgoing service bindings, resource bindings (D1, KV, Durable Objects and others, joined to friendly names), queues and dead letters, custom domains, routes, workers.dev, cron schedules, tails and version preview URLs. Each category carries its own coverage (`complete`, `partial` with reasons, `denied`, `unsupported`, `failed`, `notAttempted`). Only the root reads (the account and the Worker's settings) step up for a missing OAuth scope, since nothing can be drawn without them; any other refused read is its category's `denied`, and the rest of the map still comes back. For an OAuth connection that lacks every scope the endpoint accepts, `denied` carries `scope`, the one `authorize()` would ask for (`d1.read`), and the card's banner and the plain summary say to grant it; a refusal despite a held scope (the user's role) or of a direct token names none. A read Cloudflare rate limits for longer than a retry waits ends the run with the wait Cloudflare asked for. Tool errors keep Cloudflare's explanation, never its response body.

Without `account_id`, the collector probes the Worker's settings in each account the sign-in can read. Only a 200 says the Worker is there and only a 404 that it isn't: a refused probe steps up (or says the sign-in can't read it), a rate-limited one says how long to wait, and any other failure says the Worker couldn't be read, never that it is missing. Only when every account answers 404 does it list their Worker names, to suggest the closest (within a quarter of the name's length in edits, comparing at most 10,000 names for the whole call). The probes and the name lists each take at most 10 seconds, cut to what's left of the call's 45.

A binding type with no category of its own (Worker Loader, rate limiting, version metadata, dispatch namespaces and any type added later) is shown as an `other` resource with its raw `bindingType`, named from `src/worker-diagram/binding-types.ts` when known, so a new type never hides a binding or makes the list partial; only a binding without a type or name does. A list read is complete when its `result_info` proves it: page 1 of one page, or, for endpoints that send no `total_pages` (`/workers/domains`), `count` and `total_count` equal to the rows sent. Zone route lists are unpaginated, so a successful answer is the whole list. KV and Durable Object names are read 1,000 per page, and a name list that names every bound ID is complete whatever its size. Queue consumers are matched by `script` (what the list sends) or `script_name`.

For incoming connections, the collector reads the paginated Workers inventory (`workers_list`). The target’s `references.workers` names its service callers, and each Worker's `tail_consumers` names the Workers it sends tails to. Only referenced service callers need deployment and version reads to resolve binding names. If the inventory is unavailable or cannot prove complete coverage, the collector falls back to a bounded settings and deployment scan. Incoming tails can be complete even if a caller’s binding name could not be verified.

**Configuration is not observed traffic.** Incomplete or unknown coverage is not absence. Email input triggers are unsupported; email sending bindings are shown as bindings.

## The view

Inline, the App is one card drawn as the dashboard's Worker flow diagram: Domains & routes and Triggers on top, converging on the Worker node (Logs, Traces and the deployment split), which points at Bindings and at Tails & DLQ. It follows the Claude and ChatGPT inline-card rules: no drill-ins, menus or nested scroll, and exactly two actions at the bottom, **Full map** (fullscreen) and **Open in Cloudflare**, an outline button with Cloudflare's cloud glyph in the button's text colour (monochrome, never orange), marking where the link goes; the host draws the Cloudflare logo and name above the card, so the card has no logo of its own. Only the "+N" disclosures and those two actions are interactive; they reach every item, so hosts without fullscreen lose nothing. Below 520 px the card becomes a list in the same node shells joined by down-arrows, with the Worker node carrying the name. Each binding keeps the arrow with its destination, moving both below the binding name when needed. The footer buttons share a row if their labels fit.

The host draws the App's name, the Cloudflare icon (`CLOUDFLARE_ICONS`, which `defineMcpApp` declares on every App tool and `SERVER_INFO` on the server) and the close button, so the card has no logo header, title row or exit button. The card draws its own frame, a 1 px ring in Kumo's line at 12 px (`resource.prefersBorder: false`): Codex and ChatGPT draw none, and Claude would draw a second. Colours, fonts, sizes and border width come from the host's style variables; nested corners are concentric, with the node shell's 12 px and 4 px padding pinned to the dashboard's and every inner radius derived from the outer one, with `@openai/apps-sdk-ui`'s values as fallbacks; Cloudflare blue is kept for the rollout bar and the Worker node's dot. Text uses two sizes (`--font-text-sm-size`, and `--font-text-xs-size` for badges and pills) and two weights, regular and Kumo's medium (`--font-weight-medium`). Details follow the dashboard's diagram (Stratus `ServiceArchitecture`): each node is a tinted shell around a raised face, each with its own border (the double border), 40 px headers (36 px inline) and Tailwind's 7% shadow-md (shadow-lg on the Worker); square count badges, the Worker glyph and blue dot on the Worker node, and, in the wide inline flow, binding rows whose arrows share a column. A binding node under 320 px wide moves destinations below names. Connectors have their own space: the narrow card puts each arrow in the flow and the wider layouts inset the wire ends 5 px from the nodes. Disclosures and both actions are 44 px on narrow cards and on any coarse pointer. Loading shows a skeleton in the card's own shape (four node shells, one column below 520 px) and says what it is reading, with no spinner. The narrow layout is chosen before the first paint. A binding every deployed version carries is drawn once; one only some versions carry keeps its version and share.

Fullscreen is the canvas with a docked inspector, opened with the Worker selected. Its toolbar has Inspector, Coverage and Open in dashboard. The root is padded by all four `safeAreaInsets`, so the toolbar sits below the host's nav bar and the last row above its composer, and every control is 44 px on a coarse pointer. Below 640 px the Worker and its bindings take the full width. A binding group narrower than 340 px stacks each destination below its name, even in a multi-column map. When the inspector sits below the map, tapping Inspector brings it into view if it's offscreen. Selecting a node moves focus to the inspector's heading and calls `updateModelContext`; Escape returns focus to the node. The inspector holds per-item dashboard links and the only drafts: Add binding, Add custom domain or route, and Turn on Logs or Traces when they're off. A draft is sent to chat with `sendMessage` for the agent to carry out. For a service binding or calling Worker, **Map <worker> in chat** asks for that Worker's diagram with `sendMessage`, so the model answers with a new card it knows about. The App never writes, and calls `workers_diagram` itself only for Try again on the error card.

For a client that renders the card, the result's text (`modelText`) starts with a note (`DIAGRAM_WHEN_SHOWN`) that tells the model the user already sees the card, not to draw the diagram again and to answer in one to three sentences with the facts that matter most, leaving the rest to the card; the JSON follows it. A client without MCP Apps gets `textResult` instead: the plain summary from `summary.ts` (the Worker, its entry points, bindings and what wasn't read in full, with no mention of a card), then the JSON.

## Implementation

Built on the shared MCP Apps foundation (`src/mcp-apps/`, the MCP Apps section of `AGENTS.md`).

- `src/worker-diagram/contract.ts`: input and output schemas and tool metadata.
- `src/worker-diagram/collect.ts`, `data.ts`, `project.ts`: the collector. Each read is pinned to a generated tool's plan (method, template, path and query) and sent through the App reader (`apiReader` in `src/mcp-apps/api-read.ts`), so refusals, explanations, retries and the 1 MB cap match the direct tools.
- `src/worker-diagram/tool.ts`: `workerDiagramApp`, a `defineMcpApp` around the collector.
- `src/worker-diagram/app/`: the React view (`InlineFlow.tsx`, `Diagram.tsx`), styled with the host's variables and no Kumo components. `model.ts` turns the validated `structuredContent` into the view model they render; `worker-diagram.css` styles it.
- `npm run app:build -- worker-diagram` regenerates `app-html.generated.ts`.

Tests are in `tests/worker-diagram/`.

### Reproduce the mobile screenshots

`mobile.mjs` runs the generated App in an iframe in headless Chrome with touch emulation, synthetic results and a minimal MCP Apps host. It checks both axes for overflow, measures button sizes, checks 4 px clearance between connectors and nodes (including sampled points along SVG strokes), and exercises expanding and collapsing lists, resizing across the layout breakpoint, fullscreen, Coverage, reopening the inspector and selecting a binding. It is a standalone browser check, not part of Vitest. Use Node 22.18+, local Chrome and an existing Playwright installation (`playwright-core` 1.65.1 for these captures). Set `NODE_PATH` to the directory containing `playwright-core` if outside the checkout.

```sh
npm run app:build -- worker-diagram
node tests/worker-diagram/mobile.mjs /tmp/diagram-after
# Optional reference build: capture without enforcing the new assertions.
git show 21f57942:src/worker-diagram/app-html.generated.ts > /tmp/diagram-base.mjs
node tests/worker-diagram/mobile.mjs /tmp/diagram-before /tmp/diagram-base.mjs
```

The matrix covers 50 cases: the original card fixtures at 14 widths, plus six other datasets at six widths each. Compare the same filenames in both directories. The new layout also has captures for additional disclosures and live resizes.

| Dataset | Before and after (left → right) |
| --- | --- |
| No bindings, no deployment, unknown Logs and Traces | [360 px](worker-diagram/empty-360-card.webp) |
| Scheduled and queue triggers, service and tail traffic, R2 and a dead-letter queue | [390 px](worker-diagram/events-390-card.webp), [520 px](worker-diagram/events-520-card.webp) |
| 90/10 deployment, routes, preview URL and Workflow | [280 px, expanded](worker-diagram/canary-280-traffic-open.webp) |
| Nine resource types including Durable Objects, Hyperdrive and Vectorize | [390 px, expanded](worker-diagram/resources-390-bindings-open.webp) |
| Unresolved KV name and incomplete caller discovery | [390 px](worker-diagram/unresolved-390-card.webp) |
| Long unbroken identifiers in the R2 inspector | [280 px](worker-diagram/long-280-selected.webp) |

Other examples (before on the left): [simple card](worker-diagram/352-card.webp), [larger font](worker-diagram/320-card.webp), [expanded domains](worker-diagram/390-domains.webp), [440 px card](worker-diagram/440-card.webp), [fullscreen bindings](worker-diagram/280-bindings.webp), [after tapping Coverage](worker-diagram/390-coverage.webp).
