import type { AuthFlow } from '../options.js'
import type { Project } from '../project.js'
import { SAMPLE_TOOL } from '../tool-names.js'
import { DEV_PORT, MCP_PATH, SKILL_PATH } from '../versions.js'
import { lines, runScript } from './text.js'

const AUTH_SUMMARY = {
  none: 'None: `/mcp` is public',
  oauth: 'OAuth: users sign in with your OAuth 2.0 provider, and their token calls the API',
  bearer: 'Bearer token: clients send their own API token, which is forwarded to the API'
} as const

/** `SETUP.md`: what a coding agent does after the scaffold, ending with AGENTS.md. */
export function renderSetup(project: Project): string {
  const { options, document, baseUrl, openItems } = project
  const pm = options.packageManager
  const run = (script: string) => runScript(pm, script)
  const local = `http://localhost:${DEV_PORT}`
  const specFile = document ? `src/${document.fileName}` : undefined
  const knownBaseUrl = options.baseUrl ?? document?.baseUrl

  return lines(
    '# Setup',
    '',
    'This project was created by `@cloudflare/create-mcp`: an MCP server built with',
    '`@cloudflare/mcp` that deploys to Cloudflare Workers with `cf deploy`.',
    '',
    'These instructions are for the coding agent that finishes the setup with the',
    'user. Work through the steps in order. The last step replaces this file with',
    'an `AGENTS.md`.',
    '',
    '## Reference',
    '',
    '`@cloudflare/mcp` ships a skill for agents, which matches the installed version:',
    `\`${SKILL_PATH}\`.`,
    `Read it before writing code (run \`${pm} install\` first if \`node_modules\` is`,
    'missing). Where it and this file disagree, follow the skill.',
    '',
    '## Scaffold choices',
    '',
    '| Setting | Value |',
    '| --- | --- |',
    `| Server and Worker name | \`${options.name}\` |`,
    `| OpenAPI document | ${document ? `\`${specFile}\`, copied from \`${document.source}\`` : 'None'} |`,
    `| API base URL | ${knownBaseUrl ? `\`${knownBaseUrl}\`` : baseUrl ? 'Placeholder' : 'Not set'} |`,
    `| Authentication | ${AUTH_SUMMARY[options.auth]} |`,
    options.oauth &&
      `| OAuth scopes | ${options.oauth.scopes.length > 0 ? options.oauth.scopes.map((scope) => `\`${scope}\``).join(', ') : 'None yet'} |`,
    `| Package manager | ${pm} |`,
    openItems.length > 0 && ['', 'Still to decide:', '', openItems.map((item) => `- ${item}`)],
    '',
    '## 1. Ask the user about their product',
    '',
    'Ask these before changing code. The table above holds the answers given to',
    'the scaffold: confirm those rather than asking again, and ask the rest.',
    '',
    'API and specifications:',
    '',
    document
      ? `- This project holds a copy of the OpenAPI document from \`${document.source}\`. Is that the canonical one? Where is it maintained, and how should the copy be refreshed?`
      : '- Is there an OpenAPI (or Swagger) document for the API? Where is the canonical copy: a URL, or a path in a repository?',
    '- Which operations should become tools: all of them, or a subset by tag, path',
    '  or method? Should any stay out because they are destructive, internal or',
    '  deprecated?',
    "- The API's base URL, in production and in any staging environment.",
    '- Other sources the server should expose: documentation as resources, prompts,',
    '  or hand-written tools that combine several API calls into one task.',
    '',
    'Authentication:',
    '',
    '- How do clients of the API authenticate today: OAuth 2.0, API tokens or keys',
    '  that users create, or nothing?',
    '- Should each user act as themselves with their own credentials, or is the',
    '  server public?',
    '- For OAuth 2.0: the authorization and token endpoints, the scopes, whether the',
    '  provider issues refresh tokens, and who can register an OAuth client with',
    "  this server's redirect URIs.",
    '- For API tokens: how the API expects them (`Authorization: Bearer`, another',
    '  header, a query parameter), and whether the server should check a token',
    '  before forwarding it.',
    '',
    'If the answers call for a different flow than the scaffold chose, change it',
    'in step 3. Keep the answers: the `AGENTS.md` in step 7 records them.',
    '',
    '## 2. Connect the sources',
    '',
    document
      ? sourcesWithDocument(document.fileName, knownBaseUrl !== undefined)
      : sourcesWithoutDocument(baseUrl),
    '',
    '## 3. Configure authentication',
    '',
    options.auth === 'none' && authNone(),
    options.oauth &&
      authOAuth(
        local,
        options.oauth.authorizeUrl !== undefined && options.oauth.tokenUrl !== undefined
      ),
    options.auth === 'bearer' && authBearer(document !== undefined),
    '',
    '## 4. Run it locally',
    '',
    `1. Start the server with \`${run('dev')}\`. The MCP endpoint is \`${local}${MCP_PATH}\`.`,
    `2. Connect the MCP Inspector to it: \`npx @modelcontextprotocol/inspector\`,`,
    `   transport Streamable HTTP, URL \`${local}${MCP_PATH}\`${options.auth === 'bearer' ? ', with an `Authorization: Bearer <token>` header' : ''}.`,
    '   List the tools and call a few.',
    '3. Test the real tools in `test/server.test.ts`: for each, one call that works and',
    '   one the API refuses. Stand in for the API with a stubbed `fetch`, as',
    "   `references/testing.md` in the skill shows. `test/index.test.ts` covers the Worker's",
    `   own checks. Then run \`${run('test')}\` and \`${run('typecheck')}\`.`,
    '4. Connect an MCP client and ask for the tasks the user described in step 1, in',
    '   their words. When the model picks the wrong tool or arguments, fix the names,',
    '   descriptions and schemas rather than the prompt.',
    '',
    "## 5. Check it's ready for production",
    '',
    'Go through this list, and tell the user about anything left open:',
    '',
    '- Only the operations users need are tools, and each description says what the',
    '  tool does and when to use it.',
    '- Reads have `readOnlyHint: true`, and tools that delete or overwrite have',
    '  `destructiveHint: true`: clients decide from these what to confirm with the user.',
    '- Results are small enough for a model to read: lists have a limit and a way to',
    '  get the next page, and hand-written tools return the fields that matter.',
    '- A failed call says what went wrong and what to do about it. No result, error or',
    '  log holds a credential.',
    ...checksFor(options.auth),
    '- Nothing about one user is kept at module scope, where the next request, from',
    '  another user, would see it.',
    '',
    '`references/production.md` in the skill has the details.',
    '',
    '## 6. Deploy with cf',
    '',
    '1. Sign in to Cloudflare with `npx cf auth login`, or set `CLOUDFLARE_API_TOKEN`.',
    options.auth === 'oauth'
      ? [
          '2. Check the build without uploading anything:',
          '   `npx cf deploy --dry-run --secrets-file .dev.vars.production`.'
        ]
      : '2. Check the build without uploading anything: `npx cf deploy --dry-run`.',
    options.auth === 'oauth'
      ? [
          '3. Deploy, uploading the production secrets on the first deploy:',
          `   \`${runScript(pm, 'deploy', '--secrets-file .dev.vars.production')}\`. \`cf deploy\``,
          '   creates the `OAUTH_KV` namespace too. Later deploys keep the secrets, so',
          `   \`${run('deploy')}\` is enough; change one with \`npx cf workers secrets update\`.`
        ]
      : `3. Deploy with \`${run('deploy')}\`, which runs \`cf deploy\`.`,
    `4. The MCP endpoint is \`https://${options.name}.<your subdomain>.workers.dev${MCP_PATH}\`.`,
    "   For a custom domain, add `domains: ['mcp.example.com']` to the Worker in",
    options.auth === 'oauth'
      ? [
          "   `cloudflare.config.ts`, and set `resource: 'https://mcp.example.com/mcp'` in",
          '   `createOAuth`. The redirect URI registered with the provider must use the',
          '   same host.'
        ]
      : '   `cloudflare.config.ts`.',
    '5. Connect an MCP client, such as Claude, ChatGPT or Cursor, to the endpoint',
    '   and call a tool. Fill in `README.md` with how users connect.',
    '',
    '## 7. Write AGENTS.md and delete SETUP.md',
    '',
    'Once the user confirms the server works:',
    '',
    "1. Create `AGENTS.md` at the project's root from the template below. Fill in",
    '   the product, its sources and its authentication from step 1.',
    '2. Delete this file.',
    '3. Tell the user what you set up, what is left to do, and how to deploy.',
    '',
    '````markdown',
    agentsTemplate(project),
    '````'
  )
}

function sourcesWithDocument(fileName: string, hasBaseUrl: boolean): Array<string> {
  return [
    `\`src/server.ts\` imports \`src/${fileName}?source=openapi\`. The \`mcp()\` plugin in`,
    '`vite.config.ts` compiles it into one tool per operation at build time, and',
    'each tool calls `API_BASE_URL` from `cloudflare.config.ts` through `src/api.ts`,',
    'which sets a time limit and logs each request.',
    '',
    '- Narrow the operations to the ones the user chose with `filter` in',
    '  `mcpOptions` (`vite.config.ts`). It gets each `(operation, endpoint)`:',
    '  `endpoint.path`, `endpoint.method`, `operation.tags`, `operation.operationId`.',
    '- Keep tool names short and clear with `toolName`: letters, digits, `_` and `-`, up',
    '  to 64 characters, which every client takes.',
    '- `annotations` come from the HTTP method: reads for `GET`, destructive for `PUT`',
    '  and `DELETE`. Correct the operations that differ, such as a `POST` that searches.',
    hasBaseUrl
      ? '- Confirm `API_BASE_URL` in `cloudflare.config.ts` with the user.'
      : '- Set `API_BASE_URL` in `cloudflare.config.ts`: it holds a placeholder.',
    '- If the canonical document lives elsewhere, add a package.json script that',
    `  refreshes \`src/${fileName}\` from it.`,
    `- Remove the \`${SAMPLE_TOOL}\` tool, and its test in \`test/server.test.ts\`. Add a`,
    '  hand-written tool where a common task takes several operations, or where an',
    "  operation's response is too large for a model."
  ]
}

function sourcesWithoutDocument(baseUrl: string | undefined): Array<string> {
  return [
    `The server in \`src/server.ts\` has one hand-written tool, \`${SAMPLE_TOOL}\`. Replace it, and`,
    'its test in `test/server.test.ts`, with tools for the product.',
    '',
    '- If there is an OpenAPI document after all, save it as `src/openapi.yaml`',
    "  (or `.json`), import it with `import openapi from './openapi.yaml?source=openapi'`,",
    '  and add `sources: [openapi({ baseUrl: env.API_BASE_URL })]` to',
    '  `createServer`, with `env` from `cloudflare:workers`. The `mcp()` plugin is',
    '  already in `vite.config.ts` and `vitest.config.ts`.',
    baseUrl === undefined
      ? "  Add the API's base URL as `API_BASE_URL: bindings.text('https://…')` in the Worker's `env` in `cloudflare.config.ts`."
      : '  `API_BASE_URL` is already in `cloudflare.config.ts`.',
    '- Otherwise write a tool for each task users have, rather than one per API',
    "  endpoint. The skill's example shows what a production tool handles: escaped",
    '  URLs, a time limit, failed responses and a small result. Move the tools to',
    '  `src/tools/` once there are several.',
    '- Add resources (`resource`, `resourceTemplate`) and prompts (`prompt`) to',
    '  `createServer` the same way.'
  ]
}

function authNone(): Array<string> {
  return [
    'The server is public: `/mcp` takes no credentials, and API calls carry none.',
    '',
    '- If the API needs a credential that every user shares, add it as a secret',
    '  (`API_KEY: bindings.secret()` in `cloudflare.config.ts`) and set it in the',
    "  source's `fetch`. Every user then acts with the same credential: confirm",
    '  that with the user.',
    '- If users should sign in or bring their own tokens, switch to `createOAuth`',
    '  or a forwarded bearer token as the skill describes.'
  ]
}

function authOAuth(local: string, hasEndpoints: boolean): Array<string> {
  return [
    'This Worker is the MCP authorization server (`createOAuth` in `src/index.ts`).',
    "MCP clients register with it, users sign in with the product's OAuth provider,",
    "and `authorizedFetch()` sends the user's provider token with every API call.",
    '',
    hasEndpoints
      ? '1. Confirm `OAUTH_AUTHORIZATION_URL` and `OAUTH_TOKEN_URL` in `cloudflare.config.ts`.'
      : '1. Set `OAUTH_AUTHORIZATION_URL` and `OAUTH_TOKEN_URL` in `cloudflare.config.ts`: they hold placeholders.',
    '2. Set `scopes` in `src/index.ts` to the scopes the tools need. A tool that',
    '   needs one the token lacks calls `stepUp(context, [scope])`, and the client',
    '   asks the user to grant it.',
    '3. Register an OAuth client with the provider for each environment, with the',
    `   redirect URI \`${local}/callback\` locally and`,
    '   `https://<your Worker>/callback` in production. For a public client with',
    '   PKCE and no secret, remove `OAUTH_CLIENT_SECRET` from `cloudflare.config.ts`',
    '   and `src/index.ts`.',
    '4. Copy `.dev.vars.example` to `.dev.vars` with the local client, and to',
    '   `.dev.vars.production` with the production client.',
    "5. If the provider's access tokens expire, make sure it issues refresh tokens:",
    '   some need a scope such as `offline_access`, which goes in the upstream',
    "   config's `scopes`.",
    '6. Add `resolveGrant` to `createOAuth` to give each user a stable `userId`, from',
    "   the provider's user info endpoint or its token response. Without it, every",
    '   sign-in counts as a new user.'
  ]
}

function authBearer(hasDocument: boolean): Array<string> {
  return [
    "MCP clients send the user's own API token as `Authorization: Bearer <token>`.",
    "`src/index.ts` sets it in the request's context (`kApiToken` in `src/server.ts`),",
    hasDocument
      ? "and the OpenAPI source's `fetch` forwards it with every API call."
      : 'where tools read it with `context.get(kApiToken)` to call the API.',
    '',
    '- If the API expects the token elsewhere, such as an `X-API-Key` header,',
    '  change where it is set.',
    '- Consider checking the token before serving the request (one cheap API call,',
    '  with the result cached briefly), so a bad token fails once with a `401`',
    '  instead of in every tool call.',
    '- Users add the header to their MCP client. Say how in `README.md`.',
    "- If the API's provider supports OAuth 2.0, `createOAuth` lets users sign in",
    '  instead of copying tokens. The skill describes it.'
  ]
}

/** What to check before production that depends on the authentication flow. */
function checksFor(auth: AuthFlow): Array<string> {
  if (auth === 'none') {
    return [
      '- The server is public: everything it returns may be read by anyone, and a rate',
      "  limit keeps one caller from using up the API's."
    ]
  }
  if (auth === 'bearer') {
    return [
      "- One user's token never serves another: it is read from the context in each call,",
      '  and sent to the API only.'
    ]
  }
  return [
    '- `resource` in `createOAuth` is the public URL of the MCP endpoint.',
    '- `scopes` holds only what the tools need, and `requiredScopes` only what the',
    '  first sign-in needs. Writes ask for more with `stepUp`.',
    '- Signing in, using the server after the access token expired, and signing in as a',
    '  second user all work.'
  ]
}

function agentsTemplate({ options }: Project): Array<string> {
  const run = (script: string) => runScript(options.packageManager, script)
  return [
    '# AGENTS.md',
    '',
    `\`${options.name}\` is an MCP server for <product>, built with \`@cloudflare/mcp\``,
    'and deployed to Cloudflare Workers with `cf`.',
    '',
    '## @cloudflare/mcp',
    '',
    'Before changing the server, read the skill that ships with the installed',
    'version of `@cloudflare/mcp`:',
    `\`${SKILL_PATH}\`.`,
    'It is current for this project: prefer it to memory, and to anything in this',
    'file that disagrees with it. Read it again after upgrading the package.',
    '',
    '## Sources',
    '',
    '- <The OpenAPI document: where its copy in `src/` comes from, how to refresh',
    '  it, and which operations are exposed and why.>',
    '- <Hand-written tools, resources and prompts, where they live, and the tasks they',
    '  are for.>',
    '',
    '## Authentication',
    '',
    '<The flow, the provider and its scopes, where the OAuth clients are',
    'registered, and the secrets the Worker needs.>',
    '',
    '## Commands',
    '',
    '| Command | Purpose |',
    '| --- | --- |',
    `| \`${run('dev')}\` | Local server, MCP endpoint at \`http://localhost:${DEV_PORT}${MCP_PATH}\` |`,
    `| \`${run('test')}\` | Tests, in the Workers runtime |`,
    `| \`${run('typecheck')}\` | Binding types from \`cloudflare.config.ts\`, then a type check |`,
    `| \`${run('deploy')}\` | Build and deploy with \`cf deploy\` |`,
    '',
    '## Configuration',
    '',
    '- `src/index.ts`: the Worker, which checks origins and credentials.',
    '- `src/server.ts`: the MCP server and its tools.',
    '- `cloudflare.config.ts`: the Worker, its bindings and secrets, read by `cf`.',
    '- `vite.config.ts`: the build, including how OpenAPI documents become tools.'
  ]
}
