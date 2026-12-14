import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mockIdentityProbe } from './helpers/cloudflare-api'
import { clearKv } from './helpers/kv'
import { MCP_URL, modernMcpRequest, parseMcpResult } from './helpers/mcp'
import { clearSpec, seedSpec } from './helpers/spec'

const TOKEN = 'acct-token-schema-patterns'

/**
 * Regex syntax RE2 (Go's regexp) rejects: lookahead, lookbehind and backreferences. A client that
 * checks `tools/list` patterns with RE2 refuses the whole server over one of them (feedback
 * 9eaaa645: workers_diagram's `script_name` had `^(?!\.\.?$)`).
 */
const NOT_RE2 = /\(\?<?[=!]|\\k<|\\[1-9]/

/** Every `pattern` and `patternProperties` key in a JSON Schema, with where it is. */
function patterns(schema: unknown, at: string): Array<[string, string]> {
  if (Array.isArray(schema)) {
    return schema.flatMap((item, i) => patterns(item, `${at}/${i}`))
  }
  if (!schema || typeof schema !== 'object') {
    return []
  }
  return Object.entries(schema).flatMap(([key, value]): Array<[string, string]> => {
    const own: Array<[string, string]> =
      key === 'pattern' && typeof value === 'string'
        ? [[`${at}/pattern`, value]]
        : key === 'patternProperties' && value && typeof value === 'object'
          ? Object.keys(value).map((p): [string, string] => [`${at}/patternProperties`, p])
          : []
    return [...own, ...patterns(value, `${at}/${key}`)]
  })
}

beforeEach(async () => {
  await seedSpec({})
  mockIdentityProbe({ accounts: [{ id: '00000000000000000000000000000001', name: 'Patterns' }] })
})

afterEach(async () => {
  await clearSpec()
  await clearKv(env.OAUTH_KV)
})

describe('tools/list schema patterns', () => {
  it.each([
    ['Code Mode', MCP_URL, false],
    ['Code Mode with MCP Apps', MCP_URL, true],
    ['the direct tools', `${MCP_URL}?codemode=false`, false],
    ['the direct tools with MCP Apps', `${MCP_URL}?codemode=false`, true]
  ])('are all RE2 syntax in %s', async (_mode, url, mcpApps) => {
    const body = await parseMcpResult(
      await exports.default.fetch(modernMcpRequest(TOKEN, 'tools/list', {}, { url, mcpApps }))
    )
    const tools = (body.result?.tools ?? []) as Array<{
      name: string
      inputSchema?: unknown
      outputSchema?: unknown
    }>
    expect(tools.length).toBeGreaterThan(0)

    const found = tools.flatMap((tool) =>
      patterns(tool.inputSchema, `${tool.name}/inputSchema`).concat(
        patterns(tool.outputSchema, `${tool.name}/outputSchema`)
      )
    )

    expect(found.filter(([, pattern]) => NOT_RE2.test(pattern))).toEqual([])
  })
})
