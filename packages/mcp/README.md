# @cloudflare/mcp

Builds MCP servers for Cloudflare Workers from tools, resources and prompts:
your own, or ones a source provides.

The library uses only web-standard APIs (`fetch`, `Request`, `Response`), so
it also runs on Node.js 20+, Deno and Bun. It is built on
`@modelcontextprotocol/server`.

## Usage

```ts
import { createServer, prompt, resource, tool } from '@cloudflare/mcp'
import { z } from 'zod'

const add = tool({
  name: 'add',
  description: 'Adds two numbers',
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  handle: ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] })
})

const readme = resource({
  uri: 'docs://readme',
  name: 'readme',
  mimeType: 'text/markdown',
  handle: () => ({ contents: [{ uri: 'docs://readme', mimeType: 'text/markdown', text: '# Hello' }] })
})

const review = prompt({
  name: 'review',
  arguments: z.object({ code: z.string().describe('The code to review') }),
  handle: ({ code }) => ({
    messages: [{ role: 'user', content: { type: 'text', text: `Review this code:\n\n${code}` } }]
  })
})

// Built once per isolate. The server is the Worker's handler.
export default createServer({
  name: 'example',
  version: '1.0.0',
  tools: [add],
  resources: [readme],
  prompts: [review]
})
```

The server's `fetch` serves MCP over Streamable HTTP, and is all it has: a
server is a Worker's handler, as its default export or called from one.

## Server

`createServer` serves the tools, resources and prompts in its options,
then those of each source. It throws when two of them share a name or URI.

| Option              | Description                                             |
| ------------------- | ------------------------------------------------------- |
| `name`, `version`   | The server's name and version, reported to clients      |
| `title`             | A display name                                          |
| `instructions`      | How to use the server, which clients may give the model |
| `tools`             | `Tool`s, from `tool`                                    |
| `resources`         | `Resource`s at fixed URIs, from `resource`              |
| `resourceTemplates` | `ResourceTemplate`s, from `resourceTemplate`            |
| `prompts`           | `Prompt`s, from `prompt`                                |
| `sources`           | `Source`s: further tools, resources and prompts         |

The server declares only the capabilities it has: a server without prompts
doesn't advertise `prompts`.

`server.fetch(request)` answers each request with one JSON response, never a
stream, once the request's calls are over, so a call can still answer the
HTTP request itself by throwing a `Response`; see
[HTTP responses](#http-responses).

## Sources

A source is a plain object with any of the four lists the server takes:

```ts
interface Source {
  readonly tools?: ReadonlyArray<Tool>
  readonly resources?: ReadonlyArray<Resource>
  readonly resourceTemplates?: ReadonlyArray<ResourceTemplate>
  readonly prompts?: ReadonlyArray<Prompt>
}
```

To reuse primitives across servers, put them in an object of your own, typed
as `Source`.

### OpenAPI

`@cloudflare/mcp/openapi` turns an OpenAPI 3.x or Swagger 2.0 document (JSON,
YAML or a parsed object) into a `Source`:

```ts
import { createServer } from '@cloudflare/mcp'
import { fromOpenApi } from '@cloudflare/mcp/openapi'

const api = fromOpenApi(spec, {
  baseUrl: 'https://api.example.com/v1',
  fetch: (request, context) => {
    request.headers.set('authorization', `Bearer ${context.get(kToken)}`)
    return fetch(request)
  }
})

export default createServer({ name: 'example', version: '1.0.0', sources: [api] })
```

Each operation becomes a tool with arguments grouped under
`{ path, query, headers, cookies, body }` and named by `byOperationId()` (or a
custom `toolName`). Optional settings cover `outputSchema`, `selectRequestBody`,
`schemaDirection`, `annotations`, and `serialization` (`deepObject`,
`formObjects`, `encodeDelimiters`, `serialize`).

## Definitions

- **Schemas.** Tool inputs and outputs, and prompt arguments, take any
  Standard Schema library that describes itself as JSON Schema (zod 4.2+,
  valibot, arktype), which types the handler's arguments, or a JSON Schema
  object. Arguments are validated before the handler runs.
- **Tools.** `handle` returns a `CallToolResult`. A thrown error becomes an
  error result with its message. Invalid arguments
  are an error result that names the problem and, for an argument passed at
  the top level that belongs in an object property, where it goes. With an
  `outputSchema`, a result whose `structuredContent` is missing or doesn't
  match becomes an error result that keeps the tool's `content` and adds the
  reason.
- **Resources.** `handle` returns a `ReadResourceResult`. A template matches
  RFC 6570 URIs such as `notes://{id}`, passes `handle` the variables, and can
  `list` the resources it currently names.
- **Prompts.** Each property of the argument schema is listed as a prompt
  argument, with its description and whether it is required. `handle`
  returns a `GetPromptResult`.

Every handler gets a `HandleContext`:

- `signal`: aborted when the client cancels the call, or the HTTP request it
  arrived in is aborted. On Workers, a request is aborted when the client
  disconnects, for compatibility dates from 2026-11-17, or earlier ones with
  the `enable_request_signal` flag.
- `get`, `set` and `delete`: typed values under keys from `createContextKey`,
  passed to `fetch(request, { context })` and shared by the request's
  calls. Without `context`, each request starts with empty values, and
  `get` returns the key's default.

Handlers don't see the HTTP request itself. What they need from it, such as
a tenant or a credential to forward, the Worker reads and passes as a
context value. The MCP request's own `Authorization` is never passed on, so
a client's token can't reach an upstream API unless the Worker forwards it.

```ts
const kTenant = createContextKey<string | undefined>(undefined, { description: 'tenant' })

const whoami = tool({
  name: 'whoami',
  handle: (_args, context) => ({ content: [{ type: 'text', text: context.get(kTenant) ?? 'anonymous' }] })
})
const server = createServer({ name: 'tenants', version: '1.0.0', tools: [whoami] })

export default {
  fetch: (request) => server.fetch(request, { context: createContext().set(kTenant, tenantOf(request)) })
} satisfies ExportedHandler
```

### HTTP responses

A handler that throws a `Response` answers the HTTP request it arrived in
with it, in place of the JSON-RPC response. When several of a request's calls
throw one, the first is sent.

It is for authorization challenges, the only answers besides JSON-RPC that
clients act on:

- `401` with `WWW-Authenticate`: the client authorizes again and retries.
- `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`:
  the client authorizes again with those scopes and retries (step-up).

```ts
const write = tool({
  name: 'write',
  handle: async (args, context) => {
    if (!(await canWrite(context))) {
      throw new Response(null, {
        status: 403,
        headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="repo"' }
      })
    }
    return { content: [{ type: 'text', text: await createIssue(args) }] }
  }
})
```

Clients treat any other status as a failed request, which the model may
never see, so other failures belong in an error result. As the client retries
the request, the call runs again: throw before anything that mustn't happen
twice.

### Application-owned sign-in

On Workers, use `createResourceAuth()` when your application already owns
sign-in. For example, an application might verify a site installation before
issuing an MCP grant instead of exchanging an upstream authorization code.

Pair the resource helper with an authorization server. Use the same MCP
resource URL in both configurations:

```ts
import { createResourceAuth } from '@cloudflare/mcp/oauth'
import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider'

interface Env {
  OAUTH_KV: KVNamespace
}

const issuer = 'https://mcp.example.com'
const resource = `${issuer}/mcp`
const scopes = ['mcp:read']

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer,
  resources: [resource],
  scopesSupported: scopes
})

const resourceAuth = createResourceAuth<Env>({
  resource,
  authorizationServers: [issuer],
  scopes,
  requiredScopes: scopes,
  validateToken: (env) => (audience, token) =>
    authorizationServer.validateToken(audience, token, env)
})
```

Use `resourceAuth.handle(request)` to serve protected-resource metadata.
Delegate authorization-server metadata and token routes to
`authorizationServer.fetch(request, env, ctx)`, along with any registration
route you enable. On the MCP route, call `resourceAuth.authenticate(request,
env)`. Return the failure response or pass the verified context to
`server.fetch(request, { context: auth.context })`.

Keep sign-in, consent, callbacks, and browser CORS in your Worker router.
Use `authorizationServer.getOAuthApi(env)` to carry the authorization request
through sign-in and complete the grant after verifying the user and obtaining
consent. Follow the [Workers OAuth Provider sign-in guide](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/upstream-sign-in.md)
for transaction handling.

## Development

```sh
npm install
npm test -w @cloudflare/mcp
npm run typecheck -w @cloudflare/mcp
```
