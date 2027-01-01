import type {
  CallToolResult,
  ServerContext,
  Tool,
  ToolAnnotations
} from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AuthProps } from '../auth/types'
import { CLOUDFLARE_ICONS } from '../constants'
import type { Connection } from '../api-permissions'
import type { ScopeChallenge } from '../scope-challenge'
import type { StaticResource } from '../skills/handlers'
import type { FormatToolResult } from '../truncate'
import type { ApiReader } from './api-read'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import type { Tool as GeneratedTool } from '../generated/forge-mcp/_/tool'
import {
  usageEventsConfig,
  usageEventsMeta,
  withUsageEventsTag,
  workerOrigin
} from './usage-events-config'

/** The MIME type MCP Apps hosts render as an App. */
export const MCP_APP_MIME = 'text/html;profile=mcp-app'

/** What an App's collector gets from the authenticated request. */
export interface AppContext {
  /** The request's validated credential. Its token never reaches the App's HTML. */
  readonly props: AuthProps
  /** What the credential may do, for explaining refused API reads. */
  readonly connection: Connection
  /** Where a refused read records a missing OAuth scope, for step-up. */
  readonly scopeChallenge: ScopeChallenge
  /**
   * Whether the client declared MCP Apps, so a view renders the result. Only
   * then may the result's text leave out what only the view shows
   * ({@link McpAppDefinition.modelText}); a text-only host has nothing else.
   */
  readonly view?: boolean
  /**
   * How the connection renders a tool result as text: capped at ~24 KB in
   * Code Mode by default (`truncateResponse`), whole for the direct tools. The
   * text a client without the view gets goes through it, as every other Code
   * Mode tool's result does; `structuredContent` stays whole. Defaults to the
   * text as it is.
   */
  readonly formatResult?: FormatToolResult
  /**
   * The read-only POSTs this App's reader may send with `postRead`
   * ({@link McpAppDefinition.readPosts}). `defineMcpApp` sets it from the
   * App's definition for its collector; absent, none.
   */
  readonly readPosts?: ReadonlyArray<ReadPost>
  /**
   * The requests this App may send for one call; see
   * {@link McpAppDefinition.scopeRequests}. `defineMcpApp` sets it from the
   * App's definition for its collector; absent, none.
   */
  readonly scopeRequests?: ReadonlyArray<ScopeRequest>
}

/** A request an App may send for a call, for asking all missing scopes at once. */
export interface ScopeRequest {
  /** The request method, upper case, such as `GET`. */
  readonly method: string
  /** The endpoint's path template in the spec, such as `/zones/{zone_id}/dns_records`. */
  readonly template: string
  /**
   * The permissions a refused request steps up to, when narrower than every one the endpoint accepts.
   * Defaults to the endpoint's own choice.
   */
  readonly askFor?: ReadonlyArray<string>
}

/** A POST endpoint an App reads with through `postRead`; see {@link McpAppDefinition.readPosts}. */
export interface ReadPost {
  /** The endpoint's path template in the spec, such as `/accounts/{account_id}/d1/database/{database_id}/raw`. */
  readonly template: string
  /**
   * The error statuses that are the product's own answer, which the App reads
   * (D1 answers a SQL error with 400). Any other status that isn't 2xx is a
   * tool error, explained like the direct tools'. Defaults to none.
   */
  readonly answers?: ReadonlyArray<number>
  /**
   * The permissions a refused read steps up to, when narrower than every one the endpoint accepts.
   * The step-up otherwise picks for a POST as for a write: on D1's `/raw` it asks for `d1.write`,
   * which a read-only App doesn't need. An App that only reads names the read permission here.
   * Defaults to the endpoint's own choice.
   */
  readonly askFor?: ReadonlyArray<string>
}

/** Code Mode's refusal of an App-only generated tool call no App's view would send. */
export const APP_TOOL_CALL_REFUSED = (name: string): string =>
  `${name} is served here only for the MCP App views that write with it, and only with the bodies those views send. Use execute for any other call.`

/** What an App's {@link McpAppDefinition.appToolCallRefusal} may use to decide. */
export interface AppToolCallCheck {
  /**
   * The session's read-only reader, to look at what the call would change
   * (that a policy is one this App made). It refuses and steps up like any
   * App read. It has no `readPosts`, so `postRead` throws.
   */
  readonly reader: ApiReader
}

/**
 * Why Code Mode refuses a call to one of an App's `appTools`, or `undefined` to
 * serve it. A read that fails refuses the call: a refusal becomes the read's
 * explained tool error, with its step-up.
 */
export type AppToolCallRefusal = (
  name: string,
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The generated tool's input schema owns these arguments.
  args: AppToolArguments,
  check: AppToolCallCheck
) => Promise<string | undefined>

/** A call's arguments to one of an App's `appTools`, as the view sent them. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The generated tool's input schema owns these arguments.
export type AppToolArguments = Record<string, unknown>

/** What an App's collector returns: its validated result, or a tool error. */
export type AppOutcome<Output> =
  | { readonly ok: true; readonly value: Output; readonly meta?: CallToolResult['_meta'] }
  | { readonly ok: false; readonly text: string; readonly meta?: CallToolResult['_meta'] }

/** An App's tool and its HTML resource, served in both tool modes. */
export interface McpApp {
  /** The tool as `tools/list` sends it, for the direct tools' hand-written listing. */
  readonly tool: Tool
  /**
   * The tool as a client without MCP Apps lists it: no view, and
   * {@link McpAppDefinition.descriptionWithoutView}, which promises no UI.
   */
  readonly textTool: Tool
  /** The App's HTML, served through `resources/list` and `resources/read`. */
  readonly resource: StaticResource
  /** The generated tools the App's view calls with `callServerTool`; see {@link McpAppDefinition.appTools}. */
  readonly appTools: ReadonlyArray<GeneratedTool>
  /** Why Code Mode refuses this call to one of the `appTools`, or `undefined` to serve it; see {@link McpAppDefinition.appToolCallRefusal}. */
  readonly appToolCallRefusal: AppToolCallRefusal
  /** The POSTs the App reads with, and the error statuses that are their answer; see {@link McpAppDefinition.readPosts}. */
  readonly readPosts: ReadonlyArray<ReadPost>
  /** The App's own controls its view records; see {@link McpAppDefinition.controls}. */
  readonly controls: ReadonlyArray<string>
  /** The zod schemas Code Mode registers, JSON Schema conversion cached per isolate. */
  readonly inputSchema: z.ZodObject
  readonly outputSchema: z.ZodType
  /** Validate the arguments, run the collector and shape the result. */
  call(args: unknown, context: AppContext, ctx: ServerContext): Promise<CallToolResult>
}

export interface McpAppDefinition<Input extends z.ZodObject, Output extends z.ZodType> {
  /** The tool name, such as `workers_deployment_status`. A permanent contract. */
  readonly name: string
  readonly title: string
  /** When to call the tool, what it reads and what it doesn't prove. Hosts route on this. */
  readonly description: string
  /**
   * The description a client without MCP Apps lists instead, where nothing is
   * drawn: the same routing, with no diagram, table or card to point the user
   * at. Without it, a model told "the table above" when there was none.
   */
  readonly descriptionWithoutView: string
  readonly annotations: ToolAnnotations
  readonly input: Input
  readonly output: Output
  readonly resource: {
    /** `ui://cloudflare/<name>.html`. */
    readonly uri: `ui://${string}`
    readonly name: string
    /** The self-contained HTML `npm run app:build` generates. */
    readonly html: string
    /**
     * Ask the host to draw the frame (`_meta.ui.prefersBorder`): its border,
     * background and radius, so the view draws no ring of its own. Omitted, the
     * host decides.
     */
    readonly prefersBorder?: boolean
  }
  /**
   * Generated tools (such as `alerting_policies_create`, imported from its
   * group in `src/generated/forge-mcp`) the App's view calls with
   * `callServerTool` when the user clicks for a write. The direct tools
   * already list every one. Code Mode lists only these, with
   * `_meta.ui.visibility: ['app']` so the model never sees them, and serves
   * them through the forge tools service like the direct tools, so a write
   * needs no tool of its own. Import the group's `tools.ts`, never the index:
   * the index pulls in every generated tool.
   */
  readonly appTools?: ReadonlyArray<GeneratedTool>
  /**
   * Why Code Mode refuses a call to one of its `appTools`, in words for the
   * model, or `undefined` to serve it. App-only visibility hides the tools
   * from the model but doesn't limit them, so an App whose view writes only a
   * few shapes says which: anything else is refused, with this reason, before
   * it is planned. It may read what the call targets with `check.reader`
   * (a body alone doesn't say which policy an update overwrites). Defaults to
   * refusing every call ({@link APP_TOOL_CALL_REFUSED}): serving them all
   * takes a deliberate `async () => undefined`. The direct tools list every
   * generated tool anyway, so they don't ask.
   */
  readonly appToolCallRefusal?: AppToolCallRefusal
  /**
   * The POST endpoints that only read with the body this App sends, by their
   * spec template, and the error statuses that are the product's answer (D1
   * Studio: `{ template: '/accounts/{account_id}/d1/database/{database_id}/raw', answers: [400] }`,
   * with a body it has proved is one read). `apiReader`'s `postRead` sends to
   * these and nothing else, checked before anything is sent. Defaults to none.
   * When the view reads one through its `appTools`, an answer status comes back
   * as a result, not a tool error: ChatGPT strips an error result a view gets
   * of its text and structuredContent (C-21), so D1's SQL error reaches the
   * view only this way.
   */
  readonly readPosts?: ReadonlyArray<ReadPost>
  /**
   * The requests the App may send while serving one call, by method and spec
   * template. When a read is refused for a missing OAuth scope, the step-up
   * asks for every missing scope in these requests at once, not just the
   * refused request's. Defaults to none.
   */
  readonly scopeRequests?: ReadonlyArray<ScopeRequest>
  /**
   * The App's own controls (Run, Sort, Copy as CSV) its view records as
   * anonymous usage events, through `useRecordControl`, each a name matching
   * `USAGE_CONTROL` (`run`, `copy_csv`). The Worker drops a `control` event
   * whose name isn't in this list. Keep the list next to the App
   * (`src/<app>/usage-controls.ts`), so the view types its calls with it.
   * Defaults to none.
   */
  readonly controls?: ReadonlyArray<string>
  /**
   * The result's text for a client without the view, which has nothing else:
   * what the result says, with no view to refer to ("the card above"), and
   * bounded where the whole result can be large (D1's rows). Required, so no
   * App falls back to JSON that carries prose written for the view. It goes
   * through the connection's {@link AppContext.formatResult}.
   */
  readonly textResult: (value: z.output<Output>) => string
  /**
   * The result's text for a client that renders the view, which the model
   * reads and re-reads on every later turn. Defaults to the whole result as
   * JSON. An App whose view needs more than the model does (a chart's series)
   * returns a smaller JSON here: the view still gets the whole result as
   * `structuredContent`, validated against the output schema. A client
   * without Apps gets {@link McpAppDefinition.textResult} instead.
   */
  readonly modelText?: (value: z.output<Output>) => string
  /** Collect the result. Reads must stop when `signal` aborts. */
  run(
    input: z.output<Input>,
    context: AppContext,
    signal: AbortSignal
  ): Promise<AppOutcome<z.output<Output>>>
}

/** zod's bounds for `.int()`, which say nothing a JSON number doesn't. */
const SAFE_INTEGER_BOUNDS = new Set([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER])

/**
 * An App's JSON Schema as clients list it, without what zod adds that no
 * client needs: the `$schema` URI, the regex it writes beside each
 * `format: date` and `date-time` (500 characters apiece, the same rule the
 * format names), and the safe-integer bounds of every `.int()`. About a
 * fifth of each App tool's listing (1.1 KB of 5.2 KB), sent on every
 * `tools/list`; the input schema's share also reaches the model with the
 * tool. The server still validates every argument and result with the zod
 * schema itself, so nothing is checked less.
 */
export function compactJsonSchema<T>(schema: T): T {
  if (Array.isArray(schema)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Each item is a schema node of the same kind.
    return schema.map(compactJsonSchema) as T
  }
  if (!schema || typeof schema !== 'object') {
    return schema
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A JSON Schema node holds arbitrary keywords.
  const out: Record<string, unknown> = {}
  const node = Object.fromEntries(Object.entries(schema))
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema') {
      continue
    }
    if (key === 'pattern' && (node.format === 'date' || node.format === 'date-time')) {
      continue
    }
    if (
      (key === 'maximum' || key === 'minimum') &&
      typeof value === 'number' &&
      SAFE_INTEGER_BOUNDS.has(value)
    ) {
      continue
    }
    out[key] = compactJsonSchema(value)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Dropping keywords keeps the node's own type.
  return out as T
}

/**
 * A tool's input or output schema as clients list it: always a JSON Schema
 * object. An output that is a union of objects (one per result `kind`) lists
 * as `anyOf` with no root `type`, which MCP requires to be `object`, so it is
 * added: every branch is an object, so it narrows nothing.
 */
function listedJsonSchema(schema: z.ZodType): Tool['inputSchema'] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- An App's input and output are zod objects or unions of them, so their JSON Schema is an object schema.
  return asListed(z.toJSONSchema(schema) as Tool['inputSchema'])
}

/** {@link compactJsonSchema}, with the root `type: object` a union of objects leaves out. */
function asListed<T extends { readonly type?: unknown }>(json: T): T {
  const listed = compactJsonSchema(json)
  return listed.type ? listed : { ...listed, type: 'object' }
}

/**
 * The signal a tool call stops on: the MCP request's, and the HTTP request's
 * when the client disconnects.
 */
export function toolSignal(ctx: ServerContext): AbortSignal {
  return ctx.http?.req
    ? AbortSignal.any([ctx.mcpReq.signal, ctx.http.req.signal])
    : ctx.mcpReq.signal
}

/**
 * Define an MCP App: a tool whose result an MCP Apps host renders with a
 * static HTML resource, and that clients without Apps read as JSON text and
 * `structuredContent`.
 *
 * Call it once at module scope. The App's HTML holds no account data or
 * credentials, and everything it shows comes from the tool result. When usage
 * events are on, its CSP allows one connection, to this Worker, for them, which the
 * Worker turns on with a `<meta>` tag in the HTML it serves and a result's
 * `_meta` (`./usage-events-config.ts`).
 *
 * @param definition - The tool's contract, its HTML and its collector.
 * @returns The App, for `MCP_APPS` in `src/mcp-apps/registry.ts`.
 */
export function defineMcpApp<Input extends z.ZodObject, Output extends z.ZodType>(
  definition: McpAppDefinition<Input, Output>
): McpApp {
  const { uri, name: resourceName, html, prefersBorder } = definition.resource
  const meta = { ui: { resourceUri: uri }, 'ui/resourceUri': uri }
  const tool: Tool = {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    annotations: definition.annotations,
    // The host draws the mark in its own chrome, so the view carries no logo.
    icons: CLOUDFLARE_ICONS,
    _meta: meta,
    inputSchema: listedJsonSchema(definition.input),
    outputSchema: listedJsonSchema(definition.output)
  }
  const { _meta: _view, ...plain } = tool
  const textTool: Tool = { ...plain, description: definition.descriptionWithoutView }
  const resource: StaticResource = {
    descriptor: { uri, name: resourceName, mimeType: MCP_APP_MIME },
    // Read per request: the usage events tag follows the Worker's configuration.
    get content() {
      return {
        uri,
        mimeType: MCP_APP_MIME,
        text: withUsageEventsTag(html, definition.name),
        _meta: {
          ui: {
            // A connection only when usage events are on, the view's only requests.
            csp: {
              connectDomains: usageEventsConfig() ? [workerOrigin()] : [],
              resourceDomains: []
            },
            ...(prefersBorder !== undefined && { prefersBorder })
          }
        }
      }
    }
  }
  return {
    tool,
    textTool,
    resource,
    appTools: definition.appTools ?? [],
    // Refuse by default: an App that writes and names no refusal serves nothing, so serving every call takes a
    // deliberate `() => undefined`, and one App's missing guard can't open a tool another App guards.
    appToolCallRefusal:
      definition.appToolCallRefusal ?? (async (name) => APP_TOOL_CALL_REFUSED(name)),
    readPosts: definition.readPosts ?? [],
    controls: definition.controls ?? [],
    inputSchema: withCachedJsonSchema(definition.input, asListed),
    outputSchema: withCachedJsonSchema(definition.output, asListed),
    async call(args, context, ctx) {
      const parsed = definition.input.safeParse(args)
      if (!parsed.success) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Invalid arguments for tool ${definition.name}: ${z.prettifyError(parsed.error)}`
            }
          ]
        }
      }
      const outcome = await definition.run(
        parsed.data,
        {
          ...context,
          readPosts: definition.readPosts ?? [],
          scopeRequests: definition.scopeRequests ?? []
        },
        toolSignal(ctx)
      )
      // A view that renders the result may send anonymous usage events, when they are on.
      const events = context.view ? usageEventsMeta(definition.name) : undefined
      const merged = outcome.meta || events ? { ...outcome.meta, ...events } : undefined
      const meta = merged ? { _meta: merged } : {}
      if (!outcome.ok) {
        return { isError: true, content: [{ type: 'text', text: outcome.text }], ...meta }
      }
      const output = definition.output.parse(outcome.value)
      // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- An App's output schema is a zod object, so its value is one.
      const value = output as Record<string, unknown>
      const format = context.formatResult ?? ((text: string) => text)
      const text =
        context.view && definition.modelText
          ? definition.modelText(output)
          : format(definition.textResult(output))
      return {
        content: [{ type: 'text', text }],
        structuredContent: value,
        ...meta
      }
    }
  }
}
