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
| `skills`            | Agent Skills (`io.modelcontextprotocol/skills`, Beta)   |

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

#### Vite plugin

To compile static OpenAPI documents at build time instead of in the Worker,
add `mcp` from `@cloudflare/mcp/vite` to `vite.config.ts` and import `.yaml`,
`.yml` or `.json` files with `?source=openapi`:

```ts
// vite.config.ts
import { cloudflare } from '@cloudflare/vite-plugin'
import { byOperationId, mcp } from '@cloudflare/mcp/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    cloudflare(),
    mcp({
      openapi: {
        filter: (operation, endpoint) =>
          !operation.deprecated && endpoint.path.startsWith('/tickets'),
        toolName: byOperationId('_')
      }
    })
  ]
})
```

```ts
// src/index.ts
import acme from './openapi.yaml?source=openapi'
import { createServer } from '@cloudflare/mcp'

const api = acme({
  baseUrl: 'https://api.example.com/v1',
  fetch: (request, context) => {
    request.headers.set('authorization', `Bearer ${context.get(kToken)}`)
    return fetch(request)
  }
})

export default createServer({ name: 'example', version: '1.0.0', sources: [api] })
```

Each `?source=openapi` import exports a function that takes
`{ baseUrl, fetch, serialization }` and returns a `Source`. Use `fromOpenApi`
when a document is loaded or configured at runtime.

Options that shape the tools live under `openapi` in `vite.config.ts` and apply to every `?source=openapi` import:
`filter`, `toolName`, `outputSchema`, `selectRequestBody`, `schemaDirection`,
`annotations`, `examples` (`false` by default, omitting schema examples that
`fromOpenApi` keeps), and `serialization` (`deepObject`, `formObjects`,
`encodeDelimiters`, `customSerialize`). At runtime, pass `baseUrl`, `fetch`,
and `serialization` (`encodeDelimiters`, `serialize`) to the imported function;
if you pass a custom `serialize`, also set
`serialization: { customSerialize: true }` in `vite.config.ts` (and when
`customSerialize: true` is set, calling the imported function without
`serialize` throws).

For TypeScript, add `/// <reference types="@cloudflare/mcp/vite/client" />` to
a `.d.ts` file (or include `"@cloudflare/mcp/vite/client"` in
`compilerOptions.types`). That types `?source=openapi` imports without pulling Vite or
Node types into the Worker project.

## Skills (Beta)

> **Beta:** Both the MCP Skills wire specification (`io.modelcontextprotocol/skills`, SEP-2640) and this API are beta and may change with breaking updates.

Pass `skills` to `createServer` to advertise and serve Agent Skills alongside your tools, resources, and prompts. `skills` accepts:

- A `SkillFiles` adapter (from a Vite `?source=skills` / `?source=skill` import, `r2SkillFiles(bucket)`, or `memorySkillFiles(...)`),
- A `{ files, pageSize?, prefix?, cacheHint?, limits?, strict?, onWarning? }` catalog configuration (defaults to `strict: true`),
- A preloaded `SkillsExtension` or `SkillCatalog` instance from `@cloudflare/mcp/beta/skills`, or
- A per-request factory `(context: HandleContext) => SkillsInput | Promise<SkillsInput>`.

### Vite imports (`?source=skills` / `?source=skill`)

With `mcp()` from `@cloudflare/mcp/vite` in `vite.config.ts`, import a directory of skills with `?source=skills` or a single skill directory / `SKILL.md` with `?source=skill`. Skills are validated at build time (`strict: true`) and bundled deterministically:

```ts
import skills from './skills?source=skills'
import { createServer } from '@cloudflare/mcp'

export default createServer({
  name: 'example',
  version: '1.0.0',
  skills: {
    files: skills,
    pageSize: 50,
    cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }
  }
})
```

Include `/// <reference types="@cloudflare/mcp/vite/client" />` (or `"@cloudflare/mcp/vite/client"` in `compilerOptions.types`) to type `?source=skills` and `?source=skill` imports as `SkillFiles` without pulling Node or Vite types into your Worker project.

### R2-backed catalogs

Use `r2SkillFiles` from `@cloudflare/mcp/beta/skills` to serve a skill catalog stored in a Cloudflare R2 bucket (passing the bucket via `Context`):

```ts
import { createContext, createContextKey, createServer } from '@cloudflare/mcp'
import { SkillsExtension, r2SkillFiles, type R2BucketLike, type SkillCatalog } from '@cloudflare/mcp/beta/skills'

const kSkillsBucket = createContextKey<R2BucketLike | undefined>(undefined)

// Cache the loaded SkillCatalog per isolate so R2 isn't re-listed and re-hashed on every request.
let cachedCatalog: Promise<SkillCatalog> | undefined

const server = createServer({
  name: 'example',
  version: '1.0.0',
  skills: (context) => {
    const bucket = context.get(kSkillsBucket)
    if (!bucket) {
      throw new Error('Missing SKILLS R2 binding')
    }
    return (cachedCatalog ??= SkillsExtension.load(r2SkillFiles(bucket, 'skills/'), {
      strict: true,
      cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }
    }).catch((err) => {
      cachedCatalog = undefined
      throw err
    }))
  }
})

export default {
  fetch: (request: Request, env: { SKILLS: R2BucketLike }) =>
    server.fetch(request, { context: createContext().set(kSkillsBucket, env.SKILLS) })
}
```

Use a dedicated, immutable key prefix per published catalog release so R2 listings and file reads stay consistent. Returning a raw `SkillFiles` adapter from a per-request factory reloads and hashes the bucket on every request; cache a preloaded `SkillCatalog` per isolate (as above) when the prefix is static.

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

## Development

```sh
npm install
npm test -w @cloudflare/mcp
npm run typecheck -w @cloudflare/mcp
```
