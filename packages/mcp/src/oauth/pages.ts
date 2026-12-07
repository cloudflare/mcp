import type { ConsentDescription } from '@cloudflare/workers-oauth-provider'

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;']
])

function escape(text: string): string {
  return text.replaceAll(/[&<>"']/g, (character) => ESCAPES.get(character) ?? character)
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f6f6f6;color:#1d1d1d}
main{max-width:32rem;margin:3rem auto;padding:2rem;background:#fff;border-radius:.5rem}
h1{font-size:1.25rem;margin-top:0}code{font-size:.9em}.warning{color:#9a3412}
form{display:flex;gap:.75rem;margin-top:1.5rem}button{font:inherit;padding:.5rem 1.25rem;border-radius:.375rem;border:1px solid #888;background:#fff;cursor:pointer}
button[value=approve]{background:#1d1d1d;color:#fff;border-color:#1d1d1d}`

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`
}

/**
 * Renders the default consent page asking the user whether `consent.clientName`
 * may access their `upstreamHost` account through this server.
 */
export function consentPage(
  consent: ConsentDescription,
  handle: string,
  {
    serverHost,
    upstreamHost,
    authorizePath = '/authorize'
  }: { serverHost: string; upstreamHost: string; authorizePath?: string }
): string {
  const client = escape(consent.clientName)
  const scopes =
    consent.scope.length > 0
      ? `<p>It asks for these permissions:</p><ul>${consent.scope.map((scope) => `<li><code>${escape(scope)}</code></li>`).join('')}</ul>`
      : '<p>It asks for no permissions beyond what your account allows anyone.</p>'
  const identity = consent.clientDomain
    ? `<p>The client is served from <strong>${escape(consent.clientDomain)}</strong>.</p>`
    : '<p>The client named itself: its name is not verified.</p>'
  const loopback = consent.redirectIsLoopback
    ? '<p class="warning">That address is on this computer, so any program running on it could receive the authorization.</p>'
    : ''
  return page(
    `Authorize ${consent.clientName}`,
    `<h1>${client} wants to use ${escape(serverHost)}</h1>
<p>It will act with your ${escape(upstreamHost)} account.</p>${scopes}${identity}
<p>If you approve, you'll sign in at ${escape(upstreamHost)}, and then go back to <strong>${escape(consent.redirectHost)}</strong>.</p>${loopback}
<form method="post" action="${escape(authorizePath)}"><input type="hidden" name="handle" value="${escape(handle)}"><button name="action" value="approve">Approve</button><button name="action" value="deny">Deny</button></form>`
  )
}

/** Renders an HTML error page for authorization errors that cannot redirect back to the client. */
export function errorPage(message: string): string {
  return page('Authorization failed', `<h1>Authorization failed</h1><p>${escape(message)}</p>`)
}
