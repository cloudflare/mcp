/**
 * Ties model/AppLifecycle.tla to src/mcp-apps/app-shell/mount.tsx.
 *
 *   npx tsx .agents/skills/verify-mcp-app-lifecycle/conformance.ts
 *
 * mount.tsx needs a DOM (react-dom's createRoot) and the repo has no DOM
 * library for Node, so the code isn't run here: each line the model copies is
 * checked verbatim in the source. A change to one stops this script; read the
 * new code, change the model action this names, then update the line here.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const mount = readFileSync(`${root}src/mcp-apps/app-shell/mount.tsx`, 'utf8')
const view = readFileSync(`${root}src/workers-usage-alert/app/usage-alert-app.tsx`, 'utf8')

const lines: ReadonlyArray<[string, string, string]> = [
  ['Draw: `last` records the tool it drew for', mount, 'drawnFor = toolName()'],
  [
    'Connected / ToolInfoArrives: followHost redraws `last` when the tool name changed',
    mount,
    'if (relocalised || toolName() !== drawnFor) {'
  ],
  ['Connected: connect() then followHost', mount, '.then(followHost)'],
  [
    'ConnectFails: draws disconnected',
    mount,
    '.catch(() => draw(() => <p role="alert">{copy.disconnected}</p>))'
  ],
  ['ToolInput: keeps the arguments', mount, 'input = params.arguments'],
  ['ToolResult: followHost then show', mount, 'followHost()\n    show(result)'],
  [
    'ToolResult: malformed when the output schema rejects it',
    mount,
    'const parsed = options.output.safeParse(result.structuredContent)'
  ],
  ['ToolCancelled: draws cancelled', mount, 'app.ontoolcancelled = () => draw('],
  [
    'Draw(error): Try again only with a tool name and serverTools, decided at each draw',
    mount,
    'name && app.getHostCapabilities()?.serverTools'
  ],
  [
    'Draw(error): retryFor re-evaluated at each draw',
    mount,
    'return draw(() => renderError(text, retryFor(toolName()), toolName()))'
  ],
  [
    'YouClickTryAgain: pending, then the call with `input ?? {}`',
    mount,
    'pending()\n              app\n                .callServerTool({ name, arguments: input ?? {} })'
  ],
  [
    'RetryAnswers: a result or a rejection is shown',
    mount,
    '.then(show)\n                .catch((error: unknown) =>'
  ],
  [
    'the threshold view keys its pending and error placeholders by tool name',
    view,
    'renderPending: (toolName) => ('
  ],
  ['the threshold view shows Try again only when mount gives a retry', view, '{pending.retry && (']
]

let failed = 0
for (const [name, text, line] of lines) {
  if (text.includes(line)) {
    console.log(`ok       ${name}`)
  } else {
    failed++
    console.log(`MISMATCH ${name}\n         no longer in the source: ${line.replaceAll('\n', '⏎')}`)
  }
}
console.log(failed ? `\n${failed} mismatch(es)` : '\nconforms')
process.exit(failed ? 1 : 0)
