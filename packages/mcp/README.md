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
`compilerOptions.types`). That types `?source=openapi` and `?mcp-app` imports without pulling Vite or
Node types into the Worker project.

## MCP Apps

An MCP App pairs a tool with an HTML UI resource (`text/html;profile=mcp-app`).
Pass an `AppResource` (or any plain `Resource`) to `tool({ ui })` and
`createServer` registers the resource automatically, advertises the
`resources` capability, and sets `_meta.ui.resourceUri` on the tool while
preserving any other tool metadata (such as `_meta.ui.visibility`). When
passing a plain `resource()`, give it a `ui://` URI and `MCP_APP_MIME_TYPE`
(`text/html;profile=mcp-app`) on both the resource and each content item its
`handle` returns so MCP Apps hosts render it.

### Bundling apps with Vite (`?mcp-app`)

With `mcp()` from `@cloudflare/mcp/vite` in `vite.config.ts`, import a project
subdirectory containing `index.html` (or the `index.html` file itself) with
`?mcp-app`:

```ts
// src/index.ts
import calculator from './apps/calculator?mcp-app'
import { createServer, tool } from '@cloudflare/mcp'
import { z } from 'zod'

const coffee = tool({
  name: 'coffee_calculator',
  ui: calculator,
  inputSchema: z.object({ grams: z.number().int().min(5).max(60) }),
  handle: ({ grams }) => ({
    content: [{ type: 'text', text: `Use ${grams * 16} g water for ${grams} g coffee.` }],
    structuredContent: { grams }
  })
})

export default createServer({ name: 'coffee', version: '1.0.0', tools: [coffee] })
```

Each `?mcp-app` import runs an in-memory Vite single-file build using
`vite-plugin-singlefile` (install `vite-plugin-singlefile` as a devDependency)
and exports an `AppResource` with `name`, a `ui://apps/<name>/index.html` URI,
`mimeType: 'text/html;profile=mcp-app'`, and a lazy `handle()` that loads the
bundled HTML from a separate chunk on demand (so it is not parsed at cold start). Both
`./apps/calculator?mcp-app` and `./apps/calculator/index.html?mcp-app`
resolve to the same module and object reference. Because the default URI uses
the app folder's basename, spread and override `uri` if two apps in different
directories share the same folder name.

Nested `?mcp-app` builds run isolated from the root Vite config
(`configFile: false`, `envFile: false`, `publicDir: false`). To use framework
plugins (such as React or Tailwind) inside `?mcp-app` builds, pass them under
`apps.plugins` in `vite.config.ts` (pass a factory function when using
stateful plugins so concurrent app builds get fresh instances):

```ts
mcp({ apps: { plugins: () => [react(), tailwindcss()] } })
```

For TypeScript, add `/// <reference types="@cloudflare/mcp/vite/client" />` to
a `.d.ts` file (or include `"@cloudflare/mcp/vite/client"` in
`compilerOptions.types`).

### Static or pre-built HTML (`appResource`)

Use `appResource` with any HTML string — for example, a raw import
(`import html from './card.html?raw'`), a pre-built single-file HTML bundle from
a separate frontend build, or an inline string:

```ts
import ratioHtml from './ratio.html?raw'
import { appResource, createServer, tool } from '@cloudflare/mcp'

const ratio = appResource({
  name: 'Ratio',
  uri: 'ui://coffee/ratio.html',
  html: ratioHtml
})

const coffeeRatio = tool({
  name: 'coffee_ratio',
  ui: ratio,
  handle: () => ({ content: [{ type: 'text', text: 'Use 1 g coffee per 16 g water.' }] })
})

export default createServer({ name: 'coffee', version: '1.0.0', tools: [coffeeRatio] })
```

### Dynamic per-request HTML (e.g. Workers Static Assets)

`html` also accepts `(context: HandleContext) => string | Promise<string>` so a
Worker can load the HTML per request from a binding passed through `Context`:

```ts
import { appResource, createContext, createContextKey, createServer, tool } from '@cloudflare/mcp'

const kAssets = createContextKey<Fetcher | undefined>(undefined, { description: 'ASSETS' })

const method = appResource({
  name: 'Method',
  uri: 'ui://coffee/method.html',
  html: async (context) => {
    const assets = context.get(kAssets)
    if (!assets) throw new Error('Missing ASSETS binding')
    const response = await assets.fetch(new URL('/method.html', 'https://assets.invalid'))
    if (!response.ok) throw new Error('Could not read /method.html')
    return response.text()
  }
})

const coffeeMethod = tool({
  name: 'coffee_method',
  ui: method,
  handle: () => ({ content: [{ type: 'text', text: 'Rinse filter, bloom, pour.' }] })
})

const server = createServer({ name: 'coffee', version: '1.0.0', tools: [coffeeMethod] })

export default {
  fetch: (request, env) =>
    server.fetch(request, { context: createContext().set(kAssets, env.ASSETS) })
} satisfies ExportedHandler<{ ASSETS: Fetcher }>
```

### Shared references & overrides

Passing the same `Resource` reference to multiple tools (or also listing it in
`resources`) deduplicates automatically; different objects claiming the same
URI throw at server creation. Spread an `AppResource` to override `name`,
`uri`, or `_meta.ui` (such as `prefersBorder` or `csp`):

```ts
import type { AppResource } from '@cloudflare/mcp'

const custom = {
  ...ratio,
  name: 'Custom ratio',
  uri: 'ui://coffee/custom.html',
  _meta: { ui: { prefersBorder: true } }
} satisfies AppResource
```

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
