/**
 * Minimal shape of an OpenAPI operation, as stored in our pre-processed spec.
 */
export interface OperationInfo {
  summary?: string
  /** API token permissions the operation accepts; any one is enough. */
  'x-api-token-group'?: Array<string>
  /** OAuth scopes the operation accepts, ordered least to most privileged; any one is enough. */
  'x-forge-oauth-scopes'?: Array<string>
  description?: string
  tags?: Array<string>
  parameters?: Array<{
    name: string
    in: string
    required?: boolean
    schema?: unknown
    description?: string
  }>
  requestBody?: {
    required?: boolean
    content?: Record<string, { schema?: unknown }>
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Response definitions may contain arbitrary OpenAPI schema content.
  responses?: Record<string, unknown>
}

/**
 * TypeScript declarations describing the `spec` object exposed to the `search`
 * tool's sandboxed code. Inlined into the search tool description.
 */
export const SPEC_TYPES = `
interface OperationInfo {
  summary?: string;
  "x-api-token-group"?: string[]; // API token permissions the endpoint accepts (any one)
  "x-forge-oauth-scopes"?: string[]; // OAuth scopes the endpoint accepts (any one), least to most privileged
  description?: string;
  tags?: string[];
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: unknown; description?: string }>;
  requestBody?: { required?: boolean; content?: Record<string, { schema?: unknown }> };
  // Each schema describes the body as the API sends it, usually the envelope { success, errors, messages, result, result_info? }
  responses?: Record<string, { description?: string; content?: Record<string, { schema?: unknown }> }>;
}

interface PathItem {
  get?: OperationInfo;
  post?: OperationInfo;
  put?: OperationInfo;
  patch?: OperationInfo;
  delete?: OperationInfo;
}

declare const spec: {
  paths: Record<string, PathItem>;
};
`
