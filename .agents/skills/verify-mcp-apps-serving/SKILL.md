---
name: verify-mcp-apps-serving
description: "Exhaustively check, on the real worker, what each client gets from the MCP Apps: whether an App tool is linked to its view, whether Code Mode lists and serves the views' own tools, whether ui:// pages are listed, and whether a call no view makes is refused before it is sent. Use when changing src/mcp-apps/capability.ts, src/mcp-apps/registry.ts, src/mcp-apps/define.ts, the mcpApps plumbing in src/server.ts, src/mcp-handler.ts, src/tools/forge-tools.ts (localDirectTools, registerAppGeneratedTools), src/skills/handlers.ts (listStatic), or an App's appToolCallRefusal."
---

# Verify MCP Apps serving

Whether a request gets the Apps depends on two things: the tool mode (Code Mode, or the direct tools with `?codemode=false`) and whether its client declared MCP Apps (`declaresMcpApps`, which accepts only a 2026-07-28 `_meta` envelope). That decides what `tools/list` links, which writes Code Mode registers, and which pages `resources/list` names. A view's own tool calls then go back through the same gate, and in Code Mode an App's `appToolCallRefusal` refuses, before anything is sent, a call its view never makes. This check runs **every combination** in a bounded table: 2 modes × 7 ways a client can declare (or not) × each request. Every cell runs on the real worker (`exports.default.fetch`, the forge tools service, MSW for Cloudflare).

## The rules (in `serving.matrix.ts`)

| Rule | Promise                                                                                                                                                          | Harm when broken                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| S1   | Each App tool is linked to its view (`_meta.ui.resourceUri`) exactly when the client declared MCP Apps, in both modes                                            | A host that can't render Apps gets a dead link, or an Apps host gets no card |
| S2   | Code Mode lists the views' writes (`MCP_APP_GENERATED_TOOLS`) only to a client that declared Apps, each `visibility: ['app']`. The direct tools always list them | ~25 KB of write tools in every Code Mode listing, or model-visible writes    |
| S3   | `resources/list` names the `ui://` pages only to a client that declared Apps; `resources/read` serves them to anyone                                             | Pages listed to hosts that can't use them, or a card that can't load         |
| S4   | A view's own call (D1 Studio's read through `d1_raw`) reaches Cloudflare when the mode serves it; Code Mode doesn't serve it to a client that didn't declare Apps | A view that can't re-run, or app-only tools served to hosts without Apps     |
| S5   | A call no view makes (a write through `d1_raw`) is never sent in Code Mode, and is refused as not sent (`NOT_SENT_META`); the direct tools are unguarded, by design | A write served through a read-only view's tool                               |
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
- S4 and S5 send the `tools/call` the view would, straight to the worker; how each view reads the answer is its own tests' (`tests/d1-studio*.test.ts`).
- Never loosen an expectation to make a cell pass.

## What it leaves out

- The App tools' own results (`modelText` for a view, the whole JSON otherwise). `tests/mcp-apps.test.ts` covers that for a fixture App.
- Every App's view tools one by one. S4 and S5 use D1 Studio's `d1_raw`; another App's tools go through the same `registerAppGeneratedTools` and `appToolCallRefusal`, and its own tests cover its guard (`tests/dns-records.test.ts`, `tests/d1-studio.test.ts`).
- A host that declares Apps on `tools/list` but not on its view's `tools/call`. That is the undeclared S4 row: the view's call is not served.
- Batches: `declaresMcpApps` treats a batch as undeclared, which `tests/mcp-apps-capability.test.ts` covers.

## Findings (at the sync commit)

Every rule holds. S4 and S5 checked the usage alert card's writes until #536 removed that App; they now check D1 Studio's `d1_raw`, the one view tool left on `main`. Breaking `rawCallRefusal` fails S5 in the three Code Mode cells for an Apps host.

## Coverage record

| Rule   | Code                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1, S2 | `src/mcp-apps/capability.ts` (`declaresMcpApps`, `withoutAppView`), `src/mcp-apps/registry.ts` (`registerMcpApps`, `MCP_APP_TOOLS`, `MCP_APP_TEXT_TOOLS`, `MCP_APP_GENERATED_TOOLS`, `appOnly`), `src/server.ts` (`createServer`), `src/tools/forge-tools.ts` (`localDirectTools`, `registerForgeTools`), `src/tools/tool-list-response.ts`, `src/mcp-handler.ts` (`parsedBodyOf`, `handleAuthenticatedMcpRequest`) |
| S3     | `src/skills/handlers.ts` (`registerSkills`, `listStatic`), `src/mcp-apps/define.ts` (`resource`)                                                                                                                                                                                                                                                                                                                    |
| S4, S5 | `src/tools/forge-tools.ts` (`registerAppGeneratedTools`), `src/mcp-apps/registry.ts` (`appToolCallRefusal`), `src/d1-studio/tool.ts` (`rawCallRefusal`), `src/tools/tool-error.ts` (`notSentError`, `NOT_SENT_META`)                                                                                                                                                                                                                                                  |
| S6     | `src/server.ts` (`registerCapabilities`)                                                                                                                                                                                                                                                                                                                                                                            |

**Sync commit: `daa831f7`.** Check for drift with:

```sh
git diff --stat daa831f7 -- src/mcp-apps src/server.ts src/mcp-handler.ts src/tools/forge-tools.ts src/tools/tool-list-response.ts src/skills/handlers.ts src/d1-studio/tool.ts src/tools/tool-error.ts
```

Move the sync commit forward only after you've read those changes, confirmed that the table still states what they promise, and `check.sh` passes.
