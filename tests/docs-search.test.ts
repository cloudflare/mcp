import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  extractTitle,
  formatDocsResults,
  queryCloudflareDocs,
  runDocsTool,
  sourceToUrl
} from '../src/tools/docs-search'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, mcpToolCallRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'

describe('docs search', () => {
  function makeAi(response: unknown): { ai: Ai; search: ReturnType<typeof vi.fn> } {
    const search = vi.fn().mockResolvedValue(response)
    return {
      ai: {
        autorag: vi.fn(() => ({ search }))
      } as any,
      search
    }
  }

  const aiSearchResponse = {
    object: 'vector_store.search_results.page',
    search_query: 'workers kv binding example',
    data: [
      {
        file_id: 'file-1',
        filename: 'workers/runtime-apis/kv/index.md',
        score: 0.93,
        attributes: {},
        content: [
          { id: 'chunk-1', type: 'text', text: 'Create a KV namespace.' },
          { id: 'chunk-2', type: 'text', text: 'Bind it to your Worker.' }
        ]
      }
    ],
    has_more: false,
    next_page: null
  }

  it('queries the docs AI Search AutoRAG and maps results', async () => {
    const { ai, search } = makeAi(aiSearchResponse)

    const results = await queryCloudflareDocs(ai, 'workers kv binding example')

    expect(ai.autorag).toHaveBeenCalledWith('docs-mcp-rag')
    expect(search).toHaveBeenCalledWith({
      query: 'workers kv binding example'
    })
    expect(results).toEqual([
      {
        similarity: 0.93,
        id: 'file-1',
        url: 'https://developers.cloudflare.com/workers/runtime-apis/kv/',
        title: 'Kv',
        text: 'Create a KV namespace.\nBind it to your Worker.'
      }
    ])
  })

  it('formats unstructured content as documentation result blocks', () => {
    expect(
      formatDocsResults([
        {
          similarity: 0.93,
          id: 'file-1',
          url: 'https://developers.cloudflare.com/workers/runtime-apis/kv/',
          title: 'KV',
          text: 'Create a KV namespace.'
        }
      ])
    ).toBe(`<result>
<url>https://developers.cloudflare.com/workers/runtime-apis/kv/</url>
<title>KV</title>
<text>
Create a KV namespace.
</text>
</result>`)
  })

  it('turns docs filenames into developer docs URLs', () => {
    expect(sourceToUrl('workers/configuration/index.md')).toBe(
      'https://developers.cloudflare.com/workers/configuration/'
    )
    expect(sourceToUrl('workers/configuration/compatibility-dates.mdx')).toBe(
      'https://developers.cloudflare.com/workers/configuration/compatibility-dates'
    )
  })

  it('does not double-prefix full documentation URLs', () => {
    expect(sourceToUrl('https://developers.cloudflare.com/r2/api/workers/')).toBe(
      'https://developers.cloudflare.com/r2/api/workers/'
    )
  })

  it('extracts titles from filenames and URLs', () => {
    expect(extractTitle('workers/configuration/index.md')).toBe('Configuration')
    expect(extractTitle('workers/configuration/compatibility-dates.mdx')).toBe(
      'Compatibility Dates'
    )
    expect(extractTitle('https://developers.cloudflare.com/r2/api/workers/')).toBe('Workers')
  })
})

describe('docs tool with no matching documentation', () => {
  const ACCOUNT_ID = '00000000000000000000000000000001'
  const TOKEN = 'docs-empty-token'
  const NO_MATCH =
    'No Cloudflare documentation matched this query. Try a shorter query or different keywords.'

  function setAiResults(data: unknown[]) {
    const search = vi.fn(async ({ query }: { query: string }) => ({
      object: 'vector_store.search_results.page',
      search_query: query,
      data,
      has_more: false,
      next_page: null
    }))
    ;(env as any).AI = { autorag: vi.fn(() => ({ search })) }
    return search
  }

  beforeEach(async () => {
    await seedSpec({})
    mockIdentityProbe({ accounts: [{ id: ACCOUNT_ID, name: 'Account' }] })
  })

  afterEach(async () => {
    ;(env as any).AI = undefined
    await clearSpec()
    await clearKv(env.OAUTH_KV)
  })

  it('says that nothing matched instead of returning empty text', async () => {
    const search = setAiResults([])

    const result = await runDocsTool('zzqx no such page')

    expect(search).toHaveBeenCalledWith({ query: 'zzqx no such page' })
    expect(result).toEqual({
      content: [{ type: 'text', text: NO_MATCH }],
      structuredContent: { results: [] }
    })
  })

  it('still formats matching documentation as result blocks', async () => {
    setAiResults([
      {
        file_id: 'file-1',
        filename: 'workers/index.md',
        score: 0.9,
        attributes: {},
        content: [{ id: 'chunk-1', type: 'text', text: 'Build on Workers.' }]
      }
    ])

    const result = await runDocsTool('workers')

    expect(result.content).toEqual([
      {
        type: 'text',
        text: `<result>
<url>https://developers.cloudflare.com/workers/</url>
<title>Workers</title>
<text>
Build on Workers.
</text>
</result>`
      }
    ])
  })

  for (const [mode, url] of [
    ['Code Mode', MCP_URL],
    ['direct tools', `${MCP_URL}?codemode=false`]
  ]) {
    it(`answers an empty search with the no-match message in ${mode}`, async () => {
      setAiResults([])

      const request = new Request(url, mcpToolCallRequest(TOKEN, 'docs', { query: 'zzqx' }))
      const { result } = await parseMcpResult(await exports.default.fetch(request))

      expect(result?.isError).toBeUndefined()
      expect(result?.content).toEqual([{ type: 'text', text: NO_MATCH }])
      expect(result?.structuredContent).toEqual({ results: [] })
    })
  }
})
