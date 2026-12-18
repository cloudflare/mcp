# @cloudflare/create-mcp

Scaffolds an MCP server on Cloudflare Workers, built with
[`@cloudflare/mcp`](../mcp/README.md) and deployed with
[`cf deploy`](https://developers.cloudflare.com/cf/projects/).

```sh
pnpm create @cloudflare/mcp
npm create @cloudflare/mcp@latest
```

## Modes

**Interactive.** In a terminal, the command asks for what it needs: the
directory, the API's OpenAPI document (a file or a URL, or none), its base URL,
how users authenticate, and the package manager. Flags you pass are not asked
again.

**Agent.** With `--agent`, or when stdin is not a terminal, nothing is asked:
pass every choice as a flag. The directory, `--openapi` and `--auth` are
required, so an agent decides them rather than inheriting a default. `--json`
prints the result as JSON on stdout, with the install's output on stderr.

```sh
pnpm create @cloudflare/mcp acme-mcp --agent --json \
  --openapi https://api.acme.com/openapi.json \
  --auth oauth \
  --oauth-authorize-url https://auth.acme.com/authorize \
  --oauth-token-url https://auth.acme.com/token \
  --oauth-scopes tickets:read,tickets:write
```

Run `pnpm create @cloudflare/mcp --help` for every flag.

## Authentication flows

| `--auth` | The generated Worker |
| --- | --- |
| `none` | Serves `/mcp` without credentials |
| `oauth` | Is the MCP authorization server (`createOAuth`): users sign in with your OAuth 2.0 provider, and their token calls the API. Adds a KV namespace and the client ID and secret as secrets |
| `bearer` | Takes the user's own API token from `Authorization: Bearer`, and forwards it with every API call |

## Generated project

- `src/index.ts`: the server, a sample tool, and the OpenAPI document's tools
  through the `?source=openapi` import of `@cloudflare/mcp/vite`.
- `cloudflare.config.ts`: the Worker and its bindings, for `cf dev`, `cf build`
  and `cf deploy`.
- `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, and a test that calls
  the Worker in the Workers runtime.
- `SETUP.md`: instructions for the coding agent that finishes the setup. It
  starts by asking the user about the API's specifications and authentication,
  connects the sources, configures authentication, deploys with `cf deploy`,
  and ends by writing an `AGENTS.md` and deleting `SETUP.md`. That
  `AGENTS.md` points to `node_modules/@cloudflare/mcp/docs/agent-guide.md`,
  which ships with `@cloudflare/mcp`, so agents always read the guide for the
  installed version, or to the package's README in builds without the guide.

## Development

```sh
npm test -w @cloudflare/create-mcp
npm run check -w @cloudflare/create-mcp
npm run smoke -w @cloudflare/create-mcp   # scaffolds, installs and builds every flow; needs pnpm
npm run smoke -w @cloudflare/create-mcp -- --pinned   # the same, with the pinned @cloudflare/mcp build
```

New projects install the `@cloudflare/mcp` build in `MCP_PACKAGE`
(`src/versions.ts`), a [pkg.pr.new](https://pkg.pr.new) build of a commit on
`main`, until the package is on npmjs.com.

Versions written into new projects are in `src/versions.ts`. Keep them in step
with what `cf init` writes.
