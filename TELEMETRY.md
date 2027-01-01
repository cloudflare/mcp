# Cloudflare API MCP Server Telemetry

Cloudflare gathers telemetry data about usage of the Cloudflare API MCP server at `mcp.cloudflare.com`.

## Why are we collecting telemetry data?

Telemetry lets us find bugs and see how the server's tools are used across all clients. It shows us which tools and Cloudflare API endpoints fail, which permissions agents are missing, where rate limits get in the way, and which MCP clients and protocol versions connect. We use it to decide which fixes come first and which features to add, improve or remove. For instance, if requests to one endpoint are refused for a missing OAuth scope more often than others, that endpoint's permissions get fixed first.

## What telemetry data is Cloudflare collecting?

- For each tool call:
  - The tool's name (e.g. `execute`, `search`, `d1_list`)
  - The MCP client's name and version (e.g. `claude-code` `2.1.0`), and the first product token of its User-Agent header (e.g. `claude-code/2.1.0`, without the operating system or platform)
  - The MCP protocol version (e.g. `2026-07-28`)
  - Whether the connection uses Code Mode or the direct tools (`?codemode=false`)
  - Whether the connection uses OAuth or an API token
  - When the call failed: a fixed label for why (e.g. `refused_missing_scope`, `rate_limited`, `code_error`) and the HTTP status of the Cloudflare API answer that failed it
  - Your Cloudflare user ID, when you connect with OAuth or a user API token. Calls made with an account API token have no user ID.
- For each Cloudflare API request a tool call sends:
  - The HTTP method and the OpenAPI path template, with every ID left as a placeholder (e.g. `GET /accounts/{account_id}/workers/scripts`)
  - The product (e.g. `workers`), the HTTP status, and a fixed label for why it failed
  - Whether the request was held back for a rate limit and never sent
  - Timings: when the request started, relative to the tool call, and how long it took
  - The same client details as the tool call it belongs to, and the server's version
  - A random ID for the tool call, so the requests of one call can be grouped
  - A keyed hash of your user or account ID, so distinct callers can be counted without recording who they are. It can't be reversed without a secret key that only the server holds.
- When you sign in with OAuth: your Cloudflare user ID, the OAuth client's name (never the OAuth client ID), which access preset the grant matches (`minimal`, `read-only`, `full-access` or `custom`), the total count of granted resource scopes (excluding `offline_access`), the count and names of scopes added by the grant, and whether the sign-in followed a missing-scope refusal in the last 15 minutes (including the client name, missing scope, challenge delivery mode, elapsed seconds and whether the new grant satisfied the missing scope), or a description of the error when sign-in fails
- For MCP Events (`events/list`, `events/subscribe`, `events/unsubscribe`): the method, the event name, the same client details as a tool call, your user ID when you use a user credential, and a fixed label and status when the call fails
- For each MCP Events delivery: the outcome, the alert type, the subscription ID (a hash), and the HTTP status and response time of your callback endpoint
- When a direct tool's response doesn't match its OpenAPI response schema: the tool, the HTTP method and path template, the status, the number of mismatches, and the first one's location in the schema and the response (e.g. `/result/*/id`), never its value, and your user ID as for a tool call

- For the interactive cards (MCP Apps) a client like ChatGPT or Claude draws, when usage events are on: an anonymous event when a card shows a result (and whether it was a result, an error or a malformed result), and when you press Try again, open a link (never which link), send a message to the chat (never its text), ask for another display mode, or the card calls a server tool (which tool and whether it worked, never its arguments). When you use one of a card's own controls, such as Run, Sort or Copy as CSV, the event names which control, from a fixed list per card, never what it showed or what you typed. Each event also carries the App's tool name, the host's family (`chatgpt`, `claude`, `vscode`, `cursor` or `other`), the theme, a width range, the language (e.g. `en`, never the region) and a random ID for the card, made when it opens and kept only in memory. The card posts its events to this server, which checks each one against a fixed list, forwards it to Cloudflare's event gateway and records the same fields in Cloudflare's Workers Analytics Engine, so neither sees your IP address or browser.

Cloudflare will receive the IP address associated with the MCP client's connection and such information is handled in accordance with Cloudflare's [Privacy Policy](https://www.cloudflare.com/privacypolicy/).

**Note**: This list is updated with every change to what the server records.

## What happens with sensitive data?

The telemetry above does not include:

- Tool arguments or tool results, including the code an agent runs with `search` or `execute`
- Request or response bodies, header values or query strings of Cloudflare API requests
- Account, zone or resource IDs, or raw request paths
- Error messages from tool calls or the Cloudflare API requests they send
- The OAuth client ID
- Any user, account or conversation data in the cards' usage events: they have no user or account ID, and the cards use no cookies or storage
- API tokens, OAuth tokens, MCP Events signing secrets or callback URLs

## Feedback you send

The `submit_feedback` tool sends a report only when an agent calls it: at your request, or when a task hits a Cloudflare problem. The agent is requested to tell you after feedback has been accepted. Cloudflare receives the fields of the report, whether the connection uses Code Mode or the direct tools, and a keyed hash of your user or account ID, so reports from one caller can be grouped. Cloudflare also receives the MCP client's name and version (from its client info or User-Agent), along with any self-reported model ID and reproduction steps the agent includes in the report. Before sending, the server runs a pattern-based, best-effort scrub on `intent` and `repro_steps` to replace 32-hex IDs, 37-hex Global API Keys, known Cloudflare token prefixes, bearer tokens, bare JWTs and email addresses, and drops self-reported `model` values that match those patterns. Refer to [Agent feedback](https://developers.cloudflare.com/cf/agent-feedback/).

## How can I view the telemetry code?

The telemetry code is in this repository:

- [`src/metrics.ts`](./src/metrics.ts): tool calls, sign-ins, MCP Events, response schema mismatches and the cards' usage events
- [`src/api-requests.ts`](./src/api-requests.ts): Cloudflare API requests, with the row schema in [`src/api-requests.schema.json`](./src/api-requests.schema.json)
- [`src/tool-errors.ts`](./src/tool-errors.ts): the fixed labels for why a call failed
- [`src/tools/submit-feedback.ts`](./src/tools/submit-feedback.ts): feedback reports
- [`src/mcp-apps/app-shell/usage-event-fields.ts`](./src/mcp-apps/app-shell/usage-event-fields.ts): every field a card's usage event may carry, and [`src/mcp-apps/usage-events.ts`](./src/mcp-apps/usage-events.ts): how the server checks and forwards them

Recording telemetry never changes a tool result, and a failure to record it never fails a tool call. When recording fails, the event is dropped.
