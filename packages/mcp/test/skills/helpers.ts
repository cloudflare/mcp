import { createContext } from '../../src/index.js'
import type { Context, Server } from '../../src/index.js'
import { memorySkillFiles } from '../../src/skills/index.js'
import type { SkillFiles } from '../../src/skills/index.js'

export const BINARY_SAMPLE = new Uint8Array([0, 1, 2, 127, 255])

export const ENVELOPE_2026 = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {}
  }
}

export function sampleFiles(): SkillFiles {
  return memorySkillFiles({
    'triage/SKILL.md': [
      '---',
      'name: triage',
      'description: Triage incoming issues',
      '---',
      '# Triage',
      'Check severity and assign an owner.',
      ''
    ].join('\n'),
    'release-notes/SKILL.md': [
      '---',
      'name: release-notes',
      'description: Draft release notes',
      '---',
      '# Release Notes',
      'Summarize user-visible changes.',
      ''
    ].join('\n'),
    'release-notes/references/style.md': '# Style\nKeep bullet points concise.\n',
    'release-notes/sample.bin': BINARY_SAMPLE
  })
}

export async function postJson(
  server: Server,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
  context: Context = createContext()
): Promise<{ readonly status: number; readonly body: unknown }> {
  const request = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify(body)
  })
  const response = await server.fetch(request, { context })
  const text = await response.text()
  return {
    status: response.status,
    body: text.length > 0 ? (JSON.parse(text) as unknown) : null
  }
}

export function post2026(
  server: Server,
  method: string,
  params: {
    readonly uri?: string | undefined
    readonly cursor?: string | undefined
    readonly name?: string | undefined
  } = {},
  options: {
    readonly context?: Context
    readonly headers?: Readonly<Record<string, string>>
  } = {}
): Promise<{ readonly status: number; readonly body: unknown }> {
  const headers = new Headers({
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': method
  })
  if (method === 'resources/read' && params.uri !== undefined) {
    headers.set('mcp-name', params.uri)
  }
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    headers.set(k, v)
  }
  return postJson(
    server,
    { jsonrpc: '2.0', id: 1, method, params: { ...params, ...ENVELOPE_2026 } },
    Object.fromEntries(headers),
    options.context
  )
}
