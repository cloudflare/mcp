# Worker diagram App

`workers_diagram` is a read-only tool in both Code Mode and direct mode. It serves a self-contained MCP App at `ui://cloudflare/worker-diagram.html`; clients without Apps read the same diagram as JSON text and structured content.

## What it shows

Given an exact Worker name (and optionally its account), the collector makes a bounded scan (at most 48 fixed GET reads, 45 seconds) of the Worker's configured one-hop relationships: incoming and outgoing service bindings, resource bindings (D1, KV, Durable Objects and others, joined to friendly names), queues and dead letters, custom domains, routes, workers.dev, cron schedules, tails and version preview URLs. Each category carries its own coverage (`complete`, `partial` with reasons, `denied`, `unsupported`, `failed`, `notAttempted`).

A binding type with no category of its own (Worker Loader, rate limiting, version metadata, dispatch namespaces and any type added later) is shown as an `other` resource with its raw `bindingType`, named from `src/worker-diagram/binding-types.ts` when known, so a new type never hides a binding or makes the list partial; only a binding without a type or name does. A list read is complete when its `result_info` proves it: page 1 of one page, or, for endpoints that send no `total_pages` (`/workers/domains`), `count` and `total_count` equal to the rows sent. Zone route lists are unpaginated, so a successful answer is the whole list. KV and Durable Object names are read 1,000 per page, and a name list that names every bound ID is complete whatever its size. Queue consumers are matched by `script` (what the list sends) or `script_name`.

For incoming connections, the collector reads the paginated Workers inventory (`workers_list`). The target’s `references.workers` names its service callers, and each Worker's `tail_consumers` names the Workers it sends tails to. Only referenced service callers need deployment and version reads to resolve binding names. If the inventory is unavailable or cannot prove complete coverage, the collector falls back to a bounded settings and deployment scan. Incoming tails can be complete even if a caller’s binding name could not be verified.

**Configuration is not observed traffic.** Incomplete or unknown coverage is not absence. Email input triggers are unsupported; email sending bindings are shown as bindings.

## The view

Inline, the App is one card drawn as the dashboard's Worker flow diagram: Domains & routes and Triggers on top, converging on the Worker node (Logs, Traces and the deployment split), which points at Bindings and at Tails & DLQ. It follows the Claude and ChatGPT inline-card rules: no drill-ins, menus or nested scroll, and exactly two actions at the bottom, **Full map** (fullscreen) and **Open in Cloudflare**, an outline button with Cloudflare's cloud glyph in the button's text colour (monochrome, never orange), marking where the link goes; the host draws the Cloudflare logo and name above the card, so the card has no logo of its own. Only the "+N" disclosures and those two actions are interactive; they reach every item, so hosts without fullscreen lose nothing. Below 440 px the card becomes a list in the same node shells joined by down-arrows, with the Worker node carrying the name.

The host draws the App's name, the Cloudflare icon (`CLOUDFLARE_ICONS`, which `defineMcpApp` declares on every App tool and `SERVER_INFO` on the server), the frame (`resource.prefersBorder: true`) and the close button, so the card has no logo header, title row, ring or exit button. Colours, fonts, sizes, radii and border width come from the host's style variables, with `@openai/apps-sdk-ui`'s values as fallbacks; Cloudflare blue is kept for the rollout bar and the Worker node's dot. Text uses two sizes (`--font-text-sm-size`, and `--font-text-xs-size` for badges and pills) and two weights, regular and Kumo's medium (`--font-weight-medium`). Details follow the dashboard's diagram (Stratus `ServiceArchitecture`): each node is a tinted shell around a raised face, each with its own border (the double border), 40 px headers (36 px inline) and Tailwind's 7% shadow-md (shadow-lg on the Worker); square count badges, the Worker glyph and blue dot on the Worker node, and one-line binding rows whose arrows share a column. Disclosures and both actions are 44 px on narrow cards and on any coarse pointer. Loading shows a skeleton in the card's own shape (four node shells, one column below 440 px) and says what it is reading, with no spinner. The narrow layout is chosen before the first paint. A binding every deployed version carries is drawn once; one only some versions carry keeps its version and share.

Fullscreen is the canvas with a docked inspector, opened with the Worker selected. Its toolbar has Inspector, Coverage and Open in dashboard. The root is padded by all four `safeAreaInsets`, so the toolbar sits below the host's nav bar and the last row above its composer, and every control is 44 px on a coarse pointer. Below 640 px the Worker and its bindings take the full width. Selecting a node moves focus to the inspector's heading and calls `updateModelContext`; Escape returns focus to the node. The inspector holds per-item dashboard links and the only drafts: Add binding, Add custom domain or route, and Turn on Logs or Traces when they're off. A draft is sent to chat with `sendMessage` for the agent to carry out. For a service binding or calling Worker, **Map <worker> in chat** asks for that Worker's diagram with `sendMessage`, so the model answers with a new card it knows about. The App never writes, and calls `workers_diagram` itself only for Try again on the error card.

For a client that renders the card, the result's text (`modelText`) starts with a note (`DIAGRAM_WHEN_SHOWN`) that tells the model the user already sees the card, not to draw the diagram again and to answer in one to three sentences with the facts that matter most, leaving the rest to the card; the JSON follows it. A client without MCP Apps gets only the JSON.

## Implementation

Built on the shared MCP Apps foundation (`src/mcp-apps/`, the MCP Apps section of `AGENTS.md`).

- `src/worker-diagram/contract.ts`: input and output schemas and tool metadata.
- `src/worker-diagram/collect.ts`, `data.ts`, `project.ts`: the collector. It reads with the generated tools' plans and `apiCallResult`, so refusals and scope step-up match the direct tools.
- `src/worker-diagram/tool.ts`: `workerDiagramApp`, a `defineMcpApp` around the collector.
- `src/worker-diagram/app/`: the React view (`InlineFlow.tsx`, `Diagram.tsx`), styled with the host's variables and no Kumo components. `model.ts` turns the validated `structuredContent` into the view model they render; `worker-diagram.css` styles it.
- `npm run app:build -- worker-diagram` regenerates `app-html.generated.ts`.

Tests are in `tests/worker-diagram/`.
