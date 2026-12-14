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

const HTML_FRAGMENT = Symbol('html')

interface HtmlFragment {
  readonly [HTML_FRAGMENT]: true
  readonly value: string
}

type HtmlChild = string | HtmlFragment | ReadonlyArray<HtmlChild>

function renderChild(child: HtmlChild): string {
  if (typeof child === 'string') {
    return escape(child)
  }
  if (HTML_FRAGMENT in child) {
    return child.value
  }
  return child.map(renderChild).join('')
}

/** Tagged template that escapes every interpolated string by default and composes nested fragments. */
function html(strings: TemplateStringsArray, ...values: Array<HtmlChild>): HtmlFragment {
  let result = strings[0] ?? ''
  for (let i = 0; i < values.length; i++) {
    result += renderChild(values[i] ?? '') + (strings[i + 1] ?? '')
  }
  return { [HTML_FRAGMENT]: true, value: result }
}

const STYLE = html`<style>
  body {
    font:
      16px/1.5 system-ui,
      sans-serif;
    margin: 0;
    background: #f6f6f6;
    color: #1d1d1d;
  }
  main {
    max-width: 32rem;
    margin: 3rem auto;
    padding: 2rem;
    background: #fff;
    border-radius: 0.5rem;
  }
  h1 {
    font-size: 1.25rem;
    margin-top: 0;
  }
  code {
    font-size: 0.9em;
  }
  .warning {
    color: #9a3412;
  }
  form {
    display: flex;
    gap: 0.75rem;
    margin-top: 1.5rem;
  }
  button {
    font: inherit;
    padding: 0.5rem 1.25rem;
    border-radius: 0.375rem;
    border: 1px solid #888;
    background: #fff;
    cursor: pointer;
  }
  button[value='approve'] {
    background: #1d1d1d;
    color: #fff;
    border-color: #1d1d1d;
  }
</style>`

function page(title: string, body: HtmlFragment): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
        ${STYLE}
      </head>
      <body>
        <main>${body}</main>
      </body>
    </html>`.value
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
  const scopes =
    consent.scope.length > 0
      ? html`<p>It asks for these permissions:</p>
          <ul>
            ${consent.scope.map((scope) => html`<li><code>${scope}</code></li>`)}
          </ul>`
      : html`<p>It asks for no permissions beyond what your account allows anyone.</p>`
  const identity = consent.clientDomain
    ? html`<p>The client is served from <strong>${consent.clientDomain}</strong>.</p>`
    : html`<p>The client named itself: its name is not verified.</p>`
  const loopback = consent.redirectIsLoopback
    ? html`<p class="warning">
        That address is on this computer, so any program running on it could receive the
        authorization.
      </p>`
    : html``
  return page(
    `Authorize ${consent.clientName}`,
    html`<h1>${consent.clientName} wants to use ${serverHost}</h1>
      <p>It will act with your ${upstreamHost} account.</p>
      ${scopes}${identity}
      <p>
        If you approve, you'll sign in at ${upstreamHost}, and then go back to
        <strong>${consent.redirectHost}</strong>.
      </p>
      ${loopback}
      <form method="post" action="${authorizePath}">
        <input type="hidden" name="handle" value="${handle}" /><button
          name="action"
          value="approve"
        >
          Approve</button
        ><button name="action" value="deny">Deny</button>
      </form>`
  )
}

/** Renders an HTML error page for authorization errors that cannot redirect back to the client. */
export function errorPage(message: string): string {
  return page(
    'Authorization failed',
    html`<h1>Authorization failed</h1>
      <p>${message}</p>`
  )
}
