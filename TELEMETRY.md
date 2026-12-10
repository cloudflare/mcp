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
- When you sign in with OAuth: your Cloudflare user ID, or a description of the error when sign-in fails
- For MCP Events (`events/list`, `events/subscribe`, `events/unsubscribe`): the method, the event name, the same client details as a tool call, your user ID when you use a user credential, and a fixed label and status when the call fails
- For each MCP Events delivery: the outcome, the alert type, the subscription ID (a hash), and the HTTP status and response time of your callback endpoint
- When a direct tool's response doesn't match its OpenAPI response schema: the tool, the HTTP method and path template, the status, the number of mismatches, and the first one's location in the schema and the response (e.g. `/result/*/id`), never its value, and your user ID as for a tool call

Cloudflare will receive the IP address associated with the MCP client's connection and such information is handled in accordance with Cloudflare's [Privacy Policy](https://www.cloudflare.com/privacypolicy/).

**Note**: This list is updated with every change to what the server records.

## What happens with sensitive data?

The telemetry above does not include:

- Tool arguments or tool results, including the code an agent runs with `search` or `execute`
- Request or response bodies, header values or query strings of Cloudflare API requests
- Account, zone or resource IDs, or raw request paths
- Error messages from tool calls or the Cloudflare API requests they send
- The OAuth client ID
- API tokens, OAuth tokens, MCP Events signing secrets or callback URLs

## Feedback you send

The `submit_feedback` tool sends a report only when an agent calls it: at your request, or near the end of a task that hit a Cloudflare problem. The agent tells you when it has sent one. Cloudflare receives the fields of the report, whether the connection uses Code Mode or the direct tools, and a keyed hash of your user or account ID, so reports from one caller can be grouped. Refer to [Agent feedback](https://developers.cloudflare.com/cf/agent-feedback/).

## How can I view the telemetry code?

The telemetry code is in this repository:

- [`src/metrics.ts`](./src/metrics.ts): tool calls, sign-ins, MCP Events and response schema mismatches
- [`src/api-requests.ts`](./src/api-requests.ts): Cloudflare API requests, with the row schema in [`src/api-requests.schema.json`](./src/api-requests.schema.json)
- [`src/tool-errors.ts`](./src/tool-errors.ts): the fixed labels for why a call failed
- [`src/tools/submit-feedback.ts`](./src/tools/submit-feedback.ts): feedback reports

Recording telemetry never changes a tool result, and a failure to record it never fails a tool call. When recording fails, the event is dropped.

## How can I configure telemetry?

The hosted server at `mcp.cloudflare.com` does not offer a way to turn off telemetry.
