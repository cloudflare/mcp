import { defineMcpApp } from '../mcp-apps/define'
import { collectWorkerDiagram } from './collect'
import {
  DIAGRAM_RESOURCE_URI,
  DIAGRAM_TOOL_DESCRIPTION,
  DIAGRAM_TOOL_NAME,
  DIAGRAM_TOOL_TITLE,
  DIAGRAM_WHEN_SHOWN,
  DiagramInputSchema,
  WorkerDiagramSchema
} from './contract'
import type { WorkerDiagram } from './contract'
import { appHtml } from './app-html.generated'
import { CLOUDFLARE_ICONS } from '../icons'

/** workers_diagram: one Worker's configured connections, triggers and bindings. */
export const workerDiagramApp = defineMcpApp({
  name: DIAGRAM_TOOL_NAME,
  title: DIAGRAM_TOOL_TITLE,
  description: DIAGRAM_TOOL_DESCRIPTION,
  annotations: {
    // Code Mode's SDK adds the title here; set it so both tool modes list the same tool.
    title: DIAGRAM_TOOL_TITLE,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  },
  icons: CLOUDFLARE_ICONS,
  whenShown: DIAGRAM_WHEN_SHOWN,
  input: DiagramInputSchema,
  output: WorkerDiagramSchema,
  resource: {
    uri: DIAGRAM_RESOURCE_URI,
    name: 'Worker architecture diagram',
    html: appHtml,
    // The host draws the card's frame, radius and border (Claude's prefersBorder, ChatGPT's card).
    prefersBorder: true
  },
  async run(input, { props, connection, scopeChallenge }, signal) {
    const result = await collectWorkerDiagram(input, { props, connection, scopeChallenge, signal })
    const meta = result._meta ? { meta: result._meta } : {}
    if (result.isError || !result.structuredContent) {
      const text = result.content.find((block) => block.type === 'text')?.text
      return { ok: false, text: text ?? 'Worker diagram collection failed.', ...meta }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The collector builds structuredContent with WorkerDiagramSchema, and defineMcpApp parses it again.
    return { ok: true, value: result.structuredContent as WorkerDiagram, ...meta }
  }
})
