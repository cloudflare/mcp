import type { McpServer, Tool } from '@modelcontextprotocol/server'
import { cloudflareTool } from '../forge-tools/cloudflare'
import { operation } from '../generated/forge-mcp/_/tool'
import type { StaticResource } from '../skills/handlers'
// App imports, one per line.
import { workerDiagramApp } from '../worker-diagram/tool'
import { d1StudioApp } from '../d1-studio/tool'
import { dnsRecordsApp } from '../dns-records/tool'
import { workersTraceApp } from '../workers-trace/tool'
import { APP_TOOL_CALL_REFUSED } from './define'
import type { AppContext, AppToolArguments, AppToolCallCheck, McpApp, ReadPost } from './define'

const apps: Array<McpApp> = []
// Each App adds its import above and itself to this one push; nothing else in
// the server changes. One push, since oxlint's prefer-single-call refuses two.
apps.push(workerDiagramApp, d1StudioApp, dnsRecordsApp, workersTraceApp)

/** Every MCP App this Worker serves, in listing order. */
export const MCP_APPS: ReadonlyArray<McpApp> = apps

/** The Apps' tools, for the direct tools' hand-written `tools/list` to clients that declare MCP Apps. */
export const MCP_APP_TOOLS: ReadonlyArray<Tool> = MCP_APPS.map((app) => app.tool)

/** The Apps' tools as clients without MCP Apps list them: plain tools, with no view. */
export const MCP_APP_TEXT_TOOLS: ReadonlyArray<Tool> = MCP_APPS.map((app) => app.textTool)

/** The Apps' HTML, served next to the skills' files. */
export const MCP_APP_RESOURCES: ReadonlyArray<StaticResource> = MCP_APPS.map((app) => app.resource)

const BY_NAME: ReadonlyMap<string, McpApp> = new Map(MCP_APPS.map((app) => [app.tool.name, app]))

/** The App whose tool is `name`, for the direct tools' `tools/call`. */
export function mcpAppNamed(name: string): McpApp | undefined {
  return BY_NAME.get(name)
}

/**
 * Every generated tool an App's view calls, once each, as Code Mode lists it:
 * with the Cloudflare policy the direct tools have, and app-only.
 */
export const MCP_APP_GENERATED_TOOLS: ReadonlyArray<Tool> = [
  ...new Map(MCP_APPS.flatMap((app) => app.appTools).map((tool) => [tool.name, tool])).values()
].map((tool) => appOnly(cloudflareTool(tool)))

/**
 * The generated tools an App's view writes with: any method but GET or HEAD.
 * They are never sent again after a network error (`resendsAfterNetworkError`).
 * A view's reads, such as `dns_records_list`, are resent like any other GET.
 */
export const MCP_APP_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(
  MCP_APPS.flatMap((app) =>
    app.appTools.flatMap((tool) =>
      ['GET', 'HEAD'].includes(operation(tool).method.toUpperCase()) ? [] : [tool.name]
    )
  )
)

/**
 * Why Code Mode refuses a call to an App-only generated tool, or `undefined`
 * when an App that writes with that tool serves these arguments. Several Apps
 * can share one tool, so any of them is enough. Refused, the first
 * such App's reason is given, else {@link APP_TOOL_CALL_REFUSED}.
 *
 * @throws the first writer's error, such as an `ApiReadError` for a read it
 *   needed, when no writer serves the call.
 */
export async function appToolCallRefusal(
  name: string,
  args: AppToolArguments,
  check: AppToolCallCheck,
  apps: ReadonlyArray<McpApp> = MCP_APPS
): Promise<string | undefined> {
  const writers = apps.filter((app) => app.appTools.some((tool) => tool.name === name))
  const settled = await Promise.allSettled(
    writers.map((app) => app.appToolCallRefusal(name, args, check))
  )
  if (settled.some((answer) => answer.status === 'fulfilled' && answer.value === undefined)) {
    return undefined
  }
  const failed = settled.find((answer) => answer.status === 'rejected')
  if (failed) {
    throw failed.reason
  }
  const reasons = settled.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []))
  return reasons[0] ?? APP_TOOL_CALL_REFUSED(name)
}

/**
 * The POSTs, with their answer statuses, that the Apps whose views call `name`
 * read with (`readPosts` in `defineMcpApp`): a view's call that Cloudflare
 * answers with one of those statuses is the product's answer, not a tool error.
 */
export function appToolAnswers(
  name: string,
  apps: ReadonlyArray<McpApp> = MCP_APPS
): ReadonlyArray<ReadPost> {
  return apps
    .filter((app) => app.appTools.some((tool) => tool.name === name))
    .flatMap((app) => app.readPosts)
}

/** A generated tool as an App's view sees it in Code Mode: listed for the App only. */
export function appOnly<T extends Tool>(tool: T): T {
  const meta = tool._meta ?? {}
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion -- `_meta.ui` is the Apps extension's open object; only `visibility` is set here.
  const ui = (meta.ui ?? {}) as Record<string, unknown>
  return { ...tool, _meta: { ...meta, ui: { ...ui, visibility: ['app'] } } }
}

/**
 * Register every App's tool on a Code Mode server. The direct tools serve
 * them through `registerForgeTools` instead.
 *
 * @param server - The per-request MCP server.
 * @param context - The request's credential, connection and step-up challenge.
 * @param apps - Defaults to {@link MCP_APPS}; tests pass their own.
 * @param options.view - Whether the client declared MCP Apps. Without it each
 *   tool is listed as a plain tool (`McpApp.textTool`: no view, a description
 *   that promises no UI), whose `textResult` is the spec's text-only fallback.
 */
export function registerMcpApps(
  server: McpServer,
  context: AppContext,
  apps: ReadonlyArray<McpApp> = MCP_APPS,
  { view = true }: { view?: boolean } = {}
): void {
  for (const app of apps) {
    const { name, title, description, annotations, icons, _meta } = view ? app.tool : app.textTool
    server.registerTool(
      name,
      {
        title,
        description,
        annotations: { ...annotations },
        ...(icons && { icons }),
        ...(_meta && { _meta }),
        inputSchema: app.inputSchema,
        outputSchema: app.outputSchema
      },
      (args, ctx) => app.call(args, { ...context, view }, ctx)
    )
  }
}
