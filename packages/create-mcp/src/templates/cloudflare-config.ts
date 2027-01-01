import { PLACEHOLDERS } from '../project.js'
import type { Project } from '../project.js'
import { COMPATIBILITY_DATE } from '../versions.js'
import { lines, quote } from './text.js'

/** A binding: its comment lines and its `NAME: value` entry. */
interface Binding {
  readonly comment: ReadonlyArray<string>
  readonly entry: string
}

function bindingsOf({ options, baseUrl }: Project): Array<Binding> {
  const bindings: Array<Binding> = []
  if (baseUrl !== undefined) {
    bindings.push({
      comment: ['The API the tools call.'],
      entry: `API_BASE_URL: bindings.text(${quote(baseUrl)})`
    })
  }
  const { oauth } = options
  if (oauth) {
    bindings.push(
      {
        comment: ['Grants, tokens and registered MCP clients. cf deploy creates the namespace.'],
        entry: 'OAUTH_KV: bindings.kv()'
      },
      {
        comment: [
          "The OAuth 2.0 provider users sign in with. Register this Worker's",
          '/callback URL with it as a redirect URI.'
        ],
        entry: `OAUTH_AUTHORIZATION_URL: bindings.text(${quote(oauth.authorizeUrl ?? PLACEHOLDERS.authorizeUrl)})`
      },
      {
        comment: [],
        entry: `OAUTH_TOKEN_URL: bindings.text(${quote(oauth.tokenUrl ?? PLACEHOLDERS.tokenUrl)})`
      },
      {
        comment: ['Read from .dev.vars locally, and uploaded with cf deploy --secrets-file.'],
        entry: 'OAUTH_CLIENT_ID: bindings.secret()'
      },
      { comment: [], entry: 'OAUTH_CLIENT_SECRET: bindings.secret()' }
    )
  }
  return bindings
}

export function renderCloudflareConfig(project: Project): string {
  const bindings = bindingsOf(project)
  const imports =
    bindings.length > 0
      ? `import { bindings, defineConfig } from 'cf/config'`
      : `import { defineConfig } from 'cf/config'`
  return lines(
    imports,
    `import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }`,
    '',
    'export default defineConfig({',
    '  worker: {',
    `    name: ${quote(project.options.name)},`,
    `    compatibilityDate: ${quote(COMPATIBILITY_DATE)},`,
    '    entrypoint,',
    '    // Query strings can hold credentials, such as the code in an OAuth callback.',
    bindings.length === 0
      ? '    observability: { enabled: true, redactQueryString: true }'
      : [
          '    observability: { enabled: true, redactQueryString: true },',
          '    env: {',
          bindings.map(({ comment, entry }, index) => [
            comment.map((line) => `      // ${line}`),
            `      ${entry}${index < bindings.length - 1 ? ',' : ''}`
          ]),
          '    }'
        ],
    '  }',
    '})'
  )
}
