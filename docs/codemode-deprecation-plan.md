# Code Mode Deprecation Plan

**Goal:** Move `https://mcp.cloudflare.com/mcp` off Code Mode (`search` + `execute`) to slim, curated, annotated direct tools without breaking OpenAI, Anthropic, or developer workflows.

## Why we have to move

- **OpenAI:** Bans generic executors that invoke unreviewed operations, and locks the MCP server URL (`https://mcp.cloudflare.com/mcp`) for existing listings.
- **Anthropic:** Rejects tools that mix safe reads and unsafe writes. Requires `title`, `readOnlyHint`, and `destructiveHint` on every tool.
- **Raw direct mode (`?codemode=false`) doesn’t fit:** 3,076 Forge tools = **6.29 MB (~1.65M tokens)**.

## What makes direct tools work: Toolsets + Schema Slimmer

1. **Curated `?toolset=` packs (PR `#483`):** 10 named packs (`core`, `workers`, `storage`, `pages`, `workflows`, `dns`, `security`, `zero-trust`, `observability`, `ai`) = 578 distinct Forge tools covering **95.9%** of Code Mode `execute` and **90.3%** of direct calls. All 3,076 Forge tools already carry `readOnlyHint`/`destructiveHint` annotations.
2. **Wire-only Schema Slimmer (`src/forge-tools/slim-schema.ts`):** Slims `tools/list` while keeping runtime `plan()` and `checkResponse()` untouched. Strips examples/prose, merges discriminated object unions (`oneOf`/`anyOf`) into single-object schemas with preserved enum values and nested properties (falling back to `anyOf` for differing variants), inlines single-use `$defs`, prunes dead `$defs`, and preserves `account_id` guidance and annotations.

| Toolset | Tools | Raw `tools/list` | Slim `tools/list` | Drop |
|---|---:|---:|---:|---:|
| `core` | 92 | 202.7 KB (~52K tok) | **95.5 KB (~24K tok)** | **-53%** |
| `workers` | 83 | 366.0 KB (~94K tok) | **113.8 KB (~29K tok)** | **-69%** |
| `storage` | 78 | 145.0 KB (~37K tok) | **75.7 KB (~19K tok)** | **-48%** |
| `pages` | 24 | 48.7 KB (~12K tok) | **29.5 KB (~8K tok)** | **-40%** |
| `workflows` | 51 | 64.4 KB (~16K tok) | **44.2 KB (~11K tok)** | **-31%** |
| `dns` | 73 | 215.0 KB (~55K tok) | **68.0 KB (~17K tok)** | **-68%** |
| `security` | 54 | 389.5 KB (~100K tok) | **126.8 KB (~32K tok)** | **-67%** |
| `zero-trust` | 87 | 391.7 KB (~100K tok) | **139.0 KB (~36K tok)** | **-65%** |
| `observability` | 80 | 160.5 KB (~41K tok) | **90.5 KB (~23K tok)** | **-44%** |
| `ai` | 67 | 193.0 KB (~49K tok) | **115.9 KB (~30K tok)** | **-40%** |
| Full catalog | 3,076 | 6.29 MB (~1.65M tok) | **3.12 MB (~817K tok)** | **-50%** |

*(Generated Forge tools per pack, measured as UTF-8 JSON bytes with 1 KB = 1,024 B, 1 MB = 1,048,576 B, and ~4 B/tok; local tools `docs`, `whoami`, and pack MCP Apps are listed alongside them. Optional next trim to put `core` under ~20K tokens: ship a tighter `core` preset once usage confirms.)*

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
