# Authentication

Pick the flow from how the product's API authenticates.

| The API takes | Flow | `create-mcp --auth` |
| --- | --- | --- |
| OAuth 2.0 | The Worker is the MCP authorization server, and users sign in with the provider | `oauth` |
| Tokens or keys that users create | Clients send the user's token, and the Worker forwards it | `bearer` |
| Nothing | Public | `none` |

Prefer OAuth where the provider supports it: users don't handle tokens, and each
connection gets only the scopes it needs.

## Public

No checks, for public data only. A key that the API needs goes in a secret
(`bindings.secret()`), set in the source's `fetch`. Every caller then acts with that
key, so expose only reads that anyone may make, and add a rate limit
([production.md](production.md)).

## Forwarded token

The Worker reads the token, answers `401` without one, and puts it in the context:

```ts
export const kApiToken = createContextKey<string | undefined>(undefined, { description: 'API token' })

const api = openapi({
  baseUrl: env.API_BASE_URL,
  fetch: (request, context) => {
    request.headers.set('authorization', `Bearer ${context.get(kApiToken)}`)
    return callApi(request)
  }
})
```

Change the header if the API expects another. A bad token reaches the model as the
API's own `401`, in an error result, which is what a person who has to replace the
token needs to see.

## OAuth with the product's provider

`createOAuth` from `@cloudflare/mcp/oauth` makes the Worker the MCP authorization
server. MCP clients register with it, users approve them on a consent page and sign
in with the provider, and the provider's token is stored encrypted in the
`OAUTH_KV` namespace. The client never gets that token.

```ts
const oauth = createOAuth<Env>({
  resource: 'https://mcp.acme.com/mcp',
  resourceName: 'Acme',
  upstream: (env) => ({
    authorizationUrl: env.OAUTH_AUTHORIZATION_URL,
    tokenUrl: env.OAUTH_TOKEN_URL,
    clientId: env.OAUTH_CLIENT_ID,
    clientSecret: env.OAUTH_CLIENT_SECRET,
    scopes: ['offline_access']
  }),
  scopes: ['tickets:read', 'tickets:write'],
  requiredScopes: ['tickets:read'],
  resolveGrant: async ({ token, env }) => {
    const response = await fetch(`${env.API_BASE_URL}/me`, {
      headers: { authorization: `Bearer ${token.accessToken}` },
      signal: AbortSignal.timeout(10_000)
    })
    if (!response.ok) {
      return null
    }
    const { id } = (await response.json()) as { id: string }
    return { userId: id }
  }
})
```

In the Worker, call `oauth.handle(request, env, ctx)` first, and return its response
if there is one. It serves the metadata, `/authorize`, `/callback`, `/token` and
`/register`. Then, on `/mcp`, `oauth.authenticate(request, env)` gives either
`auth.response` to return or `auth.context` for `server.fetch`.

- **`resource`** is the public URL of the MCP endpoint, which tokens are bound to. Set
  it in production. Without it, it is `/mcp` on the request's origin, which suits
  local development. A fixed `resource` doesn't match `localhost`, so leave it out
  there, such as with a variable that only production sets.
- **`scopes`** are all that a client can be granted, passed to the provider as they
  are. **`requiredScopes`** are asked for on the first sign-in: keep them to reads.
  The upstream's own `scopes` are for the provider only, such as `offline_access`
  for refresh tokens.
- **`resolveGrant`** gives the user a stable `userId` (not empty, and without `:`).
  Without it, every sign-in counts as a new user. It can also narrow `scopes`, keep
  `props` such as a tenant, or return `null` to refuse the sign-in.
- **Redirect URI.** Register `https://<host>/callback` with the provider, for each
  environment. For a provider without client secrets, leave out `clientSecret`: PKCE
  is on by default. Extra parameters go in `authParams` and `tokenParams`. If the
  provider wants the secret in the body, set `authStyle: 'body'`.

In handlers, `authorizedFetch({ fetch: callApi })` is a source `fetch` that sends the
user's token, `accessToken(context)` returns it for hand-written tools, and
`authOf(context)` returns the grant: `scopes`, `userId` and `props`.

### Ask for more scopes when a call needs them

`stepUp` asks the client to authorize again with a scope the token lacks, as an HTTP
`403`, or in the tool result for clients that look there. The client then repeats the
call, so step up before anything that mustn't run twice:

```ts
const api = openapi({
  baseUrl: env.API_BASE_URL,
  fetch: (request, context) => {
    if (request.method !== 'GET' && !authOf(context)?.scopes.includes('tickets:write')) {
      stepUp(context, ['tickets:write'], 'Changing tickets')
    }
    return authorized(request, context)
  }
})
```

Here `authorized` is `authorizedFetch({ fetch: callApi })`, created once. The scope
must be in `scopes`. When the token already has it, `stepUp` throws a plain error,
since asking again wouldn't help.

### Expired and revoked tokens

The library refreshes the provider's token when it is about to expire, and has the
user sign in again when the refresh is refused. A token revoked before then keeps
failing with the API's `401` in tool results, until it expires.

If the provider revokes tokens early and issues refresh tokens, set
`refresh: { strategy: 'always' }` in `createOAuth`, and throw a challenge when the API
answers `401`:

```ts
throw new Response(null, {
  status: 401,
  headers: {
    'www-authenticate':
      'Bearer error="invalid_token", resource_metadata="https://mcp.acme.com/.well-known/oauth-protected-resource/mcp"'
  }
})
```

The client then gets a new token, or signs in again. Both parts are needed: with the
default strategy, or without refresh tokens, the client gets the same dead token
back and the call fails without telling the model why.

### Responses from handlers

A handler or source `fetch` that throws a `Response` answers the HTTP request with it.
Use that for the two authorization challenges only: `401`, and `403` with
`error="insufficient_scope"`. Clients treat any other status as a failed request,
which the model may never see.

## A separate authorization server

For an authorization server in another Worker, use `createResourceAuth` in the MCP
Worker. In the other, use `OAuthAuthorizationServer` from
`@cloudflare/workers-oauth-provider`, with `handleUpstream` and `refreshUpstream`.
