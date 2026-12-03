/**
 * Truly static, dependency-free values shared across the worker.
 */

export type ServerInfo = { name: string; version: string }

/**
 * Shared MCP server identity (name + version), consumed across layers: the MCP
 * server handshake (`new McpServer(SERVER_INFO)`) and the metrics tracker
 * (reported as blob1/blob2 on every datapoint, in both the request path and the
 * OAuth handler).
 */
export const SERVER_INFO: ServerInfo = { name: 'cloudflare-api', version: '0.1.0' }

/**
 * The server's `instructions`, which the SDK sends in both the 2025-era `initialize` result and
 * the 2026-07-28 `server/discover` result. Hosts that defer tools show it as the server's one-line
 * description (Codex uses it as the tool namespace's description), so it says what the server is
 * for. One string per tool mode, so it never names a tool the connection doesn't have. Static:
 * no per-request data.
 *
 * The lead decides routing and stays within 200 characters: Codex shows the model only about
 * the first 250, and an agent that doesn't see these are the user's deployed resources reads only
 * local files, which show what's intended, not what is deployed. How the tools work comes after it.
 */
const SERVER_SCOPE =
  "The user's deployed Cloudflare resources (Workers, D1, R2, KV, DNS). For what is deployed, how it's set up or what it's connected to, look here; local files show only what's intended."

const REFUSALS = 'A refused call explains why and names the scope or permission to grant.'

export const CODE_MODE_INSTRUCTIONS = `${SERVER_SCOPE} \`search\` the OpenAPI spec for an endpoint, then \`execute\` JavaScript that calls it. Use \`docs\` for how a product works. ${REFUSALS}`

export const DIRECT_TOOLS_INSTRUCTIONS = `${SERVER_SCOPE} One tool per API method, named by product and method, with arguments in \`path\`, \`query\`, \`headers\` and \`body\`. Use \`docs\` for how a product works. ${REFUSALS}`

/**
 * User-Agent sent on every outbound request to Cloudflare: the product name and, in an RFC 9110
 * comment, where to find whoever runs it. No version: one deployment is live at a time, so the
 * deploy history already says which commit sent a request.
 */
export const USER_AGENT = 'cloudflare-mcp (+https://github.com/cloudflare/mcp)'

/**
 * TypeScript declarations describing the `cloudflare` helper and `accountId`
 * binding available to the `execute` tool's sandboxed code. Inlined into the
 * execute tool description.
 */
export const CLOUDFLARE_TYPES = `
interface CloudflareRequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  // Request headers the endpoint declares, such as { "cf-r2-jurisdiction": "eu" } for an R2 bucket
  // in a jurisdiction, or { "If-Match": etag }. Authorization is the session's except on Pages and
  // Workers asset upload POSTs, which take { Authorization: "Bearer <upload JWT>" }.
  headers?: Record<string, string>;
  // A string, bytes (Uint8Array, ArrayBuffer), Blob, FormData, URLSearchParams or stream is sent as
  // it is. Any other value is sent as JSON. Content-Type defaults to application/json for JSON and
  // for strings: set it in headers for other text, such as { "Content-Type": "text/plain" } for SQL,
  // and for bytes. FormData, Blob and URLSearchParams bring their own.
  body?: unknown;
}

// The response body as the API sends it. Most APIs wrap it in this envelope; a few send their JSON
// bare (the spec's response schema shows which). Non-JSON responses are text, or a Uint8Array for
// binary content (images, PDFs, archives). Bytes in the value your code returns appear as
// { base64, byteLength }. A failed request throws.
interface CloudflareEnvelope<T = unknown> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: T;
  result_info?: { page: number; per_page: number; total_pages: number; count: number; total_count: number };
}

declare const cloudflare: {
  request<T = CloudflareEnvelope>(options: CloudflareRequestOptions): Promise<T>;
};

declare const accountId: string;
`
