# Testing

`@cloudflare/vitest-plugin` runs tests in the Workers runtime, with the bindings from
`cloudflare.config.ts` (`cloudflareTest({ config: true })`). Stand-ins for secrets go
in `cloudflareTest({ miniflare: { bindings } })`.

- `test/index.test.ts` calls the Worker over HTTP with `exports.default.fetch`: the
  path, origin and credential checks.
- `test/server.test.ts` calls `server.fetch` with a `Context`, so tools run without a
  sign-in. For OAuth, `withAuth` from `@cloudflare/mcp/oauth` fills the context:
  `withAuth(createContext(), { auth: { scopes }, token: { accessToken: 'test-token' } })`.

## Test each tool against a stand-in API

Stub `fetch`, never the tool or the server. Then the test covers the arguments, the
request the API gets and the result the model gets. `rpc` is the helper in the
scaffolded `test/server.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from 'vitest'

interface ToolResult {
  isError?: boolean
  content: Array<{ type: string; text: string }>
}

const callTool = (name: string, args: object) =>
  rpc<ToolResult>('tools/call', { name, arguments: args })

/** Answers the server's API requests with `response`, and returns the requests. */
function stubApi(response: Response): Array<Request> {
  const requests: Array<Request> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    requests.push(new Request(input, init))
    return response
  })
  return requests
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('get_ticket', () => {
  it("returns the ticket, read with the user's token", async () => {
    const requests = stubApi(
      Response.json({ id: 'T-1', title: 'Login fails', status: 'open', assignee: null, notes: '…' })
    )
    const result = await callTool('get_ticket', { id: 'T-1' })
    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual({
      id: 'T-1',
      title: 'Login fails',
      status: 'open',
      assignee: null
    })
    expect(new URL(requests[0]?.url ?? '').pathname).toMatch(/\/tickets\/T-1$/)
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer test-token')
  })

  it('says how to find a ticket that does not exist', async () => {
    stubApi(new Response('not found', { status: 404 }))
    const result = await callTool('get_ticket', { id: 'T-404' })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('search_tickets')
  })

  it('sends nothing for an ID that would reach another path', async () => {
    const requests = stubApi(Response.json({}))
    const result = await callTool('get_ticket', { id: '../users/1' })
    expect(result.isError).toBe(true)
    expect(requests).toHaveLength(0)
  })
})
```

For each tool, cover a call that works, a failure the model has to act on, and for a
write, the request's method and body. For OAuth, also cover a call without the scope a
write needs. For generated tools, test the ones whose `toolName`, `annotations` or
`fetch` you changed. The compiler has its own tests.

## Try it with a client

1. Run `cf dev`, and connect the MCP Inspector (`npx @modelcontextprotocol/inspector`,
   Streamable HTTP, `http://localhost:5173/mcp`). For OAuth, sign in with the
   provider's development client.
2. Connect an MCP client with a model. Ask for five to ten real tasks in the user's
   words, without naming tools. Include one that needs two tools in a row, one that
   the server can't do, and one that should ask before it changes something.
3. Read the calls it made. Wrong tool: change the names and descriptions, or merge two
   similar tools. Wrong arguments: describe or constrain them. Many calls for one
   task: add a tool for the task. Very long results: return fewer fields.
4. Repeat the tasks after each change to the tools.
