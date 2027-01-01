# Check MCP Events polling

Use this CLI to check a running Cloudflare MCP server without an interactive client. It calls `server/discover`, `events/list` and `events/poll` over MCP 2026-07-28. It does not subscribe, create a notification policy, start a deployment or generate issues. The server must already list the selected event with `poll` delivery.

Load `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` from your private environment. Use a token with access to that account and Workers Observability Read for issues, or Pages Metadata Read for deployments. Set `MCP_URL` if needed. The default is `http://localhost:2529/mcp`. Match the Worker’s configured `MCP_RESOURCE` exactly. Substituting `127.0.0.1` for `localhost` can cause a 401. Only use a local server or preview you trust with the token. The CLI accepts HTTP on loopback or HTTPS on `mcp.cloudflare.com` or `pr-N.mcp.cloudflare.com`, with the path `/mcp`, no URL credentials, query or fragment, and no redirects.

```sh
npm run events:poll -- issues --smoke
npm run events:poll -- pages --project blog --smoke
```

A fresh smoke check verifies discovery and access, starts without returning history, waits for the server's next poll (normally one minute) and resumes from the cursor. It drains any backlog immediately. A quiet pass checks the protocol and read access, **not** live delivery. A deployment running at startup can still produce a finish event. This check does not test a host's native Events support.

Omit `--smoke` to watch until Ctrl-C. Issues are new issues only (`cloudflare.workers.issue_created`); `--service` selects one Worker. Deployments (`cloudflare.pages.deployment`) need one project. Optionally filter by `--environment production|preview` or `--event started|succeeded|failed`, or both.

```sh
npm run events:poll -- issues --service checkout
npm run events:poll -- pages --project blog --environment production --event failed
```

## Resume across processes

By default the cursor lasts only for this process. To keep it, create a private directory outside the repository and run the same command twice:

```sh
state=$(mktemp -d)
npm run events:poll -- issues --checkpoint "$state/issues.json" --smoke
npm run events:poll -- issues --checkpoint "$state/issues.json" --smoke
```

The second run skips bootstrap, waits out any remaining delay and checks one resumed round. Use one writer per file. Each accepted page replaces the file atomically (mode 0600). Treat it as sensitive: the opaque cursor can contain account and resource IDs. The file also holds the endpoint, filters, account hash, next poll time and hashes of the last 1,000 event IDs. It has no API token or issue titles.

A refusal, malformed reply, repeat within that window, stalled backlog or reported gap (`truncated`) exits 1 without saving the failing page. Check permissions or the source history before retrying. To start from now after a gap, choose a fresh path; that skips missed events. Polling reads bounded product history, not a durable log. A pass cannot rule out missed events or repeats outside the window. Invalid usage exits 2. Interrupting a smoke check before it completes exits 130. A stopped watch exits 0.

Run `node --test tests/events-poll-cli.test.mjs` for simulated events, failures and restarts without a live account.
