import { onTestFinished } from 'vitest'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Server } from '../src/index.js'

export interface ConnectOptions {
  /** Headers set on every HTTP request the client sends. */
  readonly headers?: Readonly<Record<string, string>>
  /** A protocol revision to pin, such as `2026-07-28`. Without it, the client connects with the 2025 `initialize` handshake. */
  readonly protocolVersion?: string
  /** Called with a copy of the server's HTTP response to each POST the client sends. */
  readonly onResponse?: (response: Response) => void
}

/** Connects an MCP client to `server` over Streamable HTTP. The client closes when the test finishes. */
export async function connect(
  server: Pick<Server, 'fetch'>,
  options: ConnectOptions = {}
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: async (input, init) => {
      const request = new Request(input, init)
      for (const [name, value] of Object.entries(options.headers ?? {})) {
        request.headers.set(name, value)
      }
      const response = await server.fetch(request)
      if (request.method === 'POST') {
        options.onResponse?.(response.clone())
      }
      return response
    }
  })
  const client = new Client(
    { name: 'test', version: '1.0.0' },
    options.protocolVersion === undefined
      ? {}
      : { versionNegotiation: { mode: { pin: options.protocolVersion } } }
  )
  await client.connect(transport)
  onTestFinished(() => client.close())
  return client
}
