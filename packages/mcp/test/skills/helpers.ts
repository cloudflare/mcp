import { createContext } from '../../src/index.js'
import type { Context, Server } from '../../src/index.js'
import { memorySkillFiles } from '../../src/skills/index.js'
import type {
  R2BucketLike,
  R2ListOptionsLike,
  R2ObjectLike,
  R2ObjectsLike,
  SkillFiles
} from '../../src/skills/index.js'

const encoder = new TextEncoder()

export const BINARY_SAMPLE = new Uint8Array([0, 1, 2, 127, 255])

export const ENVELOPE_2026 = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {}
  }
}

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? encoder.encode(value) : value
}

export function createMockR2Bucket(
  entries: Readonly<Record<string, string | Uint8Array>>,
  options: { readonly pageLimit?: number } = {}
): R2BucketLike {
  const store = new Map<string, Uint8Array>(
    Object.entries(entries).map(([key, value]) => [key, toBytes(value)])
  )
  const pageLimit = options.pageLimit ?? 1000

  return {
    async list(listOptions: R2ListOptionsLike = {}): Promise<R2ObjectsLike> {
      const prefix = listOptions.prefix ?? ''
      const delimiter = listOptions.delimiter
      const matchedKeys = [...store.keys()].filter((k) => k.startsWith(prefix)).toSorted()

      const items: Array<{ readonly kind: 'object' | 'prefix'; readonly value: string }> = []
      const seenPrefixes = new Set<string>()
      for (const key of matchedKeys) {
        if (delimiter !== undefined && key !== prefix) {
          const rest = key.slice(prefix.length)
          const idx = rest.indexOf(delimiter)
          if (idx !== -1) {
            const sub = `${prefix}${rest.slice(0, idx + delimiter.length)}`
            if (!seenPrefixes.has(sub)) {
              seenPrefixes.add(sub)
              items.push({ kind: 'prefix', value: sub })
            }
            continue
          }
        }
        items.push({ kind: 'object', value: key })
      }

      const start = listOptions.cursor === undefined ? 0 : Number.parseInt(listOptions.cursor, 10)
      const slice = items.slice(start, start + pageLimit)
      const next = start + pageLimit
      const truncated = next < items.length

      const objects: Array<R2ObjectLike> = []
      const delimitedPrefixes: Array<string> = []
      for (const item of slice) {
        if (item.kind === 'object') {
          objects.push({ key: item.value })
        } else {
          delimitedPrefixes.push(item.value)
        }
      }

      return {
        objects,
        delimitedPrefixes,
        truncated,
        cursor: truncated ? String(next) : undefined
      }
    },

    async get(key: string) {
      const bytes = store.get(key)
      if (!bytes) {
        return null
      }
      const copy = bytes.slice()
      return {
        async arrayBuffer() {
          return copy.buffer
        }
      }
    }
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
