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
  // Endpoint headers, e.g. "If-Match" or "cf-r2-jurisdiction". Authorization is the session's.
  headers?: Record<string, string>;
  // Strings, bytes, Blob, FormData, URLSearchParams and streams pass through; other values become JSON.
  // Strings default to application/json; set Content-Type for other text (e.g. text/plain for SQL).
  body?: unknown;
}

interface CloudflareEnvelope<T = unknown> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: T;
  result_info?: { page: number; per_page: number; total_pages: number; count: number; total_count: number; cursor?: string };
}

declare const cloudflare: {
  request(options: CloudflareRequestOptions & { as: "response" }): Promise<Response>;
  request<T = CloudflareEnvelope>(options: CloudflareRequestOptions & { as?: never }): Promise<T>;
};

declare const accountId: string;
`
