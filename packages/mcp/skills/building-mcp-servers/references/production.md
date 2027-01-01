# Production

## Time limits and logs

Nothing stops a slow API request but the client giving up. The server also turns
errors into tool results, so a failure doesn't show in the Worker's logs unless
something logs it. Call the API through one function that handles both. A project scaffolded with an OpenAPI
document has it in `src/api.ts`:

```ts
const TIMEOUT_MS = 30_000

export const callApi: typeof fetch = async (input, init) => {
  const request = new Request(input, init)
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])
  const { method, url } = request
  const start = Date.now()
  let status: number | 'failed' = 'failed'
  try {
    const response = await fetch(request, { signal })
    status = response.status
    return response
  } finally {
    const { pathname } = new URL(url)
    console.log({ message: 'API request', method, pathname, status, ms: Date.now() - start })
  }
}
```

- Log objects rather than strings, so fields can be queried. Leave out query strings,
  headers, bodies and tool arguments: they hold credentials and user data.
- Keep `observability: { enabled: true, redactQueryString: true }` in
  `cloudflare.config.ts`. An OAuth callback has its code in the query.
- Retry only reads, at most once or twice, after a `429` or `503`, and respect
  `Retry-After` when it is short. Never retry a write that the API may have applied,
  unless it takes an idempotency key.

## Rate limits

For a public server, or one whose users share an API key, limit each caller:

```ts
// cloudflare.config.ts, in env
RATE_LIMIT: bindings.rateLimit({ namespace: '1001', simple: { limit: 60, period: 60 } })

// src/index.ts, before server.fetch
const key = request.headers.get('cf-connecting-ip') ?? 'unknown'
const { success } = await env.RATE_LIMIT.limit({ key })
if (!success) {
  return new Response('Too many requests', { status: 429, headers: { 'retry-after': '60' } })
}
```

With OAuth, use `auth.auth.userId` as the key, which needs `resolveGrant`. Counts are
kept per Cloudflare location, so the limit protects the API and isn't an exact quota.

## Configuration

`cloudflare.config.ts` describes the Worker with `defineConfig` from `cf/config`.
Bindings go in `worker.env`:

- `bindings.text('…')` for settings such as `API_BASE_URL`.
- `bindings.secret()` for secrets. Locally they come from `.dev.vars`. In production,
  upload them with `cf deploy --secrets-file <file>` or `cf workers secrets update`.
  Never commit them.
- `bindings.kv()` for KV. `cf deploy` creates a namespace without an ID.
- `domains: ['mcp.example.com']` on the Worker for a custom domain. Use one: clients
  store the URL, so moving away from `workers.dev` later disconnects everyone.

## Deploy

| Command | Purpose |
| --- | --- |
| `cf dev` | Local server, by default on `http://localhost:5173` |
| `cf workers types` | Writes `Env` and runtime types to `.cloudflare/types` |
| `cf deploy --dry-run` | Builds and checks, without uploading |
| `cf deploy` | Builds, uploads and deploys. Sign in first with `cf auth login` |
| `cf observability tail --worker <name>` | Live logs |

- With a `package.json` script, pass options as `npm run deploy -- --dry-run`, but as
  `pnpm run deploy --dry-run`. pnpm passes the extra `--` on, and `cf` then ignores
  every option after it, so that dry run would be a real deployment.
- `cf` runs the project's Vite build, not the `build` script in `package.json`.
- To undo a deployment, deploy the previous commit again. Find other commands with
  `cf cli search "<task>"`.

## Changing a live server

Clients cache the tool list, and users save permissions by tool name. Adding a tool or
an optional argument is safe. Renaming or removing a tool, or making an argument
required, breaks what is in use: add the new one first, and remove the old one once
the logs show no calls. With OAuth, keep the `OAUTH_KV` namespace and `resource` as
they are, or every user has to sign in again.

## Before launch

Check each against the code or a run, not from memory.

Tools

- [ ] Every tool serves a task a user has, and no two could be confused.
- [ ] Reads, additions and destructive tools are annotated as what they are.
- [ ] The largest realistic result of each tool is small enough for a model.
- [ ] Every failure says what to do next. API errors aren't reported as successes.
- [ ] A model completed the tasks in [testing.md](testing.md) without being told which
      tools to use.

Security

- [ ] `/mcp` refuses a request without a valid credential, unless the server is public.
- [ ] A web page from an origin that isn't listed gets a `403`.
- [ ] Arguments are escaped in URLs, and can't choose a host.
- [ ] No module-scope variable holds one user's data. Two users signed in at once each
      see their own.
- [ ] No secret is in the repository, a log, an error or a tool result.
- [ ] With OAuth: `resource` is the public URL, the first sign-in asks for reads only,
      and `resolveGrant` returns a stable `userId`.

Operation

- [ ] Each API request has a time limit and a log line.
- [ ] A public server has a rate limit.
- [ ] Sign-in still works after the access token expires.
- [ ] The type check, the tests and `cf deploy --dry-run` pass.
- [ ] `README.md` says how users connect, and `AGENTS.md` how to change the server.
