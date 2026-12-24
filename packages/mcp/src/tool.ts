import type { CallToolResult, Tool as SdkTool } from '@modelcontextprotocol/server'
import type { AppToolMeta } from './app.js'
import type { HandleContext } from './context.js'
import type { Resource } from './resource.js'
import type { Infer, JsonSchema, Schema } from './schema.js'

/**
 * A tool the model can call. Define one with {@link tool}, or get many from a
 * {@link Source}. `Tool` without type arguments is any tool.
 *
 * `name` is 1 to 128 characters from `A-Z a-z 0-9 _ - .`, unique within the
 * server. Clients see it with its optional `title`, `description`,
 * `annotations` (such as `readOnlyHint`), `icons` and `_meta`.
 */
export interface Tool<
  Input extends Schema = Schema,
  Output extends Schema = Schema
> extends Readonly<Pick<SdkTool, 'name' | 'title' | 'description' | 'annotations' | 'icons'>> {
  /**
   * The arguments the tool takes, as an object schema. The server checks
   * arguments against it before `handle` runs, and sends invalid ones back to
   * the model as an error result. Without it, the tool takes any object.
   */
  readonly inputSchema?: Input
  /**
   * The shape of the `structuredContent` the tool returns, as an object schema.
   * If a result has no `structuredContent`, or one that doesn't match, the
   * model gets an error result with the tool's `content` and the reason.
   */
  readonly outputSchema?: Output
  /**
   * An MCP App UI resource to display for this tool. When set, {@link createServer}
   * automatically registers the resource (deduplicating shared object references)
   * and sets `_meta.ui.resourceUri` to `ui.uri`.
   *
   * MCP Apps hosts only render `ui://` resources served as
   * `text/html;profile=mcp-app` ({@link MCP_APP_MIME_TYPE}) on both the resource
   * and each content item its `handle` returns; {@link appResource} sets this
   * automatically.
   */
  readonly ui?: Resource
  /** Tool metadata sent to clients, including optional MCP Apps `ui` metadata. */
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- MCP's _meta is an open object whose keys and values the protocol leaves to each extension.
  readonly _meta?: { readonly [key: string]: unknown; readonly ui?: AppToolMeta }
  /**
   * Runs the tool with validated arguments. If it throws an error, the model
   * gets an error result with the error's message. Throw a {@link ToolError}
   * to return a full error result with `_meta` or custom `content`.
   *
   * MCP allows `401` and `403` responses to challenge for credentials. To support these use cases
   * and potentially more, call can throw a `Response`. The `Response` will be sent to the client as-is.
   */
  handle(args: Infer<Input>, context: HandleContext): CallToolResult | Promise<CallToolResult>
}

/** Options for {@link ToolError}. */
export interface ToolErrorOptions {
  /** Error content blocks. Defaults to one text block containing the error message. */
  readonly content?: CallToolResult['content']
  /** Metadata included on the returned `CallToolResult`. */
  readonly _meta?: CallToolResult['_meta']
  /** Original error cause. */
  readonly cause?: unknown
}

const TOOL_ERROR_BRAND = Symbol.for('@cloudflare/mcp/ToolError')

/**
 * Error thrown from a tool or `fromOpenApi`'s `fetch` to return a `CallToolResult`
 * with `isError: true`, keeping `_meta` and custom `content`.
 */
export class ToolError extends Error {
  readonly [TOOL_ERROR_BRAND] = true
  readonly result: CallToolResult

  constructor(message: string, options: ToolErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ToolError'
    this.result = {
      content: options.content ?? [{ type: 'text', text: message }],
      isError: true,
      ...(options._meta !== undefined && { _meta: options._meta })
    }
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) {
      return true
    }
    if (this !== ToolError || typeof value !== 'object' || value === null) {
      return false
    }
    if (!(TOOL_ERROR_BRAND in value)) {
      return false
    }
    const candidate = value as { readonly [TOOL_ERROR_BRAND]?: unknown; readonly result?: unknown }
    return (
      candidate[TOOL_ERROR_BRAND] === true &&
      typeof candidate.result === 'object' &&
      candidate.result !== null
    )
  }
}

/**
 * Defines a tool. With a Standard Schema such as a zod object as its
 * `inputSchema`, `handle` receives arguments of that schema's type. With a
 * JSON Schema object, they're a plain object.
 *
 * @example
 * ```ts
 * const add = tool({
 *   name: 'add',
 *   inputSchema: z.object({ a: z.number(), b: z.number() }),
 *   handle: ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] })
 * })
 * ```
 */
export function tool<Input extends Schema = JsonSchema, Output extends Schema = JsonSchema>(
  spec: Tool<Input, Output>
): Tool {
  return spec
}
