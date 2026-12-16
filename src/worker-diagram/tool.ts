import { defineMcpApp } from '../mcp-apps/define'
import { collectWorkerDiagram } from './collect'
import {
  DIAGRAM_RESOURCE_URI,
  DIAGRAM_TOOL_DESCRIPTION,
  DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW,
  DIAGRAM_TOOL_NAME,
  DIAGRAM_TOOL_TITLE,
  DIAGRAM_WHEN_SHOWN,
  DiagramInputSchema,
  WorkerDiagramSchema
} from './contract'
import type { WorkerDiagram } from './contract'
import { appHtml } from './app-html.generated'
import { workerDiagramText } from './summary'
import { WORKER_DIAGRAM_CONTROLS } from './usage-controls'

/** workers_diagram: one Worker's configured connections, triggers and bindings. */
export const workerDiagramApp = defineMcpApp({
  name: DIAGRAM_TOOL_NAME,
  title: DIAGRAM_TOOL_TITLE,
  description: DIAGRAM_TOOL_DESCRIPTION,
  descriptionWithoutView: DIAGRAM_TOOL_DESCRIPTION_WITHOUT_VIEW,
  annotations: {
    // Code Mode's SDK adds the title here; set it so both tool modes list the same tool.
    title: DIAGRAM_TOOL_TITLE,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  },
  // A client without MCP Apps sees nothing drawn: a plain summary to answer from, then the whole
  // result as JSON for follow-up questions (H8-01).
  controls: WORKER_DIAGRAM_CONTROLS,
  textResult: (value) =>
    `${workerDiagramText(value)}\n\nFull result as JSON:\n${JSON.stringify(value)}`,
  // Only a client that renders the card gets this text; the model otherwise retells or redraws
  // the diagram under it.
  modelText: (value) =>
    `The user already sees this result as the interactive ${DIAGRAM_TOOL_TITLE} card. ${DIAGRAM_WHEN_SHOWN}\n\n${JSON.stringify(value)}`,
  input: DiagramInputSchema,
  output: WorkerDiagramSchema,
  resource: {
    uri: DIAGRAM_RESOURCE_URI,
    name: 'Worker architecture diagram',
    html: appHtml,
    // The card draws its own frame (worker-diagram.css): Codex and ChatGPT draw none for
    // prefersBorder, and Claude would draw a second.
    prefersBorder: false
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
