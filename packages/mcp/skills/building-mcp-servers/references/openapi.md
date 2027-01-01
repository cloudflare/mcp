# Tools from an OpenAPI document

An OpenAPI 3.x or Swagger 2.0 document becomes a source with one tool per
operation. Compile it at build time, with `mcp()` from `@cloudflare/mcp/vite` in
both `vite.config.ts` and `vitest.config.ts`:

```ts
import { authorizedFetch } from '@cloudflare/mcp/oauth'
import { env } from 'cloudflare:workers'
import { callApi } from './api.ts'
import openapi from './openapi.yaml?source=openapi'

const api = openapi({ baseUrl: env.API_BASE_URL, fetch: authorizedFetch({ fetch: callApi }) })
```

Pass `api` in `sources`. `fetch(request, context)` sends each API request, and is
where credentials go. `baseUrl` replaces the document's `servers`. Arguments are
grouped as `{ path, query, headers, cookies, body }`, and the source escapes them.

Use `fromOpenApi(document, { baseUrl, fetch })` from `@cloudflare/mcp/openapi` only
for a document loaded at runtime: it puts the parser in the Worker.

## Choose the operations

A whole API is rarely a good set of tools. In `vite.config.ts`:

```ts
import type { McpViteOptions } from '@cloudflare/mcp/vite'

const TOOLS = new Map([
  ['tickets.search', 'search_tickets'],
  ['tickets.get', 'get_ticket'],
  ['tickets.close', 'close_ticket']
])

export const mcpOptions: McpViteOptions = {
  openapi: {
    filter: ({ operationId }) => TOOLS.has(operationId ?? ''),
    toolName: ({ operationId }) => TOOLS.get(operationId ?? '') ?? '',
    annotations: ({ operationId }, _endpoint, defaults) =>
      // A POST that only reads.
      operationId === 'tickets.search'
        ? { title: defaults.title, readOnlyHint: true, openWorldHint: true }
        : defaults
  }
}
```

- `filter(operation, endpoint)` also gets `operation.tags`, `operation.deprecated`,
  `endpoint.path` and `endpoint.method`. For a large API, list what to include:
  with a list of what to leave out, new operations become tools unnoticed.
- `toolName` defaults to `byOperationId()`, which keeps the `operationId` and escapes
  what MCP doesn't allow: `tickets/get` becomes `tickets.2Fget`. It fails the build
  when an operation has no `operationId`. `byOperationId('_')` changes the escape
  character, so `list_tickets` becomes `list__tickets`: it doesn't join words. For
  names that read well, write the function.
- `annotations` default to the method: `GET` and `HEAD` are read-only, `PUT` and
  `DELETE` destructive and idempotent, and `POST` and `PATCH` neither. Clients treat
  those last two as destructive. Set `destructiveHint: false` for ones that only add.
- Descriptions are the operation's `summary`, `description`, method and path. When
  they don't tell a model when to use the tool, fix the document. That helps its
  other readers too.
- `outputSchema: true` adds output schemas and structured results. Use it only when
  the document's response schemas are accurate, as clients can refuse a result
  that doesn't match.
- `selectRequestBody`, `schemaDirection`, `examples` and `serialization` cover
  unusual documents. See the package's `README.md`.

Write a tool by hand instead where a task takes several operations, or where a
response is too large: a generated tool returns the whole body. Leave the
operations it uses out of `filter`.

## When the build fails

| Message | Cause |
| --- | --- |
| `can't be named: it has no operationId` | Set `toolName`, or leave the operation out with `filter` |
| `are both named` | Two operations have one name. Tell them apart in `toolName` |
| `Can't resolve external reference` | The document refers to another file. Bundle it into one, such as with `npx @redocly/cli bundle` |
| `is named "…", but a tool name is` | `toolName` returned an empty or invalid name |

Excluded operations aren't validated, so `filter` also gets past one the compiler
doesn't support.

## Keep the document current

The copy in `src/` is what the server uses. Add a `package.json` script that
downloads it from its canonical place, and review the diff of `tools/list` after
running it. Renaming or removing a tool breaks prompts and saved permissions that
name it.
