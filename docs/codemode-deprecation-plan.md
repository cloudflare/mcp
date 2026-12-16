# Code Mode Deprecation Plan

**Goal:** Move `https://mcp.cloudflare.com/mcp` off Code Mode (`search` + `execute`) to slim, curated, annotated direct tools without breaking OpenAI, Anthropic, or developer workflows.

## Why we have to move

- **OpenAI:** Bans generic executors that invoke unreviewed operations, and locks the MCP server URL (`https://mcp.cloudflare.com/mcp`) for existing listings.
- **Anthropic:** Rejects tools that mix safe reads and unsafe writes. Requires `title`, `readOnlyHint`, and `destructiveHint` on every tool.
- **Raw direct mode (`?codemode=false`) doesn’t fit:** 3,076 Forge tools = **6.59 MB (~1.74M tokens)**.

## What makes direct tools work: Toolsets + Schema Slimmer

1. **Curated `?toolset=` packs (PR `#483`):** 10 named packs (`core`, `workers`, `storage`, `pages`, `workflows`, `dns`, `security`, `zero-trust`, `observability`, `ai`) = 578 tools covering **95.9%** of Code Mode `execute` and **90.3%** of direct calls. All 3,076 Forge tools already carry `readOnlyHint`/`destructiveHint` annotations.
2. **Wire-only Schema Slimmer (`src/forge-tools/slim-schema.ts`):** Slims `tools/list` while keeping runtime `plan()` and `checkResponse()` untouched. Strips examples/prose, merges discriminated object unions (`oneOf`/`anyOf`) into clean single-object schemas with preserved enum values, inlines single-use `$defs`, prunes dead `$defs`, and preserves `account_id` guidance and annotations.

| Toolset | Tools | Raw `tools/list` | Slim `tools/list` | Drop |
|---|---:|---:|---:|---:|
| `core` | 96 | 280.9 KB (~76K tok) | **117.6 KB (~32K tok)** | **-58%** |
| `workers` | 86 | 394.3 KB (~106K tok) | **129.1 KB (~35K tok)** | **-67%** |
| `storage` | 78 | 144.9 KB (~39K tok) | **76.1 KB (~20K tok)** | **-48%** |
| `pages` | 24 | 48.7 KB (~13K tok) | **29.4 KB (~8K tok)** | **-40%** |
| `workflows` | 51 | 64.4 KB (~17K tok) | **43.7 KB (~12K tok)** | **-32%** |
| `dns` | 73 | 215.0 KB (~58K tok) | **60.7 KB (~16K tok)** | **-72%** |
| `security` | 54 | 389.5 KB (~105K tok) | **60.4 KB (~16K tok)** | **-84%** |
| `zero-trust` | 87 | 391.7 KB (~106K tok) | **150.2 KB (~40K tok)** | **-62%** |
| `observability` | 80 | 160.4 KB (~43K tok) | **90.5 KB (~24K tok)** | **-44%** |
| `ai` | 67 | 193.0 KB (~52K tok) | **115.8 KB (~31K tok)** | **-40%** |
| Full catalog | 3,076 | 6.59 MB (~1.74M tok) | **3.19 MB (~839K tok)** | **-52%** |

*(Optional next trim to put `core` under ~20K tokens: move `workers_legacy_scripts_update` and `alerting_policies_*` out of `core` into `workers`/`observability`, or ship a tighter `core` preset once usage confirms.)*

3. **Stack existing PRs for auto-pruning & speed:**
   - `#321` (member-role pruning) + `#468` (OAuth scope pruning): Read-only connectors automatically drop write tools.
   - `#245` (`tools/list` caching) + `#542` (`scripts/drive.ts` golden evals).
   - **CI contract lock:** Fail the 6-hourly OpenAPI spec bot PR if any `core` tool name is renamed or removed without an alias.
   - **Long-tail for coding agents:** Keep static `core` for OpenAI/Claude directory connectors; optionally add `enable_toolset(pack)` via `notifications/tools/list_changed` for coding hosts (Claude Code, Cursor, Pi) that support dynamic tool lists.

## Rollout phases

| Phase | Action | Gate to advance |
|---|---|---|
| **0. Ship slim toolsets** (W1–2) | Merge `#483` + `slim-schema.ts` + CI `core` lock + `mode`/`clientInfo.name` metrics. | `npm run check` green; golden evals (`#542`) pass on slim `core`; OpenAI/Claude annotation check passes. |
| **1. Opt-in & partner review** (W3–4) | Support explicit `?codemode=true` for pinning. Emit deprecation notice on implicit Code Mode. Test slim `core` in OpenAI & Claude review sandboxes. | Both OpenAI and Claude approve the slim `core` tool list. |
| **2. Flip default `/mcp`** (W5–6) | Default `/mcp` serves slim `toolset=core` (fixes locked OpenAI URL with zero URL change). Keep `?codemode=true` working for +60–90 days. | Resolution/error parity vs Code Mode; partner listings live on `/mcp`. |
| **3. Sunset Code Mode** (Day +90) | Remove `search`/`execute` from `mcp.cloudflare.com/mcp` (or isolate to a separate non-directory developer endpoint if demand stays high). | `?codemode=true` traffic < 5% (or migrated). |
