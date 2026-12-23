# @cloudflare/mcp

Builds MCP servers for Cloudflare Workers from tools, resources, prompts and
skills: your own, or ones a source provides.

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

`createServer` serves the tools, resources, prompts and skills in its options,
then those of each source. It throws eagerly when two tools, prompts, resources,
or preloaded `SkillCatalog` entries share a name or URI; duplicate skill URIs
from lazy adapters or factories fail the requests that read them.

| Option              | Description                                             |
| ------------------- | ------------------------------------------------------- |
| `name`, `version`   | The server's name and version, reported to clients      |
| `title`             | A display name                                          |
| `instructions`      | How to use the server, which clients may give the model |
| `tools`             | `Tool`s, from `tool`                                    |
| `resources`         | `Resource`s at fixed URIs, from `resource`              |
| `resourceTemplates` | `ResourceTemplate`s, from `resourceTemplate`            |
| `prompts`           | `Prompt`s, from `prompt`                                |
| `sources`           | `Source`s: further tools, resources, prompts and skills |
| `skills`            | Agent Skills (`io.modelcontextprotocol/skills`)         |

The server declares only the capabilities it has: a server without prompts
doesn't advertise `prompts`.

`server.fetch(request)` answers each request with one JSON response, never a
stream, once the request's calls are over, so a call can still answer the
HTTP request itself by throwing a `Response`; see
[HTTP responses](#http-responses).

## Sources

A source is a plain object with any of the primitives the server takes:

```ts
interface Source {
  readonly tools?: ReadonlyArray<Tool>
  readonly resources?: ReadonlyArray<Resource>
  readonly resourceTemplates?: ReadonlyArray<ResourceTemplate>
  readonly prompts?: ReadonlyArray<Prompt>
  readonly skills?: SkillsOption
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

## Skills

Pass `skills` directly to `createServer` or attach it to any `Source` in `sources` (multiple sources with `skills` are composed together, rejecting duplicate skill URIs; composed listings return all skills on one page regardless of per-source `pageSize`, and composed sources fail together if any source fails to load). `skills` accepts:

- A `SkillFiles` adapter (from a Vite `?mcp-skills` / `?mcp-skill` import, `packedSkillFiles(...)`, or `memorySkillFiles(...)`),
- A `{ files, pageSize?, prefix?, cacheHint?, limits?, strict?, onWarning? }` catalog configuration (defaults to `strict: true`),
- A preloaded `SkillsExtension` or `SkillCatalog` instance from `@cloudflare/mcp/skills`, or
- A per-request factory `(context: HandleContext) => SkillsInput | Promise<SkillsInput>`.

### Vite imports (`?mcp-skills` / `?mcp-skill`)

With `mcp()` from `@cloudflare/mcp/vite` in `vite.config.ts`, import a directory of skills with `?mcp-skills` or a single skill directory / `SKILL.md` with `?mcp-skill`. Skills are validated at build time (`strict: true`) and packed into a single `ArrayBuffer` with a zero-copy `packedSkillFiles` lookup tree:

```ts
import skills from './skills?mcp-skills'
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

// Or bundle skills inside a reusable Source:
const docsSource = { skills }
export const withSources = createServer({
  name: 'example',
  version: '1.0.0',
  sources: [docsSource]
})
```

Include `/// <reference types="@cloudflare/mcp/vite/client" />` (or `"@cloudflare/mcp/vite/client"` in `compilerOptions.types`) to type `?mcp-skills` and `?mcp-skill` imports as `SkillFiles` without pulling Node or Vite types into your Worker project. If you raise `skills.limits` in `vite.config.ts`, pass the same `limits` to `createServer({ skills: { files, limits } })` so runtime loading uses them too.

### R2-backed skills (`r2Skills` / `syncSkillsToR2`)

To update skills out-of-band without redeploying the Worker, store a precomputed
manifest and content-addressed file blobs in R2 using `syncSkillsToR2` (e.g.
from a `scheduled()` handler) and serve them with `r2Skills`:

```ts
import { env } from 'cloudflare:workers'
import { createServer } from '@cloudflare/mcp'
import { r2Skills, syncSkillsToR2 } from '@cloudflare/mcp/skills'

export default createServer({
  name: 'example',
  version: '1.0.0',
  skills: r2Skills({
    bucket: () => env.SKILLS_BUCKET,
    manifestKey: 'skills/manifest.json',
    blobsPrefix: 'skills/files/'
    // defaults: ttlMs: 5 * 60 * 1000 (5 min), maxMemoryBytes: 16 * 1024 * 1024 (16 MiB; 0 to disable)
  })
})
```

`skills/list` and `skills/get` read only the manifest JSON (cached per isolate for
`ttlMs`). `resources/read` lazily fetches immutable blobs by SHA-256 digest and
caches them in a bounded LRU up to `maxMemoryBytes` (set `maxMemoryBytes: 0` to
read directly from R2 on every request). `syncSkillsToR2` writes blobs before
the manifest and retains the previous manifest's blobs by default so warm
isolates avoid digest drift or torn reads, provided syncs are serialized and
spaced further apart than `r2Skills`'s `ttlMs`. Pass `ttlMs: Infinity` if you
point `manifestKey` at an immutable deploy-pinned generation (and pass
`prune: false` to `syncSkillsToR2` when multiple manifests share `blobsPrefix`).

Keep custom resource and template URIs disjoint from the skills namespace. Static adapters reserve `skill://` (or the configured prefix); factories and preloaded extensions must keep their own base URI disjoint. Concurrent cold requests can load independently. A catalog outage omits skills from discovery and listings, while direct skills calls return a JSON-RPC internal error. If you pass a per-request factory `skills: (context) => ...`, returning a raw `SkillFiles` adapter reloads and hashes its files on every request; return a cached `SkillCatalog` when the catalog is static.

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
