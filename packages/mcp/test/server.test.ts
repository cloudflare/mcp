import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'
import { ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { connect } from './helpers.js'
import {
  createContextKey,
  createContext,
  createServer,
  prompt,
  resource,
  resourceTemplate,
  tool
} from '../src/index.js'
import type { Source, Server } from '../src/index.js'

/** A tool result of one text block. */
function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] }
}

const add = tool({
  name: 'add',
  description: 'Adds two numbers',
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  annotations: { readOnlyHint: true },
  handle: ({ a, b }) => {
    expectTypeOf(a).toEqualTypeOf<number>()
    return text(String(a + b))
  }
})

const echo = tool({
  name: 'echo',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  handle: (args) => ({ content: [{ type: 'text', text: String(args.text) }] })
})

const fail = tool({
  name: 'fail',
  handle: () => {
    throw new Error('it broke')
  }
})

const readme = resource({
  uri: 'docs://readme',
  name: 'readme',
  mimeType: 'text/markdown',
  handle: () => ({
    contents: [{ uri: 'docs://readme', mimeType: 'text/markdown', text: '# Hello' }]
  })
})

const logo = resource({
  uri: 'docs://logo',
  name: 'logo',
  mimeType: 'image/png',
  handle: () => ({ contents: [{ uri: 'docs://logo', mimeType: 'image/png', blob: 'AQID' }] })
})

const notes = resourceTemplate({
  uriTemplate: 'notes://{id}',
  name: 'note',
  mimeType: 'text/plain',
  list: () => [{ uri: 'notes://1', name: 'First note' }],
  handle: (uri, { id }) => ({
    contents: [{ uri, mimeType: 'text/plain', text: `Note ${String(id)}` }]
  })
})

const review = prompt({
  name: 'review',
  description: 'Reviews code',
  arguments: z.object({
    code: z.string().describe('The code to review'),
    language: z.string().optional()
  }),
  handle: ({ code, language }) => ({
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: `Review this ${language ?? 'code'}:\n\n${code}` }
      }
    ]
  })
})

const server = createServer({
  name: 'test',
  version: '1.0.0',
  tools: [add, echo, fail],
  resources: [readme, logo],
  resourceTemplates: [notes],
  prompts: [review]
})

describe('tools', () => {
  it('lists Standard Schema and JSON Schema tools with JSON Schema inputs', async () => {
    const client = await connect(server)
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['add', 'echo', 'fail'])
    expect(tools[0]).toMatchObject({
      name: 'add',
      description: 'Adds two numbers',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b']
      },
      annotations: { readOnlyHint: true }
    })
    expect(tools[2]?.inputSchema).toEqual({ type: 'object' })
  })

  it('validates arguments before calling the tool', async () => {
    const client = await connect(server)
    expect(await client.callTool({ name: 'add', arguments: { a: 1, b: 2 } })).toEqual(text('3'))
    const invalid = await client.callTool({ name: 'add', arguments: { a: 1 } })
    expect(invalid.isError).toBe(true)
    expect(invalid.content[0]).toMatchObject({
      text: expect.stringMatching(/^Invalid arguments for tool add: b: /)
    })
    expect(await client.callTool({ name: 'echo', arguments: { text: 'hi' } })).toEqual(text('hi'))
  })

  it('returns a thrown error as an error result', async () => {
    const client = await connect(server)
    expect(await client.callTool({ name: 'fail', arguments: {} })).toEqual({
      content: [{ type: 'text', text: 'it broke' }],
      isError: true
    })
  })

  it('answers an unknown tool with a protocol error', async () => {
    const client = await connect(server)
    await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toMatchObject({
      code: ProtocolErrorCode.InvalidParams,
      message: expect.stringContaining('Unknown tool: nope')
    })
  })

  describe('with an output schema', () => {
    /** A tool with an output schema whose handler returns `result`. */
    function count(result: CallToolResult) {
      return tool({
        name: 'count',
        outputSchema: z.object({ n: z.number() }),
        handle: () => result
      })
    }

    async function callCount(result: CallToolResult) {
      const client = await connect(
        createServer({ name: 't', version: '1', tools: [count(result)] })
      )
      return client.callTool({ name: 'count', arguments: {} })
    }

    it('lists the output schema and returns matching structured content', async () => {
      const client = await connect(
        createServer({
          name: 't',
          version: '1',
          tools: [count({ ...text('{"n":1}'), structuredContent: { n: 1 } })]
        })
      )
      expect((await client.listTools()).tools[0]?.outputSchema).toMatchObject({
        type: 'object',
        properties: { n: { type: 'number' } }
      })
      expect(await client.callTool({ name: 'count', arguments: {} })).toEqual({
        ...text('{"n":1}'),
        structuredContent: { n: 1 }
      })
    })

    it('turns structured content that does not match into an error result that keeps the content', async () => {
      expect(await callCount({ ...text('{"n":"one"}'), structuredContent: { n: 'one' } })).toEqual({
        content: [
          { type: 'text', text: '{"n":"one"}' },
          {
            type: 'text',
            text: expect.stringMatching(
              /^Tool count returned structured content that doesn't match its output schema: n: /
            )
          }
        ],
        isError: true
      })
    })

    it('turns a result without structured content into an error result', async () => {
      expect(await callCount(text('one'))).toEqual({
        content: [
          { type: 'text', text: 'one' },
          {
            type: 'text',
            text: 'Tool count has an output schema but returned no structured content.'
          }
        ],
        isError: true
      })
    })

    it('returns an error result as it is', async () => {
      const failed = { ...text('it broke'), isError: true }
      expect(await callCount(failed)).toEqual(failed)
    })
  })
})

describe('resources', () => {
  it('reads text and blob contents', async () => {
    const client = await connect(server)
    expect(await client.readResource({ uri: 'docs://readme' })).toEqual({
      contents: [{ uri: 'docs://readme', mimeType: 'text/markdown', text: '# Hello' }]
    })
    expect(await client.readResource({ uri: 'docs://logo' })).toEqual({
      contents: [{ uri: 'docs://logo', mimeType: 'image/png', blob: 'AQID' }]
    })
  })

  it('reads through a template with its variables', async () => {
    const client = await connect(server)
    expect(await client.readResource({ uri: 'notes://42' })).toEqual({
      contents: [{ uri: 'notes://42', mimeType: 'text/plain', text: 'Note 42' }]
    })
  })

  it('answers resource-not-found for a URI nothing serves', async () => {
    const client = await connect(server)
    await expect(client.readResource({ uri: 'nothing://here' })).rejects.toThrow(
      'Resource not found: nothing://here'
    )
  })
})

describe('prompts', () => {
  it('lists arguments from the schema, with descriptions and required flags', async () => {
    const client = await connect(server)
    expect((await client.listPrompts()).prompts).toEqual([
      {
        name: 'review',
        description: 'Reviews code',
        arguments: [
          { name: 'code', description: 'The code to review', required: true },
          { name: 'language' }
        ]
      }
    ])
  })

  it('gets the messages for validated arguments', async () => {
    const client = await connect(server)
    expect(
      await client.getPrompt({ name: 'review', arguments: { code: 'x = 1', language: 'Python' } })
    ).toEqual({
      messages: [{ role: 'user', content: { type: 'text', text: 'Review this Python:\n\nx = 1' } }]
    })
  })

  it('answers missing arguments with a protocol error', async () => {
    const client = await connect(server)
    await expect(client.getPrompt({ name: 'review', arguments: {} })).rejects.toThrow(
      /Invalid arguments for prompt review/
    )
  })
})

describe('sources', () => {
  const docs: Source = { resources: [readme], resourceTemplates: [notes], prompts: [review] }

  it('serves every kind of primitive a source has, after the options’ own', async () => {
    const client = await connect(
      createServer({ name: 't', version: '1', tools: [add], sources: [docs, { tools: [echo] }] })
    )
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['add', 'echo'])
    // The fixed resources, then those the template lists.
    expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual([
      'docs://readme',
      'notes://1'
    ])
    expect(
      (await client.listResourceTemplates()).resourceTemplates.map(
        (template) => template.uriTemplate
      )
    ).toEqual(['notes://{id}'])
    expect((await client.listPrompts()).prompts.map((prompt) => prompt.name)).toEqual(['review'])
    expect(await client.readResource({ uri: 'notes://3' })).toMatchObject({
      contents: [{ text: 'Note 3' }]
    })
  })

  it('throws when two sources share a name', () => {
    expect(() =>
      createServer({ name: 't', version: '1', sources: [docs, { prompts: [review] }] })
    ).toThrow('Duplicate prompt name: review')
  })
})

describe('createServer', () => {
  it('throws on duplicate names and URIs', () => {
    expect(() => createServer({ name: 't', version: '1', tools: [add, add] })).toThrow(
      'Duplicate tool name: add'
    )
    expect(() => createServer({ name: 't', version: '1', resources: [readme, readme] })).toThrow(
      'Duplicate resource URI: docs://readme'
    )
  })

  it('rejects tool schemas that are not objects', () => {
    const bad = tool({ name: 'bad', inputSchema: z.string(), handle: () => text('') })
    expect(() => createServer({ name: 't', version: '1', tools: [bad] })).toThrow(
      /must describe an object/
    )
  })
})

describe('over Streamable HTTP', () => {
  it('serves tools, resources and prompts', async () => {
    const client = await connect(server)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'add',
      'echo',
      'fail'
    ])
    expect((await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } })).content).toEqual([
      { type: 'text', text: '5' }
    ])
    expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual([
      'docs://readme',
      'docs://logo',
      'notes://1'
    ])
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([
      { uriTemplate: 'notes://{id}', name: 'note', mimeType: 'text/plain' }
    ])
    expect((await client.readResource({ uri: 'notes://7' })).contents).toEqual([
      { uri: 'notes://7', mimeType: 'text/plain', text: 'Note 7' }
    ])
    expect(
      (await client.getPrompt({ name: 'review', arguments: { code: 'y' } })).messages
    ).toHaveLength(1)
  })

  it('declares only the capabilities it has', async () => {
    const client = await connect(createServer({ name: 't', version: '1', tools: [add] }))
    const capabilities = client.getServerCapabilities()
    expect(capabilities?.tools).toBeDefined()
    expect(capabilities?.resources).toBeUndefined()
    expect(capabilities?.prompts).toBeUndefined()
  })

  it('passes credentials a Worker reads from the request to tools as context values', async () => {
    const kToken = createContextKey<string | undefined>(undefined, { description: 'token' })
    const whoami = tool({
      name: 'whoami',
      handle: (_args, context) => text(context.get(kToken) ?? 'anonymous')
    })
    const inner = createServer({ name: 't', version: '1', tools: [whoami] })
    const served: Server = {
      fetch(request) {
        const token = request.headers.get('x-api-token')
        return inner.fetch(request, {
          context: token ? createContext().set(kToken, token) : createContext()
        })
      }
    }
    const withToken = await connect(served, { headers: { 'x-api-token': 'secret' } })
    expect(await withToken.callTool({ name: 'whoami', arguments: {} })).toEqual(text('secret'))

    // A request without the header has no token for tools.
    const without = await connect(served)
    expect(await without.callTool({ name: 'whoami', arguments: {} })).toEqual(text('anonymous'))
  })

  it("passes the request's context values to its calls", async () => {
    const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })
    const kCalls = createContextKey(0)
    const whoami = tool({
      name: 'whoami',
      handle: (_args, context) => {
        expectTypeOf(context.get(kTenant)).toEqualTypeOf<string | undefined>()
        const calls = context.set(kCalls, context.get(kCalls) + 1).get(kCalls)
        return text(`${context.get(kTenant) ?? 'anonymous'} ${calls}`)
      }
    })
    const served = createServer({ name: 't', version: '1', tools: [whoami] })
    const values = createContext().set(kTenant, 'acme')
    const withValues = await connect({
      fetch: (request) => served.fetch(request, { context: values })
    })
    expect(await withValues.callTool({ name: 'whoami', arguments: {} })).toEqual(text('acme 1'))
    // A call's `set` writes to the values the request was served with.
    expect(values.get(kCalls)).toBe(1)
    values.delete(kTenant)
    expect(await withValues.callTool({ name: 'whoami', arguments: {} })).toEqual(
      text('anonymous 2')
    )

    // Without values, each request starts with every key's default.
    const without = await connect(served)
    expect(await without.callTool({ name: 'whoami', arguments: {} })).toEqual(text('anonymous 1'))
    expect(await without.callTool({ name: 'whoami', arguments: {} })).toEqual(text('anonymous 1'))
  })

  it('answers every request with one JSON response', async () => {
    const responses: Array<Response> = []
    const client = await connect(server, { onResponse: (response) => responses.push(response) })
    responses.length = 0
    expect(await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } })).toEqual(text('5'))
    expect(responses).toHaveLength(1)
    expect(responses[0]?.status).toBe(200)
    expect(responses[0]?.headers.get('content-type')).toContain('application/json')
  })

  it('answers the HTTP request with a Response a handler throws', async () => {
    const write = tool({
      name: 'write',
      handle: () => {
        throw new Response('Writing needs repo', {
          status: 403,
          headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="repo"' }
        })
      }
    })
    const secret = resource({
      uri: 'docs://secret',
      name: 'secret',
      handle: () => {
        throw new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } })
      }
    })
    const responses: Array<Response> = []
    const client = await connect(
      createServer({ name: 't', version: '1', tools: [write], resources: [secret] }),
      { onResponse: (response) => responses.push(response) }
    )

    responses.length = 0
    await expect(client.callTool({ name: 'write', arguments: {} })).rejects.toThrow()
    const answered = responses[0]
    expect(answered?.status).toBe(403)
    expect(answered?.headers.get('www-authenticate')).toBe(
      'Bearer error="insufficient_scope", scope="repo"'
    )
    expect(await answered?.text()).toBe('Writing needs repo')

    responses.length = 0
    await expect(client.readResource({ uri: 'docs://secret' })).rejects.toThrow()
    expect(responses[0]?.status).toBe(401)
    expect(responses[0]?.headers.get('www-authenticate')).toBe('Bearer')
  })

  it("aborts a call's signal when its HTTP request is aborted", async () => {
    let signal: AbortSignal | undefined
    const wait = tool({
      name: 'wait',
      handle: async (_args, context) => {
        signal = context.signal
        await new Promise((resolve) => {
          context.signal.addEventListener('abort', resolve, { once: true })
        })
        return text('aborted')
      }
    })
    // A 2026-07-28 client aborts a cancelled request's own HTTP request.
    const client = await connect(createServer({ name: 't', version: '1', tools: [wait] }), {
      protocolVersion: '2026-07-28'
    })
    const controller = new AbortController()
    const pending = client
      .callTool({ name: 'wait', arguments: {} }, { signal: controller.signal })
      .catch(() => undefined)
    await vi.waitFor(() => expect(signal).toBeDefined())
    controller.abort()
    await pending
    await vi.waitFor(() => expect(signal?.aborted).toBe(true))
  })

  it('returns 499 immediately for a legacy request whose signal is already aborted', async () => {
    const called = vi.fn(() => text('should not run'))
    const slow = tool({ name: 'slow', handle: called })
    const served = createServer({ name: 't', version: '1', tools: [slow] })

    const controller = new AbortController()
    controller.abort()
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slow', arguments: {} }
      }),
      signal: controller.signal
    })

    const response = await served.fetch(request)
    expect(response.status).toBe(499)
    expect(called).not.toHaveBeenCalled()
  })
})
