import { z } from 'zod'
import { withCachedJsonSchema } from '../lib/isolate-json-schema'
import { env } from 'cloudflare:workers'
import type { McpServer, Tool } from '@modelcontextprotocol/server'
import type { AuthProps } from '../auth/types'
import { recordDocsSearch, toolCallClient } from '../metrics'
import type { DocsSearchError, RequestClient, ToolCallClient } from '../metrics'
import { formatError } from '../utils/errors'

const AiSearchResponseSchema = z.object({
  object: z.string(),
  search_query: z.string(),
  data: z.array(
    z.object({
      file_id: z.string(),
      filename: z.string(),
      score: z.number(),
      attributes: z
        .object({
          modified_date: z.number().optional(),
          folder: z.string().optional()
        })
        .catchall(z.any()),
      content: z.array(
        z.object({
          id: z.string(),
          type: z.string(),
          text: z.string()
        })
      )
    })
  ),
  has_more: z.boolean(),
  next_page: z.string().nullable()
})

type DocsSearchResult = {
  similarity: number
  id: string
  url: string
  title: string
  text: string
}

type DocsSearchOutput = {
  results: Array<DocsSearchResult>
}

export const docsToolDescription = `Searches the Cloudflare documentation and returns the chunks most similar to the query. It covers Cloudflare products and features, including:
- Workers, Pages, R2, Images, Stream, D1, Durable Objects, KV, Workflows, Hyperdrive, Queues
- AI Search, Workers AI, Vectorize, AI Gateway, Browser Rendering
- Zero Trust, Access, Tunnel, Gateway, Browser Isolation, WARP, DDOS, Magic Transit, Magic WAN
- CDN, Cache, DNS, Zaraz, Argo, Rulesets, Terraform, Account and Billing`

/** Wire-format definition used by the precomputed non-Code-Mode tools/list. */
export const DOCS_TOOL: Tool = {
  name: 'docs',
  title: 'Cloudflare Docs Search',
  description: docsToolDescription,
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Cloudflare documentation search query' }
    },
    required: ['query']
  },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      results: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            similarity: { type: 'number', description: 'Similarity score from AI Search' },
            id: { type: 'string', description: 'Source file ID' },
            url: { type: 'string', description: 'Developer documentation URL' },
            title: { type: 'string', description: 'Documentation page title' },
            text: { type: 'string', description: 'Matching documentation chunk text' }
          },
          required: ['similarity', 'id', 'url', 'title', 'text'],
          additionalProperties: false
        }
      }
    },
    required: ['results'],
    additionalProperties: false
  },
  annotations: {
    title: 'Cloudflare Docs Search',
    readOnlyHint: false,
    openWorldHint: false,
    destructiveHint: false
  }
}

/** Who made a docs search, for its `docs_search` event. */
export interface DocsSearchCaller {
  readonly props?: AuthProps
  readonly client?: ToolCallClient
}

export async function runDocsTool(query: string, caller: DocsSearchCaller = {}) {
  const started = Date.now()
  const record = (results: Array<DocsSearchResult>, error?: DocsSearchError) =>
    recordDocsSearch(caller.props, {
      client: caller.client,
      resultCount: results.length,
      topUrl: results[0]?.url,
      latencyMs: Date.now() - started,
      queryLength: query.length,
      error
    })

  if (!env.AI) {
    record([], 'not_configured')
    return formatError('Cloudflare docs search is not configured in this environment.', 'internal')
  }

  let results: Array<DocsSearchResult>
  try {
    results = await queryCloudflareDocs(env.AI, query)
  } catch (error) {
    // oxlint-disable-next-line @nkzw/no-instanceof -- zod reports a response that doesn't parse through its error class.
    record([], error instanceof z.ZodError ? 'invalid_response' : 'search_failed')
    throw error
  }
  record(results)

  const structuredContent: DocsSearchOutput = { results }
  return {
    content: [{ type: 'text' as const, text: formatDocsResults(structuredContent.results) }],
    structuredContent
  }
}

// Built once per isolate rather than for every request's server.
const DocsInputSchema = withCachedJsonSchema(
  z.object({
    query: z.string().describe('Cloudflare documentation search query')
  })
)

const DocsOutputSchema = withCachedJsonSchema(
  z.object({
    results: z.array(
      z.object({
        similarity: z.number().describe('Similarity score from AI Search'),
        id: z.string().describe('Source file ID'),
        url: z.string().describe('Developer documentation URL'),
        title: z.string().describe('Documentation page title'),
        text: z.string().describe('Matching documentation chunk text')
      })
    )
  })
)

export function registerDocsTool(server: McpServer, props?: AuthProps, request?: RequestClient) {
  server.registerTool(
    'docs',
    {
      title: 'Cloudflare Docs Search',
      description: docsToolDescription,
      inputSchema: DocsInputSchema,
      outputSchema: DocsOutputSchema,
      annotations: {
        title: 'Cloudflare Docs Search',
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false
      }
    },
    ({ query }, ctx) =>
      runDocsTool(query, { props, client: request && toolCallClient(request, ctx) })
  )
}

export async function queryCloudflareDocs(ai: Ai, query: string): Promise<Array<DocsSearchResult>> {
  const rawResponse = await doWithRetries(() =>
    ai.autorag('docs-mcp-rag').search({
      query
    })
  )

  const response = AiSearchResponseSchema.parse(rawResponse)

  return response.data.map((item) => ({
    similarity: item.score,
    id: item.file_id,
    url: sourceToUrl(item.filename),
    title: extractTitle(item.filename),
    text: item.content.map((content) => content.text).join('\n')
  }))
}

export function formatDocsResults(results: Array<DocsSearchResult>): string {
  return results
    .map(
      (result) => `<result>
<url>${result.url}</url>
<title>${result.title}</title>
<text>
${result.text}
</text>
</result>`
    )
    .join('\n')
}

export function sourceToUrl(filename: string): string {
  if (filename.startsWith('https://') || filename.startsWith('http://')) {
    return filename
  }

  return (
    'https://developers.cloudflare.com/' +
    filename.replace(/index\.mdx?$/, '').replace(/\.mdx?$/, '')
  )
}

export function extractTitle(filename: string): string {
  const urlPath =
    filename.startsWith('https://') || filename.startsWith('http://')
      ? new URL(filename).pathname
      : filename
  const parts = urlPath
    .replace(/\/$/, '')
    .replace(/\.mdx?$/, '')
    .split('/')
  const lastPart = parts.at(-1)

  if (lastPart === 'index') {
    return titleCase(parts.at(-2) || 'Documentation')
  }

  return titleCase(lastPart || 'Documentation')
}

async function doWithRetries<T>(action: () => Promise<T>): Promise<T> {
  const maxRetries = 5
  const initialRetryMs = 100

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await action()
    } catch (error) {
      console.error(`AI Search attempt ${attempt + 1} failed:`, error)

      if (!isRetryableError(error) || attempt === maxRetries) {
        throw error
      }

      await scheduler.wait(initialRetryMs * Math.pow(2, attempt))
    }
  }

  throw new Error('An unknown error occurred')
}

function isRetryableError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The upstream HTTP error carries the status used by the retry policy.
    const status = (error as { status: number }).status
    return status >= 500 || status === 429
  }

  if (error instanceof Error) {
    const message = error.message.toLowerCase()
    return (
      message.includes('timeout') ||
      message.includes('network') ||
      message.includes('connection') ||
      message.includes('fetch')
    )
  }

  return true
}

function titleCase(value: string): string {
  return value.replaceAll(/[-_]/g, ' ').replaceAll(/\b\w/g, (letter) => letter.toUpperCase())
}
