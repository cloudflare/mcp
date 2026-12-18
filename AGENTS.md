# AGENTS.md

## Project overview

`cloudflare-mcp` is a token-efficient Model Context Protocol (MCP) server that exposes the entire Cloudflare API (~2,500 endpoints) using Cloudflare's **Code Mode** pattern. Instead of registering thousands of MCP tools, it uses just two tools (`search` and `execute`) that let agents write JavaScript to query the OpenAPI spec and call APIs — fitting all 2,500 endpoints into ~1,000 tokens.

**Production URL:** `mcp.cloudflare.com`

## MCP specification compliance

When modifying MCP or OAuth functionality, **always check the latest published MCP specification**:

- **Specification:** https://modelcontextprotocol.io/specification/2026-07-28
- **Authorization section:** https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization

## Repository structure

```
cloudflare-mcp/
├── src/
│   ├── index.ts                   # Worker entry point & OAuth routing
│   ├── browser-redirect.ts        # Redirects unauthenticated browser page loads on / and /mcp to the MCP docs
│   ├── mcp-handler.ts             # Stateless MCP HTTP handler & deployment guards
│   ├── server.ts                  # MCP server setup & tool registration
│   ├── events/                    # Stateless MCP Events mapping to ANS policies and Vega automations
│   ├── mcp-apps/                  # Shared MCP Apps: defineMcpApp, read-only apiReader, registry, usage events, app-shell
│   ├── worker-diagram/            # The workers_diagram MCP App: collector, tool and React/Kumo view
│   ├── d1-studio/                 # d1_studio MCP App: read-only D1 query card, steps, edit and re-run, fullscreen console (app/machines.ts)
│   ├── dns-records/               # dns_records MCP App: a zone's DNS records (filters, mail mode, zone-wide counts), paged in fullscreen
│   ├── executor.ts                # Code executor (Worker Loader API)
│   ├── spec-processor.ts          # OpenAPI spec $ref resolution & splitting merged paths
│   ├── spec-release.ts            # The pinned spec commit and its artifact names
│   ├── truncate.ts                # Response truncation (~6K token limit)
│   ├── lone-surrogates.ts         # Replaces half emoji (lone UTF-16 surrogates) in every tool result
│   ├── tools/response-body.ts     # Direct tools: a response as JSON, text or MCP binary content
│   ├── lib/isolate.ts             # Isolate-lifetime caches: value, lazy, map, derived
│   ├── lib/isolate-json-schema.ts # Tool schemas converted to JSON Schema once per isolate
│   ├── isolate-cache.ts           # Bundled spec artifacts, forge tool list and skills, cached per isolate
│   ├── response-schema-check.ts   # Validates a body against generated response schemas; value-free violations
│   ├── response-validation.ts     # checkResponse(): sampling, trimming, waitUntil, mismatch events
│   ├── metrics.ts                 # Analytics Engine metrics (auth_user/tool_call)
│   ├── tool-errors.ts             # Why a tool call failed: fixed error kinds for tool_call metrics
│   ├── api-requests.ts            # api_request rows: one per Cloudflare API request, to Basin Pipelines
│   ├── skills/
│   │   ├── types.ts               # Skills extension wire + R2 manifest schemas (Zod)
│   │   ├── tar.ts                 # Minimal tar reader for the GitHub archive
│   │   ├── bundle.ts              # Skill validation, frontmatter, digests
│   │   ├── sync.ts                # Six-hourly incremental cloudflare/skills → R2 sync
│   │   └── handlers.ts            # skills/list, skills/get, resources/* handlers
│   ├── api-permissions.ts         # Connection kinds; authorize(): may a connection use an endpoint
│   ├── api-refusals.ts            # Decides which Cloudflare answers are refusals; reviews execute responses
│   ├── endpoint-permissions.ts    # endpointPermissions(): the spec's permissions plus the corrections below, for every tool surface
│   ├── ruleset-permissions.ts     # Corrects the spec's permissions for zone Rulesets API requests, by phase
│   ├── spend-policy-permissions.ts # The Billing permissions Spend Policies API requests need, which the spec doesn't list
│   ├── d1-query-permissions.ts    # D1's SQL endpoints (/raw, /query) without the D1 Metadata Read the spec lists for them
│   ├── rate-limit.ts              # The API's rate limits: reads them from responses, holds requests back, hints
│   ├── scope-challenge.ts         # Per-request insufficient_scope step-up challenge
│   ├── policy-guards.ts           # Requests that are never sent: spending money, media generation
│   ├── ask-user.ts                # canAskUser(), and the signed requestState that carries answers into a later round of a call
│   ├── charge-confirmation.ts     # Asks the user to confirm an account subscription before it is created
│   ├── clients.ts                 # Known MCP clients that deviate from the spec, and their behavior
│   ├── generated/spec/            # The pinned spec's artifacts as text modules, written with the tools; never edit by hand
│   ├── generated/forge-mcp/       # Direct tools generated by forge (?codemode=false); never edit by hand
│   ├── forge-tools/               # Forge tools service (worker.ts), call planning, Cloudflare policy
│   ├── auth/
│   │   ├── types.ts               # Auth props schemas (Zod discriminated union)
│   │   ├── api-token-mode.ts      # Prefix classification & external resolver
│   │   ├── account-choice.ts      # Asks the user which account a call runs on, when the session has several
│   │   ├── cloudflare-identity.ts # Owner-aware Cloudflare API identity probes
│   │   ├── cloudflare-auth.ts     # PKCE & OAuth utilities
│   │   ├── oauth-handler.ts       # OAuth authorization flow
│   │   ├── refresh-admission-gate.ts # Best-effort per-grant KV refresh admission
│   │   ├── derived-oauth-scopes.ts # Canonical production OAuth scope API metadata, plus the internal scopes
│   │   ├── scopes.ts              # Consent templates and OAuth bootstrap scopes
│   │   └── workers-oauth-utils.ts # OAuth provider helpers
├── tests/                         # Vitest suite (top-level, mirrors src/)
│   ├── setup/msw.ts               # Global MSW server, the only outbound fetch mock
│   ├── helpers/                   # KV/R2/spec fixtures, MCP and OAuth helpers
│   ├── auth/
│   ├── skills/
│   ├── worker.test.ts             # Real worker end to end via exports.default.fetch
│   └── *.test.ts
├── packages/                      # npm workspaces, each with its own package.json, tsconfig, vitest config and check script
│   └── mcp/
├── scripts/
│   ├── cloudflare-account.ts      # The account scripts run cf against
│   ├── seed-r2.ts                 # Seed skills to R2 (cf r2 objects put)
│   ├── build-mcp-apps.ts          # Build every src/<app>/app into app-html.generated.ts
│   ├── generate-tools.ts          # Regenerate src/generated/forge-mcp with forge
│   ├── schema-mismatch-report.ts  # Response schema mismatches by product, for teams
│   └── bench-response-validation.ts # Cost of response schema checks on the generated schemas
├── .github/workflows/
│   ├── ci.yml                     # PR validation
│   ├── forge-tools.yml            # Six-hourly regeneration PR for src/generated/forge-mcp
│   └── bonk.yml                   # AI code review
├── wrangler.jsonc                 # Workers config (dev/staging/prod)
├── wrangler.forge-tools.jsonc     # Forge tools service config (dev/staging/prod)
├── .oxfmtrc.json                  # oxfmt formatter config
└── README.md
```

## Setup

```bash
npm install    # Install dependencies
```

Node 22.18+ required for the TypeScript Oxlint config.

## Cloudflare tooling: Wrangler for the Workers, `cf` for everything else

- **Wrangler** builds, runs, tests and deploys the two Workers from `wrangler.jsonc` and `wrangler.forge-tools.jsonc`: `npm run dev`, `deploy*`, `types`, and the Vitest pool. Workers Builds deploys with `npm run deploy:prod` and `deploy:forge-tools:prod`. Keep these on Wrangler, and don't run `cf dev`, `cf build`, `cf deploy` or `cf migrate` here: in a project with a Wrangler configuration they write their own configuration or fail.
- **Everything else** goes through the [`cf` CLI](https://developers.cloudflare.com/cf/) or the Cloudflare MCP server, not Wrangler: R2 objects, KV, Analytics Engine queries, Workers Builds triggers, looking up resources and any other Cloudflare API call. `npm run seed:*` uploads with `cf r2 objects put`, and `npm run report:schema-mismatches` queries with `cf analytics_engine sql query`. Both select the account in `scripts/cloudflare-account.ts`.
- Find a command with `cf cli search "<task>"`, check it with `cf <command> --help` or `cf schema <command>`, and preview it with `--dry-run`. `cf` signs in with `cf auth login` and keeps its own credentials, or uses `CLOUDFLARE_API_TOKEN`. Docs: [index](https://developers.cloudflare.com/cf/llms.txt), [sign in and accounts](https://developers.cloudflare.com/cf/get-started/), [Wrangler to `cf`](https://developers.cloudflare.com/cf/wrangler/reference/), [`cf` with coding agents](https://developers.cloudflare.com/cf/agents/).
- `cf` can't stream logs yet: use `npx wrangler tail <worker-name>`, e.g. `npx wrangler tail cloudflare-api-mcp` for production. Wrangler's OAuth sign-in has no R2 scope, so don't use `wrangler r2` either.

## Commands

| Command                | What it does                                  |
| ---------------------- | --------------------------------------------- |
| `npm run dev`          | Start local dev server (wrangler dev)         |
| `npm run deploy`       | Deploy to staging                             |
| `npm run deploy:prod`  | Deploy to production by hand (merging to `main` already deploys) |
| `npm run deploy:forge-tools` / `deploy:forge-tools:prod` | Deploy the forge tools service to staging / production |
| `npm run app:build`    | Build every MCP App's HTML (`-- <app>` for one) |
| `npm run generate:tools` | Regenerate `src/generated/forge-mcp` with the pinned `@cloudflare/forge` |
| `npm run types`        | Generate worker type definitions              |
| `npm run typecheck`    | TypeScript type checking (no emit)            |
| `npm run lint`         | Lint with oxlint                              |
| `npm run format`       | Format src/, tests/, scripts/ with oxfmt      |
| `npm run format:check` | Check formatting without modifying            |
| `npm run test`         | Run vitest test suite                         |
| `npm run test:watch`   | Run vitest in watch mode                      |
| `npm run check`        | Run all checks (format, lint, typecheck, test)|
| `npm run seed:staging` | Seed skills to staging R2 (with `cf`)         |
| `npm run seed:prod`    | Seed skills to production R2 (with `cf`)      |
| `npm run report:schema-mismatches` | Response schema mismatch report (see below) |

## Code standards

### TypeScript

- Strict mode enabled
- Target: ES2022, Module: ESNext
- Runtime validation with Zod for auth props and external data

### Formatting & linting

- **oxfmt** for formatting: single quotes, no semicolons, no trailing commas. `format` and `format:check` cover `src/`, `tests/`, `scripts/` and `vitest.config.ts`
- **oxlint** for linting with the shared `@cloudflare/oxlint-config` preset
- Run `npm run format` before committing

### Naming conventions

- `PascalCase` for classes, interfaces, types, enums
- `camelCase` for functions, methods, variables
- `SCREAMING_SNAKE_CASE` for constants

## Architecture

### Two-tool Code Mode pattern

The core innovation: instead of 2,500 MCP tools (~244K tokens), two tools handle everything:

1. **`search` tool** — Agents write JavaScript to query the pre-resolved OpenAPI spec (all `$ref`s inlined). Runs in the forge tools service, next to the spec it ships: `search(code)` loads a sandbox with no network access and the spec as a text module (`src/forge-tools/search.ts`), so the main Worker never holds the 27 MB spec.
2. **`execute` tool** — Agents write JavaScript using `cloudflare.request()` to call discovered endpoints. Runs in an isolated worker with outbound restricted to Cloudflare API URLs only.

`docs` (documentation search) and `whoami` are registered in both tool modes. `whoami` (`src/tools/whoami.ts`) returns the credential's identity as `user:<id>` or `account:<id>` and carries `_meta['openai/profile']` so ChatGPT can tell connected accounts apart. That ID format is a permanent contract: clients store it, so never change it. Its definition is static like every other tool's; only `tools/call` reads the credential.

### MCP HTTP serving

- `src/mcp-handler.ts` uses `createMcpHandler(factory)` directly from `@modelcontextprotocol/server`; this repository does not depend on the Agents SDK.
- Each authenticated request creates an upstream handler whose factory closes over validated `AuthProps`, matching the repository's pre-migration explicit data flow.
- The handler serves MCP `2026-07-28` and keeps the upstream default stateless 2025 compatibility path. Its factory creates a fresh `McpServer` for every request.
- No MCP session ID, protocol transport state, replay store, Durable Object, or Node async-context bridge is used. This server publishes no change notifications, so both tool modes advertise `tools.listChanged: false`. For `subscriptions/listen`, the SDK acknowledges with an empty honored filter and, since it honours none of the requested types, ends the stream straight away with a `complete` result (SDK 2.2.0+). No SSE stream stays open.
- Every 2025-era POST is answered as one JSON response (`serveLegacyAsJson`), not the SDK fallback's SSE stream. JSON keeps the status open for a step-up `403`, is compressed by Cloudflare's edge (which never compresses `text/event-stream`), and costs less CPU. The trade-off is that a long call sends no bytes until its result: Python SDK clients time out a silent response after 300 s, which an SSE keep-alive would have reset. 2026-07-28 requests keep the SDK's automatic shaping: JSON unless a notification streams first, and `subscriptions/listen` is always SSE.
- The server's `instructions` (`CODE_MODE_INSTRUCTIONS` and `DIRECT_TOOLS_INSTRUCTIONS` in `src/constants.ts`, one per tool mode, static) go in both the `initialize` and the `server/discover` result. Hosts that defer tools show them as the server's description (Codex uses them for the tool namespace), so they say what the server is for and name only the mode's tools. Never mention MCP Apps there.
- 2026-07-28 `tools/list` and `server/discover` results carry `ttlMs: 5 min, cacheScope: "private"` (`CACHE_HINTS` in `src/server.ts`, the SDK's `cacheHints`): both depend on the tool mode, and `tools/list` on whether the client declared MCP Apps, so they aren't shared. Each deploy can change them and hosts honour the TTL, so it is short, like the Apps' HTML. `resources/list` is `private` for the same reason, with the same five minutes, since a deploy can add or remove an App's `ui://` page; the skills' other results are `public`. 2025-era results carry no cache fields.
- Deployment-static Host and browser Origin allowlists cover localhost, staging, and production. Do not derive either trust list from the incoming request URL or headers.
- Unauthenticated top-level browser document navigations (`GET` with Fetch Metadata `navigate`/`document`, `Accept: text/html`, and no `Authorization` or `MCP-Protocol-Version`) on `/` and `/mcp` redirect to the MCP docs (`src/browser-redirect.ts`) with `302` and `Cache-Control: no-store` rather than `301`, so browsers never cache a redirect that would break in-browser MCP clients on `/mcp`.

### MCP Events

- `src/events/methods.ts` registers the event catalogue and subscription methods on the authenticated MCP endpoint. It declares the extension under `capabilities.extensions["io.modelcontextprotocol/events"]` and as the earlier draft's top-level `events`, which ChatGPT reads. Failures carry the extension's codes (NotFound `-32023`, Forbidden `-32024`, CallbackEndpointError `-32027`), except for ChatGPT, which implements the draft's `-32011`, `-32012` and `-32015` (`eventErrorCodes` in `src/clients.ts`, read only when a call fails).
- A subscribe or unsubscribe request Cloudflare refuses for a scope an OAuth connection lacks steps up like the tools (`eventsStepUp` in `src/events/step-up.ts`): `authorize()` over every request the method sends (`EVENTS_METHOD_NEEDS`, checked against the requests in `tests/events-e2e.test.ts`) names all the missing scopes in one challenge, `notifications.write` and `workers-observability.write` on a Minimal connection. HTTP-delivery clients get the `403`; `tool`-delivery clients get the Forbidden error with the challenge in `data["mcp/www_authenticate"]`.
- ANS policies/destinations and Vega automations own subscription state. No token or signing secret is stored: the client's `whsec_` secret and callback URL are sealed into the ANS destination secret (ANS presents it on every call), `OAUTH_KV` `mcp-events:subscription:<id>` holds plain routing/expiry and a hash of the signing secret, and the policy description holds encrypted metadata with that hash. A new signing secret gets a new destination. Access is checked on subscribe/refresh, not per delivery. Every token for an account shares one principal, so the KV record is written or deleted only after Cloudflare accepts the caller's change to the policy. Keep KV to hashes, never raw tokens or secrets.
- A successful `events/subscribe` or `events/unsubscribe` also removes, in `waitUntil` with the caller's own credentials, that principal's subscriptions in the account that expired at least 15 minutes ago (oldest first, at most 10 per call, after a fresh re-read of each policy, logged as `mcp_events_sweep`), since nothing else can clean up a subscription nobody refreshes. Each isolate sweeps a principal's account at most once per `SWEEP_COOLDOWN_MS` (30 minutes; the one per-principal `isolate.map`, holding only a time), lists automations and destinations once per sweep, and deletes the policy last, so the next sweep finishes a removal cut short.
- `src/events/callback.ts` opens the sealed destination secret ANS presents, checks the KV subscription record and synchronously signs the MCP callback, with no Cloudflare API call. ANS owns retries. The event ID is a digest of the subscription ID and ANS's `event_id`, never `alert_correlation_id`, which an alert's START and END share; an alert without an `event_id` is answered `204` and dropped (`missing_event_id`), with only its shape logged.
- `npm run test:events` runs local workerd coverage with simulated external HTTP endpoints. See `docs/mcp-events.md` for live tests and lifecycle constraints.

### Asset upload tokens

`GlobalOutbound` checks the configured API origin and base path before selecting credentials for any `execute` request. The four asset upload POSTs (`/pages/assets/check-missing`, `/pages/assets/upload`, `/pages/assets/upsert-hashes`, `/accounts/{account_id}/workers/assets/upload`) require the upload JWT rather than the MCP session token. `src/asset-upload-token.ts` checks shape and expiry; the upload API owns signature and upload-scope validation. The proxy rejects missing or unusable JWTs without sending the request, does not follow redirects or retry network failures, and skips MCP scope refusal review for these requests. All other requests keep session authentication and policy checks.

### Asking the user

The server asks the user a question only as an MCP multi-round-trip (MRTR) elicitation: an `input_required` result the client shows, then retries the same call with the answer in `inputResponses`. It needs no session, KV or Durable Object. `canAskUser` (`src/ask-user.ts`) is true only for a 2026-07-28 request whose envelope declares form elicitation (`elicitation: {}` counts); every other client, 2025-era requests included, keeps the error or block each question replaces. Two questions exist, and a call can ask both:

- **Subscription confirmation** (`src/charge-confirmation.ts`): creating an account subscription is the one request that spends money and is still sent, so the user confirms it first (Software Directory Policy §4.A). The question states the price from the rate plan catalog, and its key holds the account, rate plan and a digest of the request body, so an answer confirms only the exact subscription shown. `execute` learns of the subscription from the sandbox and asks only if every request so far was a read; otherwise it says it did not rerun the program.
- **Account choice** (`src/auth/account-choice.ts`): a call that needs an account, with none passed and several in the session, asks the user to pick one (key `account`, a titled single select of `name (id)` over the session's accounts) instead of failing with `needs_account`. `askForAccount` returns `undefined`, and the error stays, for a client that can't be asked, an account list that isn't known (`knownAccounts`: omitted as too long, or a legacy list probably cut at the first page) and a session with one account. The answer is untrusted: `accountChoice` counts an accepted answer only if it names an account the question offered; decline and cancel are a declined pick (the call sends nothing and says so, with metrics kind `needs_account`), and anything else is read as unasked. The direct tools (`callGeneratedTool`, which also serves App views) plan with the chosen account as the session's. `execute` learns it needs an account only by running: code that reads `accountId` with none resolved throws, and when every request it sent was a read the tool asks and the retry reruns the code with the answer as `accountId`. A run that had already changed something is not rerun, and the error says to pass `account_id`. An explicit `account_id` argument is never asked about.

A call that asks the account and then the subscription must not ask the account again. The account round's answer comes back only in that round's retry, so the subscription question carries it in `requestState` (`carryAccount`, `mintCarriedAnswers`): an HMAC-signed, not encrypted, `{ subject, tool, accountId }` from `createRequestStateCodec` keyed by `MCP_COOKIE_ENCRYPTION_KEY`, valid ten minutes. `createServer` gives `McpServer` its `requestState.verify`, so the SDK rejects a tampered or expired one with `-32602` before any handler runs. `carriedAnswers` also ignores state minted for another credential subject (`credentialSubject`) or another tool, so it can't move an account between users or tools, and `accountChoice` counts a carried account only while the session still offers it, as it does a fresh answer. The state holds no secret and nothing is kept on the server.

### D1 Studio App

`src/d1-studio/` is the `d1_studio` MCP App: one card per call with the answer's rows (Studio's table look, copyable); the earlier queries the agent passed as `steps` are in fullscreen. The tool runs only statements `classifyStatement` (`statement.ts`) proves are one read, and refuses the whole call before sending anything otherwise, since D1's `/raw` has no read-only mode. The view's own re-runs go through `d1_raw`, and in Code Mode the server checks those too (`rawCallRefusal`, the App's `appToolCallRefusal` in `tool.ts`): a body of only `{ sql }` holding one read, never a write, a `batch` or `params`, whatever the view sends. A read the user types in the view (Run, the console) is bounded in both tool modes (`runViewRead` in `app/run.ts`): a query is read as a subquery, 201 rows of it, with a `count(*)` for the band's total past 200, and SQLite's `:N` suffixes for repeated column names taken off; a PRAGMA or EXPLAIN goes as typed, and for a query D1 refuses, `EXPLAIN` of it as typed (compiled, never run) gives D1's own error, its offset moved back into the SQL typed. An App's own tool calls (`registerAppGeneratedTools`) carry a JSON body as `structuredContent` too (the body, or `{ status, body }` for an error), and a text body as `{ text }`, since ChatGPT hands a view's `tools/call` its `structuredContent` and not the text; the view's `runRead` reads that first, then the text. A read from the view waits at most 35 s (`READ_TIMEOUT_MS` in `app/run.ts`), just past D1's own query limit. A refused unknown column or table carries `fix` (`withFix` in `read.ts`: a `PRAGMA table_info` read for each table the SQL names, at most four, then `closest`), so the card can offer `Use starts_at`. The model's text holds at most 20 rows (`modelText`), with a note that the user already sees them in the view, so the model doesn't repeat them as its own table; the view gets up to 200. ChatGPT shows the model `structuredContent` as well as the text, so with a view the same note is the answer's `note` there, a field the view doesn't show. Never add a key to an App's `structuredContent`: Claude validates it against the `outputSchema` it listed before a deploy (`additionalProperties: false`); `tests/d1-studio.test.ts` checks it against the released schema in `tests/fixtures/d1-studio-output-schema.json`. The view:

- No logo, inline or in fullscreen: the tool and server declare `CLOUDFLARE_ICONS`, which the host draws.
- Inline, the card keeps to ChatGPT's and Claude's card rules: its own 1 px frame (`.dq::after` in `d1-studio.css`; the resource sets `prefersBorder: false`, since Codex draws no frame and Claude would draw a second), the host's colours and fonts (`applyHostStyles` in `mount.tsx`), no popovers, spinners or scrolling. Nothing in the tray's corner at rest (hover or focus shows an Edit face); on Claude, Edit opens fullscreen (`editInFullscreen` in `app/run.ts`). A host that lists fullscreen but refuses it, answers another mode or doesn't answer in 4 s (`enterFullscreen`; the Claude iOS app did, December 2026) loses the ⛶ and the card edits in place (`withoutFullscreen`), so a tap never does nothing. On a touch screen the SQL is 16 px in both editors, so iOS doesn't zoom the page when the editor takes focus. Open, it shows the first ten rows, with the columns that fit (`fitColumns` in `app/format.ts`), and the band is one line, `10 of 1,284 rows · 42.7 ms`, with at most two actions and ⛶: CSV and JSON, Copy SQL for a failed query, or Revert and Run while editing. Paging and sorting are fullscreen's.
- Under the editor, the reason lines (`app/verdict.ts`): text after a `;`, several statements or a typo block Run with the reason, a wavy mark and a fix; a write is sent to the chat (`ui/message`) and waits at most 5 s (`unconfirmed`, then Copy SQL); D1's own error for a read, over the agent's rows kept dimmed.
- CSV and JSON copy the whole result, every column, not just what is shown (`copyAllRows` in `app/copy.tsx`): up to 10,000 rows, read past those held with `d1_raw` 200 at a time. The button says its scope (`Copy all 1,284 rows as CSV`), counts while it reads (`Copying 600 of 1,284`), then `Copied 1,284`. A newer copy supersedes one still reading. The console's trio keeps the toast, with Copy all or Export in D1 Studio.
- In the host's fullscreen the view is the console (`app/console.tsx`): the agent's queries and the ones run here, the tables (one `sqlite_master` read, a row per table: `SCHEMA_SQL` in `app/schema.ts`), the editor and the result 100 rows a page. On a phone (under 640 px) the history isn't shown (design review: scrolling back through queries isn't worth the room there) and the tables fold into one button above the editor (`side-fold.ts`), folded again by a pick, and with the keyboard up (under 520 px tall) the editor keeps to 4 lines so the result stays in view. Its history lives above the display switch (`useConsoleHistory`, in `Studio`), so it survives leaving fullscreen. An inline re-run of your own SQL also appears under Run here, and the agent's SQL run again updates the agent's entry (`answerEntryId`), without changing the selected query. A console read you leave keeps going and lands in history (`letGo` in `useRunEffects`), as a Studio tab's run does.

Its states are explicit reducers in `app/machines.ts` (card, run, copy; the console reuses the card machine with `pageSize: 100`), tested in `tests/d1-studio-machines.test.ts`.

### DNS Records App

`src/dns-records/` is the `dns_records` MCP App: a zone's DNS records, read-only. `zone` is the domain (Unicode is sent as punycode) or the zone ID; a name in several accounts needs `account_id`, and a name that isn't a zone says to pass its zone and the record as `name`. `type`, `name` (a label, `@` or the full name, sent as `name.exact`), `search` and `proxied` go to Cloudflare as they are. One read of `per_page=200` (Cloudflare accepts up to 5,000,000; 200 records stay under the 1 MB an App reads) holds at most 200 records, in Cloudflare's order, with `totalCount` and `complete`. An unfiltered zone gets `counts` (by type, and proxied): from the records when all are held, else from `per_page=1` reads of each type's `total_count` plus one `proxied=true` (`readZoneCounts` in `read.ts`), the types the held page shows first, four at a time, stopping once the counts add up to the total, which proves the other types absent: at most 22 reads, about five for a typical zone. Any of them failing leaves every count out, with the reason in `limitations`, never partial counts. `mail: true` (no filters with it) reads MX at the apex, the apex TXT that starts `v=spf1` (quoted or not), `_dmarc` and `*._domainkey` (TXT, or a CNAME delegating them), four reads at once, and gives `mail.missing`, the roles read that hold no record, as facts: no grades. A read that fails after others succeeded returns what was read with `stopped` and the rest as `mail.unread`; a refusal is the tool error with its step-up, from `apiReader`. Fullscreen pages and searches through the generated `dns_records_list`, and copies a zone file with `dns_records_export` (Cloudflare's BIND export, read-only), both `appTools`; in Code Mode `viewReadRefusal` (`guard.ts`) serves only those, for one zone ID: the list with `page`, `per_page` up to 200, `type`, the `name.*` and `content.*` filters, `search`, `proxied`, `order`, `direction` and `match`, the export with the same filters and `include_generated_records`. Without the view, `textResult` lists every record held, one per line; with it, `modelText` lists at most 50 and says the card shows them. `tests/fixtures/dns-records-output-schema.json` is the released output schema: never add a key.

The view (`app/`): `model.ts` is its pure logic (punycode names, the names map, mail roles, full screen's query plan: from the answer, or paged through `dns_records_list`), tested in `tests/dns-records-model.test.ts`. `dns-records-app.tsx` draws the inline cards (zone map, mail, one record, empty), and `workspace.tsx` full screen, by width (`workspaceLayout` in `model.ts`): the table with the inspector beside it from 956 px, the table with a closable inspector docked under it from 600 px (a host's side panel), and cards with a sheet below that. The card's band and full screen's head say only what the card can't show (`bandCaption`, `countLine`): nothing for a whole zone, a filter's words without its count, the mail roles left unread, `First 200 of 5,000 records` for a partial answer; when it was read is their tooltip (`readTitle`). `coverageLine`, with the counts, is for the model (`cardContext`). No proxied/DNS only share or type counts beside it: each row's cloud says it, and full screen's chips count the types. A number or phrase stays only if the user does something with it. Full screen's head is two rows: the zone (and a partial answer's total) with the proxied share (its count and bar) and the mail roles with their counts on the right, then one toolbar of search, proxy switch and type chips, the chips taking the next line whole when they don't fit beside the search. The chips are measured: when they wouldn't fit on one line (two on a phone), or there are more types than `CHIP_TYPES`, one type select takes their place. The inspector's header is one row (type, the whole name, proxy status, close). In light, recessed fills are Kumo's `--color-kumo-recessed`, since ChatGPT's light secondary background is its white card. Nothing is selected, and the chat is told nothing, until the user changes the view (search, filters, sort, page) or picks a record; then `updateModelContext` gets what's on screen (`viewContext`: the filters, the page and its rows, values cut at 160 characters) and the picked record, replacing the last. The view never claims the chat sees it: ChatGPT shows its own Context chip once it has the update, and Claude desktop accepted it without giving it to the model (a local connector, December 2026); Claude reads a view through its app tools instead, which it calls only for a remote connector: the view registers `dns_records_view` (`app/view-tool.ts`, through `mountMcpApp`'s `viewTools`), a read of the view itself that answers with what's on screen, changed or not (`cardContext` inline, `viewContext` and the picked record in full screen). The footer's Copy group (a Kumo `ButtonGroup`, not a menu: a popup brings floating-ui) copies the view as a zone file (`exportArguments`: the view's filters with `include_generated_records: false`, or the whole zone's file, SOA and NS included, when nothing narrows it; a mail view, which has no export filter, and a search the view ran on the records it holds, which Cloudflare's search can disagree with, offer only CSV), or the rows it holds as CSV (no JSON: the chat already has the records as data), and says how it went in place of the range. The mail card's one turn, asking for the missing roles, goes through `sendMessage`, and the card claims nothing afterwards: Claude only fills the composer, ChatGPT sends. A "+N more" line (the names or Also) opens full screen at the first record it hides (`jumpTarget`, applied once, so a reopen keeps the user's search), shown in the inspector but not told to the chat until the user picks a record (`landed`). A host can list full screen and still refuse it: the card reads the answer (4 s, as D1 Studio's), then stops offering full screen, opens a "+N more" list in place and asks the chat to run a search.

### MCP Apps

`src/mcp-apps/` holds what every MCP App shares: `defineMcpApp()` (a tool plus its static `ui://` HTML resource, served in both tool modes, the Cloudflare icon (`CLOUDFLARE_ICONS`, also on `SERVER_INFO`) for the host to draw, since a view carries no logo, and `appTools`, the generated tools its view writes with, which Code Mode lists app-only), `apiReader()` (bounded, read-only Cloudflare API and GraphQL reads with the direct tools' refusal explanations and step-up), `MCP_APPS` in `registry.ts` (the one list an App is added to) and `app-shell/` (the browser-side host connection and Kumo base CSS). Each App lives in `src/<app>/`, with its React/Kumo view in `src/<app>/app/`, built into `app-html.generated.ts` by `npm run app:build`; never hand-edit those. `npm run check` verifies they are fresh and type-checks the view with `tsconfig.app.json`. See `docs/mcp-apps.md` for adding an App and the rules every view follows. Keep raw customer prompts, account output and host screenshots outside this public repository.

Apps are served only to a client that declares them (`src/mcp-apps/capability.ts`): a 2026-07-28 request whose `_meta` envelope lists `text/html;profile=mcp-app` under `extensions["io.modelcontextprotocol/ui"].mimeTypes`, as the Apps spec asks ("Servers SHOULD check client capabilities before registering UI-enabled tools"). `mcp-handler.ts` parses the body once more to decide (`RequestContext.mcpApps`) and hands it to `isLegacyRequest`. The MIME type is compared ignoring whitespace and case. A 2025-era request sends capabilities only in `initialize`, which this stateless server never sees again, so it always counts as not declaring them, and a 2025-era host that renders Apps loses them (accepted); in production (November 2026) 98% of `tools/list` requests, and nearly all of Claude's and ChatGPT's, were 2026-07-28. For any other client:

- Each App's tool is listed as a plain tool (`McpApp.textTool`): no `_meta.ui` or `ui/resourceUri`, and the App's required `descriptionWithoutView`, which promises no diagram, table or card. Its text result is the App's required `textResult`, the spec's text-only fallback, with no view to refer to.
- Code Mode doesn't register the `appTools`, so they are neither listed nor callable (about 25 KB: Code Mode's `tools/list` goes from ~46 KB to ~21 KB). The direct tools list every generated tool anyway.
- `resources/list` leaves out the `ui://` pages; `resources/read` still serves them, since they are static.

The server declares `io.modelcontextprotocol/ui` in its capabilities to every client. A 1% sample of 2026-07-28 `tools/list` and `tools/call` requests logs `mcp_apps <method>: declared=<bool> client="<clientInfo.name>"` (plus `tool=` for calls), to check that the hosts that render Apps declare them on both, including the view's own write calls.

#### MCP Apps usage events

The Apps send anonymous usage counts (`view`, `retry`, `open_link`, `send_message`, `display_mode`, `call_tool`, and `control` for an App's own controls, from its fixed `controls` list through `useRecordControl`; app, host family, display, theme, width band, language) to this Worker's `POST /apps/events` (`src/mcp-apps/usage-events.ts`), which checks each against the fixed vocabulary in `src/mcp-apps/app-shell/usage-event-fields.ts` and forwards it to Sparrow, Cloudflare's event gateway. No user, account or conversation data, by decision: user IDs need a consent flow first. Off until `SPARROW_SOURCE_KEY` (secret) is set; `SPARROW_API_URL` (var), `APP_EVENTS_SAMPLE_RATE` (optional var, 0-1) and `APP_EVENTS_LIMITER` (rate limit binding) configure it. With a key, `resources/read` adds a `<meta name="cloudflare-app-events">` tag to each App's HTML that turns them on for its views (and App results carry `_meta["cloudflare/appEvents"]` for HTML without it), and the CSP's only connect domain is then this Worker's origin; without a key it declares none. See "Usage events" in `docs/mcp-apps.md`.
### Worker diagram App

`src/worker-diagram/` is the `workers_diagram` MCP App, registered in `MCP_APPS`. The read-only collector maps one Worker's configured bindings, triggers and connections, with per-category coverage. See `docs/worker-diagram.md`.

### Worker Loader API

Code execution uses Cloudflare's Worker Loader API to dynamically create isolated worker instances. The API token is passed via props (never enters user code isolate). A `globalOutbound` service restricts network access.

### Authentication

Two credential paths produce the same Zod-validated `AuthProps` union:

- **OAuth mode** (default): `@cloudflare/workers-oauth-provider` validates its own access tokens and restores encrypted Cloudflare OAuth props. The upstream authorization-code and refresh flows use PKCE and remain separate from direct credential resolution.
- **Direct Cloudflare credential mode**: after the provider's internal lookup misses, `resolveExternalToken` validates the bearer against the Cloudflare API and returns request-local props. Prefixes are owner hints: `cfat_` account tokens query only `/accounts`; `cfut_` user API tokens and `cfoat_` Cloudflare OAuth credentials query `/user` and `/accounts`; unprefixed legacy tokens retain response-based inference. Expected failures use the provider's `ExternalTokenError`, which generates RFC 6750/9728 `401`/`403` challenges and preserves retry guidance. Cloudflare refuses an expired or unknown credential with `403 9109: Invalid access token`, the same status and code as a missing permission, so the identity probe reads the message: a rejected credential becomes `401 invalid_token`, as the MCP authorization spec requires, and only a valid token that lacks access gets `403 insufficient_scope`.

Validated direct-credential identity is cached by token hash in `OAUTH_KV`. A valid provider-issued MCP token never reaches the external resolver. One that has expired or been revoked does, after the provider's lookup misses, and the resolver refuses it by shape (`userId:grantId:secret`, which no Cloudflare credential has) with `401 invalid_token`, without probing Cloudflare. Direct-credential identity probes don't retry a 429: the client gets `429 temporarily_unavailable` with Cloudflare's `Retry-After` at once, since retrying spent up to four calls per probe on a token Cloudflare had already rate-limited. The credential is then held by token hash in `OAUTH_KV` until that wait is over, and requests with it are refused without probing again. A credential Cloudflare doesn't recognise is held the same way for a minute, and a `429 10502: Too many authentication failures` is read as `401 invalid_token`, not as a rate limit (see Rate limits of the Cloudflare API). The OAuth callback probe, which a person waits on while signing in, still retries.

Downstream refreshes pass through a best-effort per-grant admission gate. An isolate-local block deterministically rejects same-isolate competitors; an owner-verified KV claim reduces cross-isolate races. A successful callback retains a short 10-second tombstone so the concurrent request burst receives structured `429 temporarily_unavailable` responses instead of independently rotating downstream refresh tokens, while preserving most of Cloudflare OAuth's 90-second upstream retry grace for provider persistence failures. Callback errors release admission. KV is eventually consistent, so this is load shedding and race reduction rather than a linearizable mutex.

The consent page offers minimal, read-only and full-access templates. Minimal is only the required identity, account and offline-access scopes: clients that step up on `insufficient_scope` then ask for each further scope when a refused call needs it (see Step-up). Minimal is the default, including when a client requests only the required scopes. A request for more preselects those scopes only when they stay within read-only (`preselectableScopes`): clients are unverified, so a request that includes write access is offered, but the page opens with nothing chosen and Continue waits for the user to pick. Read-only and full access are built from the production catalog returned by `GET /oauth/scopes` in every deployment. The internal billing scopes (`billing:read`, `billing:write`, `INTERNAL_OAUTH_SCOPES`) are outside that catalog and in no template: a connection gets one only by stepping up. The page has no per-scope picker. A collapsed "Advanced" section shows the selected template's scopes as editable text, one per line; editing them replaces the template (the cards grey out) so users can request a short list, e.g. when a corporate proxy rejects the long Cloudflare authorization URL that full access produces. Scopes outside the catalog block Continue because the provider only approves `scopesSupported`. Cloudflare's authorization screen can only narrow the requested scopes, so the template or edited list is the most a user can grant there. Templates saved in the browser by the old picker still appear and can be removed, but new ones can't be created. Staging may register additional scopes, but the templates include them only after they reach production. Only the user, account, and offline-access OAuth bootstrap scopes sit outside the API catalog. Terraform registration must land before deploying template additions, and removals go the other way round. Merging to `main` deploys, so follow the [scope runbook](https://wiki.cfdata.org/spaces/EW/pages/1489255719) for the order. The app does not impose a scope-count cap.

### OpenAPI spec processing

- One pinned commit of [`cloudflare/api-schemas`](https://github.com/cloudflare/api-schemas)' `openapi.json` serves the whole deployment: `src/generated/forge-mcp/source.json` names it (`{ "commit": "<sha>" }`), and `src/spec-release.ts` reads it (`SPEC_REVISION`, `cloudflare/api-schemas@<sha>`). Never follow `main` at runtime: a spec once dropped 90% of `x-api-token-group`, which refusal explanations and step-up need. The forge tools workflow proposes a newer commit in a pull request with the regenerated tools; reviewing and merging that is how the spec changes. The spec used to come from `cloudflare/forge` releases (`openapi@<sha>`, `openapi.forge.json`), each built from the api-schemas commit in its tag
- The spec ships with the deploy: `scripts/generate-tools.ts` builds its artifacts (`buildSpecArtifacts`) from the same commit as the forge tools and writes them to `src/generated/spec/` as text modules, which the two Workers import. Nothing fetches or syncs the spec at runtime, and the merge that bumps the pin changes Code Mode and the direct tools together. The six-hourly cron (`0 */6 * * *`) syncs only the skills
- The spec lists an operation that exists under both accounts and zones as one `/{account_or_zone}/{account_or_zone_id}/…` operation, which forge generates a tool for, and again under its `/accounts/{account_id}/…` and `/zones/{zone_id}/…` routes, which forge skips (`x-forge-skip`). Only the routes list `x-api-token-group`, so `generate-tools.ts` gives the merged operation the union of its routes' permissions before generating (`inheritAccountOrZonePermissions`). `processSpec` keeps the routes the spec lists and splits any other merged path into them, so Code Mode sees paths it can call as written and `execute` finds an endpoint's permissions by the path it calls. The document gives `account_or_zone` its `accounts`/`zones` enum; `cf` fills it from `--zone`
- All `$ref` references resolved inline before storage
- `openapi.json` describes each response body as the API sends it: in Cloudflare's envelope (`{ success, errors, messages, result }`, plus `result_info` on lists), or bare for the few APIs without one. Forge releases before `openapi@d8e3026` (30 October 2026) left the envelope out of most success schemas; nothing here supports them any more. Nothing rewrites a response or its schema: `spec.json` keeps each schema as it is, `cloudflare.request()` returns the body as it is (JSON parsed, text as a string, binary as a `Uint8Array`, GraphQL as `{ data, errors? }`) and throws for a failed request, and the direct tools check and return the body as it is (see Envelope under Response schema checks)
- `cloudflare.request()` takes what an operation declares the way `fetch` does: `{ method, path, query, headers, body }`. `headers` carries the spec's header parameters (`cf-r2-jurisdiction`, `If-Match`), and `GlobalOutbound` selects credentials as described under Asset upload tokens. The body's JavaScript type alone decides how it is sent: a string, bytes, `Blob`, `FormData`, `URLSearchParams` or stream as it is, anything else as JSON. `Content-Type` defaults to `application/json` for JSON and strings, and `FormData` always gets `fetch`'s own. Nothing sniffs a string: Zaraz publish, the one endpoint whose JSON body is a string, needs `JSON.stringify`. `contentType` and `rawBody` are honoured but no longer documented. `tests/execute-requests.test.ts` sends every header parameter and request media type the spec declares
- Products and minimal operation metadata extracted
- Three artifacts: `spec.json`, `products.json`, and `permissions.json`, each operation's `x-api-token-group` by path and method, which `execute` uses to explain a refused request
- A lone 2025-era `tools/list` for the direct tools is answered by `src/tools/tool-list-response.ts` from the listing encoded once per isolate, before the SDK sees it: the SDK's per-request `JSON.stringify` of the multi-MB listing was ~23% of the Worker's production CPU. Cursors, 2026-07-28 requests and anything unusual still go to the SDK, and `tests/tool-list-response.test.ts` checks both answers are identical
- The main Worker bundles `products.json` and `permissions.json` (`src/isolate-cache.ts` imports them as text modules, ~385 KB) and parses each once per isolate, on first use, so reading them is synchronous and can't fail. `spec.json` stays in the forge tools service only. Tests serve fixtures through `setSpecArtifacts` (`tests/helpers/spec.ts`)

### Direct tools (`?codemode=false`)

`?codemode=false` serves the direct tools forge generates, one per API method. Which methods get a tool, and what they are called, is forge's; Code Mode covers every method.


- `src/generated/forge-mcp/` is TypeScript that `forge generate openapi.json --target mcp` writes, committed and never edited by hand. Each group's `tools.ts` has its tools, each MCP's Tool: schema, hints, and, for a tool with a JSON body on every 2xx response, `outputSchema`, that body's schema (or `anyOf` the distinct ones) with the models it reaches in `$defs`. Under forge's `OPERATION` symbol each tool also holds its operation, which `operation(tool)` reads: the method, the path template, the query parameters, headers and body media types, the method's extensions, and `responses`, the JSON Schema of every response body the method declares, by status, from the shared `outputs.ts` models. `JSON.stringify` leaves the operation out, so `tools/list` never sends it (see Response schema checks); the tools service sends output schemas only when asked (see the output schema bullet below). `schemas.ts` files hold the shared argument models, `source.json` the api-schemas commit they came from (written by `generate-tools.ts`), `index.ts` exports every tool with `operation` and `registerTools`, and `_/tool.ts` is forge's runtime. `plan()` checks a call's arguments with the MCP SDK's `fromJsonSchema` and builds its request with the runtime's `buildRequest`, as plain data (`{ method, url, headers, body? }`) that it hands over RPC as it is. Forge generates no server. oxfmt and oxlint skip it
- `package.json` pins `@cloudflare/forge`, which has the MCP target since cloudflare/forge#71, to the pkg.pr.new build of a commit of `cloudflare/forge`'s main (`https://pkg.pr.new/cloudflare/forge/@cloudflare/forge@<sha>`). `npm run generate:tools` regenerates locally with it, after `forge normalize` rewrites the spec's Fern extensions into the native `x-forge-*` ones (`-- --commit <sha>` picks the api-schemas commit, `-- --spec <file> --commit <sha>` reads a local copy). `.github/workflows/forge-tools.yml` regenerates from `openapi.json` at the latest api-schemas commit that changed it every six hours, runs the type check and tests, and opens or updates the `bot/forge-tools` pull request when the code changes. That pull request also moves `source.json`, the spec pin Code Mode follows, and its summary counts the tools with permissions before and after, warning when a commit drops many. The pull request is opened with `GITHUB_TOKEN`, so CI doesn't run on it; the workflow's own type check and tests are the check. Merging it deploys both Workers through Workers Builds. To change the generator, move the pin to a newer commit's build
- The generated tools run in their own Worker, the **forge tools service** (`src/forge-tools/worker.ts`, `wrangler.forge-tools.jsonc`, `cloudflare-api-mcp-forge-tools[-staging|-dev]`), which the main Worker reaches through its `FORGE_TOOLS` service binding. Code Mode isolates never compile the ~10 MB of generated code: workerd compiles every module a Worker uploads at startup, so in the main Worker a lazy import still cost ~27 ms per isolate, and a separate uploaded module didn't help. The service holds no credentials, makes no requests, and has no route. Its RPC methods are `search(code)`, which runs Code Mode's search code in a `LOADER` sandbox against the spec, `listJson({ outputSchema })`, the tools as `tools/list` sends them as one JSON string, with or without their output schemas, which the main Worker parses once per isolate (`getForgeToolList()` in `src/isolate-cache.ts`; decoding ~3,000 nested objects over RPC cost ~200–300 ms of CPU per `tools/list`), `plan(name, args, { baseUrl, sessionAccountId })`, the request a call makes (`src/forge-tools/plan.ts`), and `checkResponse(...)`, which checks a trimmed response against the generated response schemas. `scripts/generate-tools.ts` writes the spec artifacts to `src/generated/spec/` as text modules from the same commit as the tools, so a pin bump carries both: the service imports `spec.json` for `search` (`src/forge-tools/search.ts`), and the main Worker the other two. The service bundle is ~51 MB of Workers' 64 MiB limit, about 31 MB of it the spec
- `src/forge-tools/cloudflare.ts` applies the Cloudflare policy once per service isolate: `path.account_id` is optional with one description, and so is a merged tool's `path.account_or_zone_id` (the document gives `account_or_zone` its values); when that leaves no path parameter required, `path` is optional too. Permissions come from each tool's `x-api-token-group` extension, which clients never see
- `src/tools/forge-tools.ts`, in the main Worker, serves `?codemode=false`: `docs` and `whoami` itself, and the generated tools from the service. It sends each planned request with the session's token, which never leaves the main Worker, and explains refused calls and steps up OAuth scopes like `execute`
- A direct tool's response is read by `readResponse()` (`src/tools/response-body.ts`). JSON is parsed. Any other body is text when its bytes are valid UTF-8, whatever its `Content-Type`, since KV serves every value as `application/octet-stream`. Bytes that aren't are returned as MCP's own content for them, never as text and never truncated: `image` or `audio` content for those media types, and an embedded `resource` with the bytes as its base64 `blob`, the response's media type and the request URL for any other (an R2 object, a PDF, a zip). A binary error body is named by its size and type. No list of binary media types decides anything. `execute` is separate: its code gets a `Uint8Array`, and bytes in the value it returns appear as `{ base64, byteLength }`, since they can sit anywhere in that value
- `&experimentalOutputSchema=true` (only with `?codemode=false`) turns on output schemas for 2026-07-28 requests: `tools/list` sends each tool's generated `outputSchema`, and a successful call returns the whole response body, which its output schema describes, as `structuredContent`, never truncated, next to the text, which stays the whole response. A request is 2026-07-28 when its `_meta` envelope names a protocol version (`ctx.mcpReq.envelope`); 2025-era requests are served as without the flag, since their clients expect object output schemas and most generated ones are a `$ref`, `allOf` or scalar. The output schemas come straight from the generator, so the Worker only picks a listing. They are the soak's schemas, so a strict client will reject results the response schema checks flag (Hyperdrive's write-only `origin.password`, cloudflare/forge#63). The listing grows from ~6 MB to ~12 MB (0.64 to 0.98 MB gzipped), loaded only when asked for
- Workers Builds deploys the service and the main Worker on every push to `main`. Ship a new RPC method in the service before the main Worker calls it, and in a new environment deploy the service first (`npm run deploy:forge-tools` / `deploy:forge-tools:prod`), since the main Worker binds to it. `npm run dev` runs both, and `npm run types` reads both configs to type the binding. Vitest builds the service with `wrangler deploy --dry-run` and runs it as an auxiliary Worker, so tests call it over the real binding
- Tool names are forge's: each group and the method in camelCase, joined by `_` (`d1_list`, `zeroTrust_access_applications_list`). Arguments are grouped by where they go: `path`, `query` and `headers`, each keyed by wire name, plus `body` (`{ path: { account_id }, query: { per_page }, body }`). The generated input schemas set `additionalProperties: false` on the arguments and each place. `plan()` checks the caller's arguments against the input schema with the SDK's `fromJsonSchema`, as forge's `registerTools` does, compiled per tool on its first call and cached per isolate, before filling in the account: unknown and misspelled names and wrong types are refused with the validator's message, and a parameter sent flat, as the endpoint tools took it, also gets where it goes (`per_page goes in query`). A missing account is asked for as `path.account_id`.

### Skills over MCP

The server implements the MCP Skills extension (`io.modelcontextprotocol/skills`, [SEP-2640](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/stable/skills.mdx)) in both tool modes and serves the skills from [`cloudflare/skills`](https://github.com/cloudflare/skills).

- **Sync:** on its own six-hourly cron (`SKILLS_CRON`), the scheduled handler downloads the repository tarball from codeload (one request, not subject to the GitHub API rate limit), reads it with `src/skills/tar.ts`, and turns each `skills/<name>/` directory into one skill. A skill is left out, with a logged reason, if its directory name isn't a valid skill name, it has no `SKILL.md` frontmatter with string `name` and `description`, the `name` doesn't match the directory, or it exceeds the spec's 512-file / 16 MiB limits. Frontmatter is parsed with `yaml` (core schema) and passed through verbatim as JSON.
- **Storage:** files are content-addressed at `skills/files/<sha256 hex>`, and `skills/manifest.json` holds every entry plus each file's MIME type, encoding and digest. A sync writes only bytes R2 doesn't already hold, writes the manifest after them and only when a skill entry changed, then deletes files that neither the new nor the previous manifest names. Keeping the previous manifest's files covers isolates that still cache it, which relies on the one-hour isolate TTL being shorter than the six-hour sync interval. The served bytes for a digest therefore always match it. A failed sync, or one that finds no valid skills, changes nothing. The manifest records the source commit from the tarball's pax header.
- **Serving:** `skills/list` and `skills/get` return complete manifests (`sha256` digest and size for every file). `resources/read` serves each file at `skill://<name>/<path>`; `resources/list` lists only each skill's `SKILL.md`. Results are the same for every user, so they carry `ttlMs: 1h` and `cacheScope: "public"`, except `resources/list`, which is `private` with `ttlMs: 5 min` because whether it lists the `ui://` pages depends on the client, and which pages on the deploy. An MCP App's HTML, read the same way, carries `ttlMs: 5 min` (`APP_VIEW_CACHE`): a deploy changes it under the same `ui://` URI, and hosts keep it as long as the TTL says (ChatGPT ran the previous view for the hour skills allow). `directoryRead` is not declared because every manifest is complete. Before the first sync the listing is empty, which the spec allows.
- Unknown skill URIs, unknown files and unissued cursors answer `-32602`.

### Refused API calls

Cloudflare answers a missing OAuth scope, an endpoint OAuth can't reach (API tokens), a missing role and a rejected credential all with `10000: Authentication error` or `9109: Unauthorized`, and with either `401` or `403` (Workers KV and D1 writes get `401` for a missing scope). Agents read that as a signed-out connection and ask users to reconnect, which usually changes nothing. So every refused call's tool error names the method, path, status and Cloudflare's errors, and adds an explanation from `src/api-permissions.ts`. A 401 is always a refusal. A 403 is one unless every error Cloudflare sent has a code other than `10000` or `9109`: those answers are about the resource or the account (Zaraz's `403: Forbidden: workflow is not preview`, Images' `5403` without the subscription), so they pass through as Cloudflare's own error, with no explanation or step-up. Measured for #364: with a token lacking the permission, KV, D1, R2, Queues, Vectorize, Workers AI, Images, Pages and DNS answer `10000`, a zone `9109`, and Workers an error with no code. Every tool surface decides refusals with `refusalFor()` in `src/api-refusals.ts`, so they can't drift apart:

- The connection kind comes from the provider's `ctx.auth`. A token the provider issued carries `clientId` and its granted `scope` (`oauth`). A directly resolved credential carries neither (`direct`).
- The endpoint's accepted permissions come from the OpenAPI spec's `x-api-token-group`, which spec processing copies into each `spec.json` operation (so `search` shows it) and `permissions.json`. OAuth scopes share those names (`DERIVED_OAUTH_SCOPES`), except a few that drifted (`/zones` uses the dashboard's `Zone Zone Read`, `Zone Zone Edit` and `Zone DNS Edit`; `Browser Rendering *` is the catalog's `Browser Run *`), which `PERMISSION_ALIASES` maps. Any one permission is enough. When one permission name is both an account and a zone scope (`access.read` and `zone-access.read`), only the variant matching the request path counts. The request path decides, not the template. Forge merges endpoints that exist for both into one `/{account_or_zone}/{account_or_zone_id}/...` template; `src/spec-processor.ts` and `src/forge-tools/plan.ts` split them back, and reading the request keeps the decision right without depending on that.
- Zone Rulesets API requests don't use the spec's permissions as they are (`requestPermissions()` in `src/ruleset-permissions.ts`, applied by every tool surface (`execute`, the direct tools and App reads in `src/mcp-apps/api-read.ts`) before `authorize()` through `endpointPermissions()` in `src/endpoint-permissions.ts`, which holds the order of every correction). Forge's account/zone merge keeps only the account variant's `x-api-token-group`, so the zone paths list Account Rulesets, Account WAF and the like, and none of Cache Settings, Zone WAF or the other zone permissions `cloudflare/api-schemas` lists. The spec also lists one set for every phase. Each phase is granted by its own permissions. So a zone phase entry point (`/zones/{zone_id}/rulesets/phases/{phase}/entrypoint` and its versions) accepts only the permissions that grant its phase (`http_request_cache_settings` → Cache Settings; `http_request_firewall_custom` → Zone WAF or Account WAF), and a step-up asks for the phase's own product (`permissionsToAskFor`, Zone WAF rather than Account WAF). The other zone ruleset endpoints (and unmapped phases) accept the permissions that grant zone rulesets in general instead of the spec's, so Account Rulesets is never asked for on a zone path. Without this, a Cache Rules request asked for `account-rulesets.read`, still failed once granted, and was then blamed on the user's role. Account requests keep the spec's list. Revisit the zone list once forge keeps both variants' permissions.
- Spend Policies API requests (`/accounts/{account_id}/billing/spend-policies` and below) have no `x-api-token-group` in the spec, so `spendPolicyPermissions()` in `src/spend-policy-permissions.ts` fills them in, through `endpointPermissions()`, on every tool surface: GET/HEAD accepts Billing Read or Billing Write, anything else Billing Write. A refused OAuth request then steps up to `billing:read` or `billing:write` (internal scopes, never in a template) instead of being told reconnecting won't help. The spec's permissions win once it lists them.
- D1's SQL endpoints (`POST /accounts/{account_id}/d1/database/{database_id}/raw` and `/query`) list D1 Metadata Read in the spec, but D1 refuses a credential holding only that with `403 7403: The given account is not valid or is not authorized to access this service` (measured December 2026; D1 Read runs the same `SELECT`). `d1QueryPermissions()` in `src/d1-query-permissions.ts` drops it, through `endpointPermissions()`, so a connection holding only `d1.metadata_read` is told it lacks a scope and steps up, instead of being told it already has one. `7403` counts as a refusal code next to `10000` and `9109` (`src/api-refusals.ts`). An App that reads through a POST can name the permission its step-up asks for (`askFor` on a `readPosts` entry): D1 Studio asks for D1 Read, where a POST to `/raw` otherwise asks for `d1.write`.
- An OAuth connection holds only the accounts picked on Cloudflare's consent screen. A D1 database in another account answers 401 `10000` to its GET and 403 `7403` to SQL, while `/user` still answers (measured December 2026), which agents took for a broken D1 read scope. A refused or failed App read whose path names an account the session wasn't given adds `unknownAccountHint()` (the session's accounts), as the direct tools and `execute` do, and for OAuth says to reconnect and select that account (`accountNotes()` in `src/mcp-apps/api-read.ts`).
- `authorize()` turns the endpoint's permissions and the connection's scopes into one decision: `granted`, `missing` (with the options and the one scope to ask for), `unreachable` (no OAuth scope covers it), `direct` or `unlisted`. The decision picks the explanation, for 401 and 403 alike. The connection lacks every scope the endpoint accepts: grant one. No OAuth scope exists for the endpoint: use an API token. For a direct credential: these are the permissions the token needs. The status matters only where the scopes can't decide: the spec lists no permissions, or the connection already holds an accepted scope (403: usually the user's role, reconnecting won't help; 401: ambiguous, since the edge API gateway, which serves KV, D1, Workers AI, Browser Rendering and Workflows, answers every authorization failure with 401 `10000`, so the agent is told to reconnect only if other requests fail with 401 too).
- `execute`: `GlobalOutbound` passes every response through `reviewResponse()`, which sets the explanation in an `X-Cloudflare-MCP-Refusal-Hint` response header. The sandbox puts it in the error it throws, so it survives code that catches the error. `execute` matches the path against the bundled `permissions.json` templates, looked up only for refusals and successful JSON GETs from OAuth connections; parsing the ~25 MB `spec.json` there could exhaust the isolate's memory. The direct tools build their result with `apiCallResult()` (`src/tools/api-call-result.ts`), using the permissions of the tool's method.

#### GraphQL refusals

The GraphQL Analytics API isn't in the spec and answers a missing permission with `200` and `data: null`: a zone dataset names `com.cloudflare.api.account.zone.analytics.read`, an account dataset says only `authorization denied` (measured for #364). The `execute` sandbox marks those errors, and the host explains them as a refusal of `Analytics Read` (`analytics.read`) or `Account Analytics Read` (`account-analytics.read`) and steps up for a missing scope. The sandbox counts GraphQL POSTs as reads for replay safety, since the API has no mutations. When `execute` code puts an account the session can't use in a refused request's path, the error names the session's accounts (`unknownPathAccountHint`), as the `account_id` argument already did.

#### Lists emptied by permission

Cloudflare refuses some endpoints without the permission (D1, KV, R2) but filters the lists of others to what the credential may see: with only `user:read account:read`, `GET /zones`, `/accounts/{account_id}/workers/scripts`, `/workers/scripts-search` and `/access/identity_providers` all answer `200` with an empty `result` and no error or header that says so (measured for #302). Agents then report an empty account, and since Minimal is the default most first reads go this way. So `refusalFor()` refuses such a list as `403`, with the same explanation and step-up as a real refusal, when `emptyListProvesNothing()` holds:

- A GET from an OAuth connection whose decision is `missing`. A direct credential's permissions are unknown here.
- An empty list, in the envelope's `result` or bare. A list with rows is never doubted.
- None of the endpoint's permissions is Account Settings Read, Memberships Read or User Details Read. The baseline scopes sit outside the catalog and grant those for some endpoints (`/accounts/{account_id}/members`, `/memberships`, `/user/invites` answer with data) but not others (`audit_logs`, alerting refuse), so an empty list there could be genuine and is left alone. They are never counted as held for a real refusal.

The refusal's body (`filteredListBody()`) says Cloudflare answered 200 with an empty list, so the error doesn't pretend Cloudflare sent the 403. An account that really has none is asked for the scope once; after that the empty list is trusted. `execute` reads the body only once the decision is `missing`, and not when `Content-Length` exceeds 4 KB.

#### Step-up (`insufficient_scope`)

When `authorize()` decides `missing` for a refused request, and names one scope, the tool asks the client to re-authorize. The challenge comes from `insufficientScope()` in workers-oauth-provider and names the baseline (`user:read account:read`), every scope the connection already holds, and the missing one. The spec makes accumulating scopes the client's job, but Codex re-authorizes with exactly the challenged scopes, Claude's connector docs ask servers to list everything the user still needs, and a new grant replaces the old one, so naming only the missing scope would drop the rest.

How the challenge reaches the client depends on the client (`src/clients.ts`):

- `http` (the spec, and every client not listed): the `403` with `WWW-Authenticate: Bearer error="insufficient_scope"` replaces the response. Claude and Claude Code step up on it and retry the call; an error tool result never prompts them.
- `tool` (Codex and ChatGPT): the error tool result is sent with the challenge in `_meta["mcp/www_authenticate"]`. They step up only on this; an HTTP `403` fails their tool call (openai/codex#20518).
- `?scopeChallenge=http|tool` overrides the client's delivery, for testing a client.

- The challenge is raised only after Cloudflare answers, never beforehand from the spec, because the permission-name mapping isn't reliable enough to block calls on: `/accounts/{account_id}/members` answers without the Account Settings Read scope the spec lists. A list emptied by permission counts as a refusal (above).
- Retrying has to be safe. A direct tool makes one request. In `execute`, the refusal must be what made the code fail, and every request the code sent must have been a GET/HEAD or refused (the sandbox wraps `fetch` before the code runs). Otherwise the tool error says why the code wasn't retried.
- The sandbox reports the scope (`X-Cloudflare-MCP-Missing-Scope` from `GlobalOutbound`), so it is untrusted. The host accepts only catalog scopes the connection lacks. Code that lies can only trigger a challenge it could also get by calling the endpoint.
- A connection that already holds an accepted scope is never challenged, so a wrong pick can't loop.
- 2025-era POSTs are served as JSON (`enableJsonResponse`) rather than the SDK fallback's SSE, so the status is still open when the response becomes the `403`.

### Rate limits of the Cloudflare API

`src/rate-limit.ts` owns this; read its header comment first. Change the behavior there, not in the callers.

What the API sends (measured, November 2026):

- Each limit is a token bucket. `Ratelimit-Policy: "default";q=1200;w=300` is 1,200 requests refilling in 300 seconds, 4 a second. `Ratelimit: "default";r=1147;t=14` is 1,147 left and 14 seconds until the bucket is full again, so `t` is not a window reset. Sixty requests at once took `r` from 1199 to 1141, and 15 seconds later it was 1199 again.
- `default` is the per-user limit most endpoints share. Some have their own: R2 `rtwo_gw_apigw`, `GET /zones` `list_zones`, `registrar_domain_check`. D1 and KV, on the edge API gateway, send neither header.
- An empty bucket is a 429 with `Retry-After`. The wait differs by limit and is not `t`: `default` sends `retry-after=1` with `r=0;t=300`, R2 sends `retry-after=300` with `r=0;t=300`, `registrar_domain_check` 60, Browser Rendering `retry-after=10` and no `Ratelimit`. Product 429s from URL Scanner and Email Routing carry an untouched `"default";r=1199;t=1` and no `Retry-After`. The docs' five-minute block for `default` did not show in these headers.
- Rate-limited identity probes: in a 6-minute tail, 54 of 207 carried the gateway's `retry-after=1 ratelimit="default";r=0;t=300` and 153 carried no rate-limit header at all. Those are tokens Cloudflare doesn't recognise: a well-formed unknown token gets `403 9109: Invalid access token` five times in a minute, then `429 10502: Too many authentication failures` with no `Retry-After` and no `Ratelimit`, on `/user` and `/accounts` alike (reproduced with curl). `fetchWithRetry`'s `failed … status 429` line logs the headers and the Ray ID.
- In a week of production logs (November 2026) about 98% of this server's 429s were identity probes of direct credentials, 1.2 to 2.4 million a day: a rate-limited probe caches nothing, so every request with that credential probed again. They log `fetchWithRetry: failed caller=api_token_identity_probe … status 429`, not `fetchWithRetry: 429`, which is how the first analysis missed them. `execute` sent the rest, 20,000 to 70,000 a day, mostly code looping over hundreds of R2 objects after the bucket was empty.

What the server does:

- **Holds** (`holdOf`): every response becomes at most one hold, the time requests under the same limit should wait. Below a reserve of 5% of the quota it is the time the bucket takes to refill to the reserve, at most 5 seconds, so a run settles at the refill rate without emptying the bucket. On a 429 it is the wait Cloudflare gives.
- **Scope** (`holdScope`): a response names its limit, not the other endpoints under it, and nothing is guessed. `default` holds every request, also when a 429 names it as exhausted next to another limit. Any other limit holds the operation that reported it, on the same account or zone, found in the spec. A limit that covers more costs one 429 per further operation.
- **`execute`**: `GlobalOutbound` passes the hold in `X-Cloudflare-MCP-Rate-Limit`, and the sandbox's `fetch` wrapper applies it for the rest of the run. It waits out a hold of 5 seconds or less and answers a request under a longer one itself with a 429 the error calls "not sent". A run waits 30 seconds in total, counting a hold that requests sent together wait out at the same time once; after that a held request is not sent either, so the call returns an error that says how far it got before the TypeScript SDK's 60-second request timeout cuts it off with nothing. A "not sent" answer involves no I/O, so code that retries a held request in a loop would spin until the Worker runs out of CPU or memory (two `exceededMemory` outcomes in the first hour of #391, which was rolled back). Each answer therefore yields to the event loop, and after 1,000 of them the run is stopped with an error. A stopped run sends and answers nothing more, whatever its code is still doing. A hold only stops requests not yet sent, so the wrapper lets at most 20 requests of a run wait for Cloudflare's answer at once (`MOST_IN_FLIGHT`): a batch sent under an exhausted limit has at most 20 refused, and a hundred healthy requests go out in five rounds. Workers' own limit of six open connections does not do this, since each request is its own `GlobalOutbound` invocation: code that sent 125 R2 requests with `Promise.all` had every one refused before the first 429 came back (`limited=125 not_sent=0`, about 4,400 refusals in six minutes from one client). Each run a limit touched logs `execute rate limits: limited=<429s> not_sent=<saved> waited_ms=<paced>`.
- **Retries**: the sandbox's `fetch` wrapper sends a request Cloudflare answered with a 429 again, up to three times, once the hold that 429 set is over. A 429 with no wait (D1, KV, URL Scanner) is held for a backoff of 1, 2 and 4 seconds. `GlobalOutbound` retries no 429 itself (`retryRateLimited: false`): a wait there held back none of the run's other requests and was not counted in its budget, so a loop over a product limit slept up to 7 seconds per request until the client gave up. When the hold is longer than 5 seconds or the budget is spent, the code gets the 429. The direct tools make one request and still retry in `fetchWithRetry` (`src/utils/fetch-retry.ts`): after the server's wait when it is 5 seconds or less, with backoff when the server gives none, and not at all when it asks for longer. A POST or PATCH that fails on the network is not sent again (`retryNetworkErrors: false`): it may have reached Cloudflare, and a second create would make a second resource. Nor is any call to a tool an MCP App's view writes with (`resendsAfterNetworkError`, `src/tools/network-retry.ts`; `MCP_APP_WRITE_TOOL_NAMES`, any App tool that isn't a GET or HEAD, so the view's reads such as `dns_records_list` and `dns_records_export` are resent like any GET), for every caller, since with `?codemode=false` the server can't tell the view's call from the model's: a view's click is one request, and a write with no answer is reported as maybe made, so the user decides whether to send it again.
- **Hints** (`rateLimitHint`): every 429 tool error, in Code Mode and the direct tools, says how long Cloudflare asks to wait. The wait is in headers the agent never sees.
- **Identity probes** (`src/auth/api-token-mode.ts`): a direct credential whose probe Cloudflare refuses is held in `OAUTH_KV` (`api-token-rate-limited:v1:<token hash>`, only the refusal and the time the hold ends), and requests with it are answered from the hold without asking Cloudflare. A rate-limited credential is held for the `Retry-After` it got and answered `429 temporarily_unavailable` with what is left of the wait. A credential Cloudflare doesn't recognise is held for a minute and answered `401 invalid_token`; `429 10502` counts as that, since it is Cloudflare's answer to a token that keeps failing. Answering it as a rate limit told clients to try again later, and each try was two more failures. Each held request logs `api_token_identity_probe held:`.
- **Not done**: nothing about API calls is remembered between tool calls, so a direct tool call is never paced and an agent that ignores the hint gets one 429 per call. Remembering would need KV or a Durable Object per credential to copy a counter the API already keeps; one isolate serves every user, so it can't live in the isolate.

To check it in production, search Workers Logs for `fetchWithRetry: failed caller=api_token_identity_probe` (refused probes), `api_token_identity_probe held:` (probes not sent), `fetchWithRetry: 429` (refused `execute` and tool requests, with their headers) and `execute rate limits:`. Watch `$workers.outcome` for `exceededMemory` and `exceededCpu`.

### Known MCP clients

`src/clients.ts` lists the clients that need behavior other than the spec's, and how to recognise them: an exact Client ID Metadata Document URL (no I/O), or a registered client's redirect URI host (one KV read, through `OAUTH_PROVIDER.lookupClient`). Add an entry only for a client that deviates, with only the `ClientBehavior` fields that differ; every other client gets `SPEC_BEHAVIOR`. Identify the client lazily, only when the behavior is needed.

### Isolate caching

A warm isolate serves many requests, so anything that doesn't depend on the request is built once and reused. Use `isolate` from `src/lib/isolate.ts` rather than a module-level `let` or `Map`:

- `isolate.value(load, { ttlMs })`: an async load shared by concurrent requests (one read from the forge tools service on a cold isolate, not one per request), reloaded after `ttlMs`. A failed load is not cached. A load belongs to the request that started it: if that request ends first, workerd rejects every other request's wait on it and the promise never settles. A request whose wait fails, or lasts 15 seconds, takes the load over in its own request, and later requests share that one.
- `isolate.lazy(build)`: a synchronous value built on first use.
- `isolate.map({ maxEntries, maxSize, sizeOf })`: values by key, cleared when a cap would be passed, so a long-lived isolate can't grow without bound.
- `isolate.derived(compute)`: a value computed from another cached object (an index, serialized bytes), keyed on that object's identity, so it is recomputed when the source reloads.

Tool and method schemas are module-level constants, not built per request; wrap a tool's zod schema in `withCachedJsonSchema` (`src/lib/isolate-json-schema.ts`) so the SDK's per-`tools/list` JSON Schema conversion runs once per isolate.

Every cache registers itself; `isolate.resetAll()` returns a test to a cold isolate. One isolate serves every user, so never cache anything per request, per user or per credential this way.

### Response truncation

Responses capped at ~6,000 tokens (~24KB). `src/truncate.ts` shrinks oversized JSON structurally so it stays valid JSON: arrays keep whole items from the start and end with a `--- TRUNCATED --- N more items` element, long strings are clipped, and objects drop their largest values first, naming them in a `--- TRUNCATED ---` entry. Plain text is cut at the cap and followed by a notice with the original size.

A cut never splits an emoji: `sliceWholeCharacters` keeps a surrogate pair whole or drops it whole. Half of a pair can still come from the API itself, and `JSON.stringify` writes it as an escape such as `\ud83d`, which strict JSON parsers refuse: Codex's `serde_json` closes the connection. So `src/lone-surrogates.ts` replaces each lone surrogate with U+FFFD in the values the formatters serialize, and in every `tools/call` result in both tool modes, by wrapping the server's `tools/call` handler in `createServer` before any tool is registered.

The cap is on by default in Code Mode and off for the direct tools (`?codemode=false`): `createServer` defaults `truncateToolResult` to `codemode`. Clients without code mode of their own use our Code Mode, where results go straight to the model. Clients with their own code mode use the direct tools and parse each result in their own code, so a capped result would lose data.

In Code Mode, `search` and `execute` take an optional `truncate` boolean. `truncate: false` returns that call's result whole, for an agent writing it to a file or pipe rather than reading it; `truncate: true` caps it. An omitted `truncate` uses the connection's default. Its description doesn't state the default, because the tool metadata is the same for every connection. The direct tools take no such argument.

`?truncateToolResult=` still sets the connection's default in either mode (on unless the value is exactly `false`), but it is no longer documented in the README. It stays because clients use it: ~60,000 `/mcp?truncateToolResult=false` requests in a sampled week of Workers Logs, and removing it would start truncating their results. `src/mcp-handler.ts` reads it next to `?codemode=false`.

### Response schema checks

The direct tools (`?codemode=false`) check every JSON response, success or error, against the response schemas forge generates and record each mismatch, so product teams can fix their schemas before tools advertise an `outputSchema` (#320). Code Mode is not checked.

- **Schemas:** forge's MCP target generates each tool's `responses` from forge's model of the spec, not the raw OpenAPI: read-only fields are kept, descriptions dropped, and `nullable` is a union with `null`. They ship with the generated tools in the forge tools service, so nothing is fetched or parsed to check a response. The main Worker never loads them.
- **Flow** (`src/response-validation.ts`): `checkResponse()` samples (`RESPONSE_VALIDATION_SAMPLE_RATE`, 0-1, unset means 1), skips bodies over 1M characters, and in `waitUntil` trims every array to its first 25 items and calls the service's `checkResponse` RPC. The service finds the generated tool by its `METHOD template`. Everything is caught, so nothing can change or fail a tool result.
- **Envelope:** each generated schema describes the whole body, as the API sends it, envelope included, so success and error bodies are checked whole and reported instance paths are where the field is in the response (`/result/subdomain`). An API whose schema and body disagree about the envelope reports it at the root, which is a spec error to fix upstream (`/slurper/jobs` sends a bare list). Mismatches recorded before `openapi@d8e3026` came from schemas without the envelope, checked against the envelope's `result`.
- **Validation** (`src/response-schema-check.ts`, in the service): `@cfworker/json-schema` 2020-12, against the status's schema, then its class (`4XX`), then `default`; validators are compiled per tool and cached per isolate. A short-circuit pass finds the first violation; invalid bodies are validated again to count them. A check costs at most ~10 ms. `npx tsx scripts/bench-response-validation.ts [tool ...]` measures it.
- **No customer data:** events and logs hold keywords, schema locations and instance paths only. Array indices and keys the schema doesn't declare become `*`; the validator's messages are never recorded.
- **Recording:** one `response_schema_mismatch` Analytics Engine event per mismatching response (layout below), naming the generated tool and the spec revision (`source.json`), and one `console.warn` line with up to five violations.
- **Report:** `npm run report:schema-mismatches -- [--env production] [--days 7] [--product dns_records]` groups mismatches by product → operation → violation, each row linked to its spec revision. It runs the query with `cf`, which needs Account Analytics Read; `--format sql` prints the query and `--from-json` renders a result run elsewhere, such as through the Cloudflare MCP server.

### Usage metrics (Analytics Engine)

`TELEMETRY.md` tells users what the server records and what it doesn't, and the public docs link to it. Update it in the same change whenever an Analytics Engine event, an `api_request` field or what `submit_feedback` sends is added, changed or removed.

Tool usage is tracked via the `MCP_METRICS` Analytics Engine binding into the shared `mcp-metrics-{dev,staging,production}` dataset — the same dataset used by the per-product Cloudflare MCP servers (`cloudflare/mcp-server-cloudflare`), so this server shows up alongside them under server name `cloudflare-api`.

- `src/metrics.ts` mirrors the upstream `@repo/mcp-observability` schema. The blob/double layout is **positional and must not change**: `index1` = event type, `blob1`/`blob2` = server name/version (reserved), `blob3` = userId, `blob4` = toolName/errorMessage, `double1` = errorCode.
- `tool_call` adds who made the call, so usage can be broken down by harness: `blob5` client name and `blob6` version (the 2026-07-28 `_meta` clientInfo, else the User-Agent's product name and version), `blob7` the User-Agent's first product token only, `blob8` protocol version (the envelope's, else the 2025-era `MCP-Protocol-Version` header's when the SDK supports it, else `2025`), `blob9` tool mode (`codemode`/`direct`), `blob10` connection kind (`oauth`/`direct`). The OAuth client ID is deliberately not recorded: a registered one is a stable per-installation identifier, and blob5–blob7 already name the client. A 2025-era client names itself only in `initialize`, a request of its own here, so its User-Agent stands in. Upstream's `mcp_request` event in the same dataset records the protocol as an era (`protocolEra`: `legacy`/`modern`) and the client in blob4/blob5, so a cross-server query by harness has to map the two. `toolCallClient()` builds these from the request (`RequestContext.client`, set in `src/mcp-handler.ts`) and the call's context.
- A failed `tool_call` also says why: `blob11` the error kind and `double2` the HTTP status of the Cloudflare API answer that failed it (0 when there was none, including a request that was never sent; a refusal Cloudflare sent as a 200, a list emptied by permission or a GraphQL `data: null`, is the 403 this server reports it as). A successful call leaves both out, and a failure without a client still fills blob5–blob10 with nulls so blob11 stays in place. The kinds are the fixed labels in `src/tool-errors.ts`, never a message. A tool tags its error result with `classified()`, which keeps the tag in a `WeakMap` so it never reaches the client, and the metrics read it with `toolErrorOf()`; an untagged error is `other`. `formatError()` and `toolError()` take the kind as a required argument, so an error built with either is always tagged. In `execute`, `GlobalOutbound` names a refusal's or a policy refusal's kind in `X-Cloudflare-MCP-Error-Kind`, the sandbox reports it with the failing status, and the host keeps only a known kind (`executionErrorKind()`).
- `response_schema_mismatch` (see Response schema checks) keeps those positions (`blob3` userId, `blob4` toolName, `double1` = 0) and adds: `blob5` method, `blob6` path template, `blob7` product, `blob8` the generated tool whose schema was used, `blob9` response key (`200`/`4XX`/`default`), `blob10` first violation's keyword, `blob11` its schema location (`#/components/schemas/<name>/…` or `#/responses/<key>/schema/…`), `blob12` its instance path (`/result/*/id`), `blob13` the spec revision the generated schemas came from (`cloudflare/api-schemas@<sha>`; `openapi@<sha>`, the Forge release, before), `double2` HTTP status, `double3` violation count, `double4` sample interval (1 / `RESPONSE_VALIDATION_SAMPLE_RATE`), `double5` 1 if `double3` is exact, 0 if a lower bound.
- `mcp_events_call` (see MCP Events) is one event per `events/list`, `events/subscribe` and `events/unsubscribe` request, keeping `blob3` userId and `blob4` the method, with `blob5`–`blob10` the client exactly as `tool_call` has it (always filled, nulls where unknown), `blob11` the error kind (`not_found`, `forbidden`, `callback_endpoint`, `api_error`, `internal`; `EventsCallError` in `src/metrics.ts`), `blob12` the callback failure reason for `callback_endpoint`, `blob13` the event name (cut at 128 characters; none for a list), `double1` the JSON-RPC error code (0 on success) and `double2` the HTTP status of the Cloudflare API answer that failed it, else 0. `classify()` in `src/events/methods.ts` maps a thrown error to the JSON-RPC error and the kind in one place. Params the SDK rejects before the handler runs are not recorded.
- `mcp_events_callback` is one event per request ANS makes to `/events/ans/{id}`: `blob3` null (delivery has no user), `blob4` the outcome (`CallbackResult` in `src/events/callback-outcome.ts`, whose table fixes the status each outcome answers ANS with), `blob5` its detail (`mismatch`: `account_id`, `policy_id` or `alert_type`; `unreachable`: `timeout`, `connection_refused`, `tls_error`, or `other` for a throw that isn't a network failure), `blob6` the alert type, `blob7` the subscription ID (a hash) when the path matched, `double1` the status answered to ANS, `double2` the subscriber's status (0 if it never answered) and `double3` the milliseconds its fetch took. `handleAnsCallback` builds the response, the `mcp_events_callback` log line and the event from one result. See `docs/mcp-events.md` for the outcomes and a query.
- `attachMetrics()` in `src/server.ts` wraps Code-Mode `registerTool` calls; the direct tools' `tools/call` handler records the same `tool_call` events directly. Neither records a round that asks the user (`input_required`): the retry that carries the answer is the call. `auth_user` events are emitted from the OAuth handler.
- **No `session_start`**: MCP `2026-07-28` has no protocol sessions or `initialize` handshake. The 2025 compatibility path also creates a fresh server for each request and retains no initialization state. Each `tool_call` carries its client instead (above).
- The tracker is tolerant of a missing binding (no-op in tests/local dev) and swallows write errors so metrics can never break a tool call.
- Query via the Analytics Engine SQL API: `SELECT ... FROM 'mcp-metrics-production' WHERE blob1='cloudflare-api' AND index1='tool_call'`.

### Request rows (`api_request`, Basin Pipelines)

`src/api-requests.ts` records one row per Cloudflare API request an `execute` run or a direct tool sends, so agent workflows, N+1 fan-out, retry loops and scope refusals can be found for each endpoint. A row holds the request's OpenAPI path template, its method, `ts` (an RFC 3339 string), `status` (0 when Cloudflare gave no answer), `error_kind` (the `tool_call` kinds), `not_sent`, timings (`t_ms` since the run started, `duration_ms`), `caller` (a keyed hash of the credential, below) and the client fields `tool_call` has (harness, harness version, user agent, protocol, tool mode, connection, server version). The wire contract is `ApiRequestRow`, and `src/api-requests.schema.json` is the Basin stream schema it must match: the stream drops a row that doesn't, without any notice, and `tests/api-requests-worker.test.ts` checks every recorded row against it.

- **Never in a row:** query strings, bodies, header values, raw paths, account, zone or resource IDs, or code. A path that matches no template in `permissions.json`, and any URL outside the API base, is `(unmatched)`. Two exceptions: the GraphQL Analytics API, which the spec lacks, is `/graphql`, and an R2 `{object_key}` or a Workers AI `{model_name}` that contains `/` still matches its template. In a sample of 11,148 production `execute` requests from Workers traces (2026-12-04), they were 12.3%, and 0.4% stayed unmatched.
- **Where:** `execute` records in `GlobalOutbound.fetch`, a wrapper around `forward()` (the proxy's logic), from the response's status and the `X-Cloudflare-MCP-Error-Kind` and `-Not-Sent` headers. `runExecute` mints the `ApiRun` and passes it in the outbound props. A direct tool records after `fetchWithRetry` in `callForgeTool`, as a run of one. A request that is not sent records `not_sent` with status 0 on both surfaces, whatever status the host made up for the refusal (as `double2` is 0 for `tool_call`); its `error_kind` is still the host's kind, else classified from the made-up status. For `execute`, that covers a policy refusal and a URL outside the API base. A call that sends no request (invalid arguments, a missing account, a confirmation) records no row. A request the `execute` sandbox holds back for a rate limit never reaches the host, so it has no row either, and one that fails with a network error records none. The generated tools an MCP App's view calls on a Code Mode server (`registerAppGeneratedTools`) record no row yet: their `AppContext` has no request client, so they pass `run: undefined`.
- **Caller:** `callerKeyOf` is the first 16 bytes of HMAC-SHA256(`API_REQUEST_CALLER_KEY`, `user:<id>` or `account:<id>`) as hex, minted with the run, so distinct callers can be counted (a minimum-*k* threshold, cross-run analysis) without recording who they are. It is the same for a credential across token refresh and reconnection, and can't be reversed without the secret. It has its own secret so it can't be matched with the feedback API's caller hash. Rotating the secret starts every caller over. Without the secret, `caller` is empty. It is a Worker secret (`wrangler secret put API_REQUEST_CALLER_KEY`), never config.
- **Not recorded, on purpose:** a link from a rerun to its first run (a step-up or a confirmed subscription comes back as a new tool call, with no state to link), a per-run sequence number or request count (each request is a separate `GlobalOutbound` invocation; a lost row shows as a `stage: send` log with its `run_id`), and item counts of list responses (every list response would be cloned and parsed).
- **Order:** each request is its own `GlobalOutbound` invocation, so there is no sequence number. `t_ms` is `Date.now()` at arrival minus the run's start. Requests whose `[t_ms, t_ms + duration_ms]` intervals overlap were in flight together, and a sequential request starts after the previous one answered. Equal `t_ms` values prove nothing: measured parallel requests got 2 or 3 distinct values.
- **Sink:** the `API_REQUESTS` Pipelines binding in `wrangler.jsonc`, one stream per stage on the Cloudflare MCP account: stream `mcp_api_requests_<stage>`, which pipeline `mcp_api_requests_<stage>_pipeline` writes through sink `mcp_api_requests_<stage>_sink` to the Iceberg table `mcp_metrics.api_requests_<stage>` in R2 bucket `mcp-api-requests` (Basin Catalog, with compaction and snapshot expiration on). mcp-admin reads the tables over Basin SQL. `npm run types` reads each stream's schema from Cloudflare into `worker-configuration.d.ts`, and passing the binding as an `ApiRequestSink` fails to typecheck when a row wouldn't fit its stage's stream. A send runs in `waitUntil` and can't change a response or a tool result; a failed send, or a row that can't be built, logs the error's name only, with `stage` `send` or `build`; a failed send also logs the row's `run_id`, `run_kind`, `method` and `template`, which hold no values. In tests, miniflare's pipeline discards records, and a spy can't call through to the binding's RPC `send`, so tests mock it with `mockResolvedValue`.
- **Change a field:** a stream's schema can't be modified after it is created. Create new streams from the changed schema file, with a pipeline and sink each into a new table; point `wrangler.jsonc` at them, run `npm run types`, and change `ApiRequestRow`, the schema file and `API_REQUEST_SCHEMA_VERSION` together. Then move mcp-admin to the new tables.

## Security considerations

- API tokens never enter user code isolates — passed via worker props
- `globalOutbound` service restricts execute tool to Cloudflare API URLs only
- Search tool runs with no network access
- Skill content comes from `cloudflare/skills` only. The tar reader keeps regular files and drops symlinks, links and paths with `.`/`..` segments, and `resources/read` serves only URIs in the synced manifest
- OAuth uses PKCE (RFC 7636) for secure authorization
- Cookie encryption for OAuth sessions (`MCP_COOKIE_ENCRYPTION_KEY`)
- The `/mcp` route validates Host and present browser Origin headers against deployment-static allowlists before authentication

## Testing

Tests live in the top-level `tests/` directory (mirroring `src/`) and use **vitest** with `@cloudflare/vitest-plugin`.

```bash
npm run test          # Single run
npm run test:watch    # Watch mode
```

To call a tool through the real worker with fixture HTTP, or replay the recorded calls in `tests/golden/`, run `npx tsx scripts/drive.ts --help`.

**Unit/integration coverage areas:**
- Scheduled handler (spec fetching & processing, skills sync)
- Skills: tar reading, frontmatter, manifests and digests, and the skills extension end to end
- Auth token detection and parsing
- Auth props building and validation
- Spec processor ($ref resolution, product extraction)
- Response truncation
- Response schema checks and mismatch events (`tests/response-*.test.ts`)
- Metrics event mapping & path normalization
- Request rows (`tests/api-requests*.test.ts`)

**End to end (`tests/worker.test.ts` and the other worker-level files):**
These drive the real worker via `exports.default.fetch()` (from `cloudflare:workers`), the
pattern from the [Cloudflare vitest recipes](https://developers.cloudflare.com/workers/testing/vitest-integration/recipes/).
A full JSON-RPC `tools/call` for `execute` runs real code inside a Worker Loader
isolate and is forwarded through the real `GlobalOutbound` proxy. MSW intercepts both the
auth-guard `/user`+`/accounts` probes and the GlobalOutbound-forwarded API call.
Auth, MCP transport, tool dispatch and Worker Loader all run for real.

**Mocking outbound fetch:** MSW is the only outbound mock. `tests/setup/msw.ts` is a
`setupFiles` entry that starts one `msw/node` server for every file with
`onUnhandledRequest: 'error'` and resets handlers after each test. Import `{ server }`
from it and register responses with `server.use(http.get(...))`. Assert on the request the
handler received, and use `HttpResponse.error()` for a network failure. Never assign to or
spy on `globalThis.fetch`. It is read-only in the test runtime, and replacing it skips the
real request path.

The test stack is **vitest 4 + `@cloudflare/vitest-plugin` 1.x** (the renamed
`@cloudflare/vitest-pool-workers`) using the `cloudflareTest()` Vite plugin, which
MSW's `msw/node` needs to load under workerd. The plugin uses the same Wrangler,
miniflare and workerd versions as deploys. Storage isolation is per test **file**
(not per test), so tests sharing real bindings (e.g. `OAUTH_KV`) must clear state in
`afterEach`. `testTimeout` is 15s because a file's first request to the worker loads
it into a fresh isolate, which takes 4-5s when every file runs in parallel.

## Contributing

### Pull request process

CI runs on every PR:

1. `npm ci` — Clean install
2. `npm run format:check` — oxfmt formatting check
3. `npm run lint` — oxlint
4. `npm run typecheck` — TypeScript type checking
5. `npm run test` — Vitest test suite

All checks must pass before merge.

Merging to `main` deploys, so a merged PR goes live straight away. Land what it depends on first. A new OAuth scope must be registered in Terraform and applied an hour before (see the [scope runbook](https://wiki.cfdata.org/spaces/EW/pages/1489255719)). A change to the skills' R2 keys or shape needs `npm run seed:prod` before the merge.

### Bonk (AI code review)

Mention `/bonk` or `@ask-bonk` in PR comments to get AI-powered code review and suggestions. Bonk can analyze code, suggest fixes, and even auto-commit improvements.

## Boundaries

**Always:**

- Run `npm run check` before considering work done
- Add tests for new functionality
- Consider security implications — this handles API tokens and OAuth flows
- Use Zod for runtime validation of external data

**Ask first:**

- Adding new dependencies
- Changing authentication flows or token handling
- Modifying the OpenAPI spec processing pipeline
- Changing deployment configuration or bindings

**Never:**

- Hardcode secrets or API keys
- Allow user code to access API tokens directly
- Bypass `globalOutbound` network restrictions
- Force push to main

## Keeping AGENTS.md updated

Update this file when:

- Adding new modules or significant features
- Changing project structure
- Modifying build/test tooling
- Adding new code patterns or conventions
- Changing contribution workflows
