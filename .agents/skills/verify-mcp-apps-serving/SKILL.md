---
name: verify-mcp-apps-serving
description: "Exhaustively check, on the real worker, what each client gets from the MCP Apps: whether an App tool is linked to its view, whether Code Mode lists and serves the app-only writes, whether ui:// pages are listed, and how the card reads each answer. Use when changing src/mcp-apps/capability.ts, src/mcp-apps/registry.ts, src/mcp-apps/define.ts, the mcpApps plumbing in src/server.ts, src/mcp-handler.ts, src/tools/forge-tools.ts (localDirectTools, registerAppGeneratedTools), src/skills/handlers.ts (listStatic), or create.ts's answer classification."
---

# Verify MCP Apps serving

Whether a request gets the Apps depends on two things: the tool mode (Code Mode, or the direct tools with `?codemode=false`) and whether its client declared MCP Apps (`declaresMcpApps`, which accepts only a 2026-07-28 `_meta` envelope). That decides what `tools/list` links, which writes Code Mode registers, and which pages `resources/list` names. The card's writes then go back through the same gate, and `create.ts` turns each answer into done, refused, unknown or unavailable. This check runs **every combination** in a bounded table: 2 modes × 7 ways a client can declare (or not) × each request. Every cell runs on the real worker (`exports.default.fetch`, the forge tools service, MSW for Cloudflare).

## The rules (in `serving.matrix.ts`)

| Rule | Promise                                                                                                                                                          | Harm when broken                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| S1   | Each App tool is linked to its view (`_meta.ui.resourceUri`) exactly when the client declared MCP Apps, in both modes                                            | A host that can't render Apps gets a dead link, or an Apps host gets no card |
| S2   | Code Mode lists the views' writes (`MCP_APP_GENERATED_TOOLS`) only to a client that declared Apps, each `visibility: ['app']`. The direct tools always list them | ~25 KB of write tools in every Code Mode listing, or model-visible writes    |
| S3   | `resources/list` names the `ui://` pages only to a client that declared Apps; `resources/read` serves them to anyone                                             | Pages listed to hosts that can't use them, or a card that can't load         |
| S4   | The card's Create goes to Cloudflare when Code Mode serves the write, and otherwise reads as `unavailable` (so the card hands off to chat), never `unknown`      | "May have saved" for a write that was never sent                             |
| S5   | A body no card builds is never sent in Code Mode (the direct tools are unguarded, by design), and the card reads that refusal as `refused`                       | A foreign write served, or "May have saved" for a write never sent           |
| S6   | Every client is told the server has the Apps extension                                                                                                           | Hosts never ask for Apps                                                     |

The clients: an Apps host (exact MIME type, spaced and capitalised, or among others), a 2026-07-28 client with no extension, with the extension but another MIME type, or with `mimeTypes` not a list, and a 2025-era client.

## Run it

```sh
.agents/skills/verify-mcp-apps-serving/check.sh   # about 10 s, plus Vitest's start-up
```

It uses the repo's own Vitest config (`vitest.config.ts` here extends it, with only this matrix included), so it needs `npm install` and nothing else. Run it on every change to the covered code, next to `npm run check`.

A failing cell names the mode, the client and the rule. `[known finding]` cells run as `it.fails`: they pass while the code still breaks the rule. When one fails, the finding was fixed. Remove its id from `FINDINGS` at the top of `serving.matrix.ts`, and the cell then asserts the rule.

## A bug or a checking error

- A cell fails after an intended change: reread the table above. If the promise itself changed (say, the Apps are now served to 2025-era clients), change the expectation in that rule's `it` and the table here in the same change. Otherwise the code is wrong.
- A cell fails on its own, with no code change: look for an MSW handler or KV state left over from another test. Each cell clears `OAUTH_KV` and registers its own handlers.
- `viaHost` stands in for ext-apps' `callServerTool`: a JSON-RPC error rejects with "MCP error <code>: <message>". If a real host words it differently, S4 may not reflect it: check a host's actual rejection text before trusting S4 for that host.
- Never loosen an expectation to make a cell pass.

## What it leaves out

- The App tools' own results (`modelText` for a view, the whole JSON otherwise). `tests/mcp-apps.test.ts` covers that for a fixture App.
- Save and Undo through the gate. They are the same `tools/call` path as Create, with other tool names, and `create.ts` classifies them the same way.
- A host that declares Apps on `tools/list` but not on its view's `tools/call`. That is the undeclared S4 row: the card's write reads `unavailable` and hands off to chat (Save and Undo say the connection can't).
- Batches: `declaresMcpApps` treats a batch as undeclared, which `tests/mcp-apps-capability.test.ts` covers.

## Findings (at the sync commit)

- **S5 breaks in Code Mode for an Apps host.** `registerAppGeneratedTools` refuses a foreign body with a tool error ("… is served here only for the MCP App views …"), which doesn't start with `Cloudflare API error:`. So `create.ts` `write` classifies it as `unknown`, and a card that got this answer would say "May have saved … Create anyway", though nothing was sent. A card's own body is never refused today (S4), so a user hits this only if the guard and a card's body ever disagree (see `verify-threshold-write-guard`).

## Coverage record

| Rule   | Code                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1, S2 | `src/mcp-apps/capability.ts` (`declaresMcpApps`, `withoutAppView`), `src/mcp-apps/registry.ts` (`registerMcpApps`, `MCP_APP_TOOLS`, `MCP_APP_TEXT_TOOLS`, `MCP_APP_GENERATED_TOOLS`, `appOnly`), `src/server.ts` (`createServer`), `src/tools/forge-tools.ts` (`localDirectTools`, `registerForgeTools`), `src/tools/tool-list-response.ts`, `src/mcp-handler.ts` (`parsedBodyOf`, `handleAuthenticatedMcpRequest`) |
| S3     | `src/skills/handlers.ts` (`registerSkills`, `listStatic`), `src/mcp-apps/define.ts` (`resource`)                                                                                                                                                                                                                                                                                                                    |
| S4, S5 | `src/tools/forge-tools.ts` (`registerAppGeneratedTools`), `src/mcp-apps/registry.ts` (`appToolCallAllowed`), `src/threshold-alert/create.ts` (`write`, `notFound`)                                                                                                                                                                                                                                                  |
| S6     | `src/server.ts` (`registerCapabilities`)                                                                                                                                                                                                                                                                                                                                                                            |

**Sync commit: `a3301dc0`.** Check for drift with:

```sh
git diff --stat a3301dc0 -- src/mcp-apps src/server.ts src/mcp-handler.ts src/tools/forge-tools.ts src/tools/tool-list-response.ts src/skills/handlers.ts src/threshold-alert/create.ts
```

Move the sync commit forward only after you've read those changes, confirmed that the table still states what they promise, and `check.sh` passes.
