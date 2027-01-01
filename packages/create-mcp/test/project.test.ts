import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseOpenApi } from '../src/openapi.js'
import type { OpenApiDocument } from '../src/openapi.js'
import { AUTH_FLOWS } from '../src/options.js'
import type { AuthFlow, ProjectOptions } from '../src/options.js'
import { PLACEHOLDERS, describeProject, renderProject } from '../src/project.js'
import { MCP_PACKAGE, SKILL_PATH } from '../src/versions.js'

const DOCUMENT = parseOpenApi(
  './openapi.yaml',
  'openapi: 3.1.0\ninfo: { title: Tickets, version: "1" }\npaths: {}\n'
)

function optionsFor(auth: AuthFlow, overrides: Partial<ProjectOptions> = {}): ProjectOptions {
  return {
    directory: 'acme',
    name: 'acme',
    openapi: undefined,
    baseUrl: undefined,
    auth,
    oauth:
      auth === 'oauth' ? { authorizeUrl: undefined, tokenUrl: undefined, scopes: [] } : undefined,
    packageManager: 'pnpm',
    install: false,
    force: false,
    ...overrides
  }
}

function render(options: ProjectOptions, document?: OpenApiDocument): Map<string, string> {
  return new Map(
    renderProject(describeProject(options, document)).map((file) => [file.path, file.contents])
  )
}

function file(files: Map<string, string>, path: string): string {
  const contents = files.get(path)
  if (contents === undefined) {
    throw new Error(`No ${path} in ${[...files.keys()].join(', ')}`)
  }
  return contents
}

describe('renderProject', () => {
  it.each(AUTH_FLOWS.flatMap((auth) => [[auth, true] as const, [auth, false] as const]))(
    'writes a project for auth %s (OpenAPI: %s)',
    (auth, withDocument) => {
      const files = render(optionsFor(auth), withDocument ? DOCUMENT : undefined)
      for (const path of [
        'package.json',
        'cloudflare.config.ts',
        'vite.config.ts',
        'vitest.config.ts',
        'tsconfig.json',
        'src/index.ts',
        'src/server.ts',
        'test/index.test.ts',
        'test/server.test.ts',
        '.gitignore',
        'README.md',
        'SETUP.md',
        'pnpm-workspace.yaml'
      ]) {
        expect(files.has(path), path).toBe(true)
      }
      expect(files.has('src/openapi.yaml')).toBe(withDocument)
      expect(files.has('src/api.ts')).toBe(withDocument)
      expect(files.has('.dev.vars.example')).toBe(auth === 'oauth')

      const worker = file(files, 'src/index.ts')
      const server = file(files, 'src/server.ts')
      expect(server.includes(`import openapi from './openapi.yaml?source=openapi'`)).toBe(
        withDocument
      )
      expect(worker.includes('createOAuth')).toBe(auth === 'oauth')
      expect(worker.includes('kApiToken')).toBe(auth === 'bearer')
      expect(worker).toContain("!== '/mcp'")
      for (const contents of files.values()) {
        expect(contents).not.toMatch(/\n\n\n/)
      }
    }
  )

  it('deploys with cf', () => {
    const files = render(optionsFor('none'))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The package.json this package rendered.
    const manifest = JSON.parse(file(files, 'package.json')) as {
      scripts: Record<string, string>
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(manifest.scripts).toMatchObject({
      dev: 'cf dev',
      build: 'cf build',
      deploy: 'cf deploy',
      typecheck: 'cf workers types && tsc --noEmit'
    })
    expect(manifest.dependencies['@cloudflare/mcp']).toBe(MCP_PACKAGE)
    expect(Object.keys(manifest.devDependencies)).toEqual(
      expect.arrayContaining(['cf', '@cloudflare/vite-plugin', 'vite'])
    )
    expect(file(files, 'cloudflare.config.ts')).toContain(
      `import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }`
    )
  })

  it('declares the OAuth bindings and secrets', () => {
    const config = file(
      render(
        optionsFor('oauth', {
          oauth: {
            authorizeUrl: 'https://auth.acme.com/authorize',
            tokenUrl: 'https://auth.acme.com/token',
            scopes: ['read', 'write']
          }
        })
      ),
      'cloudflare.config.ts'
    )
    expect(config).toContain('OAUTH_KV: bindings.kv(),')
    expect(config).toContain(
      `OAUTH_AUTHORIZATION_URL: bindings.text('https://auth.acme.com/authorize'),`
    )
    expect(config).toContain(`OAUTH_TOKEN_URL: bindings.text('https://auth.acme.com/token'),`)
    expect(config).toContain('OAUTH_CLIENT_SECRET: bindings.secret()\n')
  })

  it('declares no bindings when the Worker has none', () => {
    const config = file(render(optionsFor('none')), 'cloudflare.config.ts')
    expect(config).not.toContain('env:')
    expect(config).toContain(`import { defineConfig } from 'cf/config'`)
  })

  it("uses the document's base URL, then the placeholder", () => {
    const withServer = parseOpenApi(
      'spec.json',
      JSON.stringify({ openapi: '3.1.0', servers: [{ url: 'https://api.acme.com' }] })
    )
    expect(describeProject(optionsFor('none'), withServer).baseUrl).toBe('https://api.acme.com')
    expect(
      describeProject(optionsFor('none', { baseUrl: 'https://other.acme.com' }), withServer).baseUrl
    ).toBe('https://other.acme.com')
    const project = describeProject(optionsFor('none'), DOCUMENT)
    expect(project.baseUrl).toBe(PLACEHOLDERS.baseUrl)
    expect(project.openItems[0]).toContain("The API's base URL")
  })

  it('writes pnpm-workspace.yaml for pnpm only', () => {
    expect(render(optionsFor('none', { packageManager: 'npm' })).has('pnpm-workspace.yaml')).toBe(
      false
    )
  })
})

describe('SETUP.md', () => {
  const setup = file(render(optionsFor('oauth', { packageManager: 'npm' }), DOCUMENT), 'SETUP.md')
  // The headings of SETUP.md itself, not of the AGENTS.md template it ends with.
  const headings: ReadonlyArray<string> =
    setup.slice(0, setup.indexOf('````markdown')).match(/^## .+$/gm) ?? []

  it('starts by asking about the specifications and authentication', () => {
    expect(headings.indexOf('## 1. Ask the user about their product')).toBe(2)
    const ask = setup.slice(setup.indexOf('## 1.'), setup.indexOf('## 2.'))
    expect(ask).toContain('OpenAPI document')
    expect(ask).toContain('Authentication:')
  })

  it('records the scaffold choices and what is still open', () => {
    expect(setup).toContain(
      '| OpenAPI document | `src/openapi.yaml`, copied from `./openapi.yaml` |'
    )
    expect(setup).toContain('| Authentication | OAuth:')
    expect(setup).toContain('Still to decide:')
  })

  it('deploys with cf deploy, uploading the secrets', () => {
    expect(setup).toContain('npm run deploy -- --secrets-file .dev.vars.production')
    expect(setup).toContain('npx cf deploy --dry-run')
  })

  // pnpm would pass `--` on to cf, which then ignores the options after it.
  it.each(['pnpm', 'yarn', 'bun'] as const)(
    'passes the secrets to cf with %s',
    (packageManager) => {
      const files = render(optionsFor('oauth', { packageManager }))
      for (const path of ['SETUP.md', 'README.md']) {
        expect(file(files, path)).toContain(
          `${packageManager} run deploy --secrets-file .dev.vars.production`
        )
      }
    }
  )

  it('ends with writing AGENTS.md, pointing to the skill @cloudflare/mcp ships, and deleting itself', () => {
    expect(headings.at(-1)).toBe('## 7. Write AGENTS.md and delete SETUP.md')
    const last = setup.slice(setup.indexOf('## 7.'))
    expect(last).toContain('2. Delete this file.')
    const template = last.slice(last.indexOf('````markdown'))
    expect(template).toContain('# AGENTS.md')
    expect(template).toContain(SKILL_PATH)
    expect(setup.trimEnd().endsWith('````')).toBe(true)
  })
})

type Paths = Readonly<
  Record<string, { readonly get: { readonly operationId?: string; readonly deprecated?: boolean } }>
>

function describeDocument(paths: Paths) {
  const project = describeProject(
    optionsFor('none', { baseUrl: 'https://api.acme.com' }),
    parseOpenApi('spec.json', JSON.stringify({ openapi: '3.1.0', paths }))
  )
  const files = new Map(renderProject(project).map(({ path, contents }) => [path, contents]))
  return { files, openItems: project.openItems.join('\n') }
}

describe('the OpenAPI document', () => {
  it('names tools by operationId when every client takes those names', () => {
    const { files, openItems } = describeDocument({ '/pets': { get: { operationId: 'listPets' } } })
    expect(file(files, 'vite.config.ts')).not.toContain('toolName')
    expect(openItems).toBe('')
  })

  it.each([
    ['is missing', {}],
    ['has other characters', { operationId: 'pets.list' }],
    ['is too long', { operationId: 'l'.repeat(65) }]
  ])('names tools itself when an operationId %s', (_why, get) => {
    const { files } = describeDocument({ '/pets': { get } })
    expect(file(files, 'vite.config.ts')).toContain('toolName')
  })

  it('leaves deprecated operations out of the names', () => {
    const { files } = describeDocument({ '/pets': { get: { deprecated: true } } })
    expect(file(files, 'vite.config.ts')).not.toContain('toolName')
  })

  it('lists tools that would share a name', () => {
    const { openItems } = describeDocument({
      '/pets/{id}': { get: {} },
      '/pets/id': { get: {} },
      '/hello': { get: { operationId: 'hello' } }
    })
    expect(openItems).toContain('`get_pets_id` is GET /pets/{id} and GET /pets/id')
    expect(openItems).toContain('`hello` is the sample tool and GET /hello')
  })

  it('says which files to bundle, not that there are no operations, when they are in other files', () => {
    const { openItems } = describeProject(
      optionsFor('none', { baseUrl: 'https://api.acme.com' }),
      parseOpenApi('a.yaml', 'openapi: 3.1.0\npaths:\n  /a: { $ref: ./a.yaml }\n')
    )
    expect(openItems).toHaveLength(1)
    expect(openItems[0]).toContain('`./a.yaml`')
  })

  it('asks to choose from a large document', () => {
    const paths = Object.fromEntries(
      Array.from({ length: 41 }, (_, index) => [
        `/${index}`,
        { get: { operationId: `op${index}` } }
      ])
    )
    expect(describeDocument(paths).openItems).toContain('the document has 41')
  })
})

describe('the skill', () => {
  const mcpPackage = new URL('../../mcp/', import.meta.url)
  const skill = SKILL_PATH.replace('node_modules/@cloudflare/mcp/', '')
  const contents = readFileSync(new URL(skill, mcpPackage), 'utf8')

  it('is published with @cloudflare/mcp', () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- @cloudflare/mcp's own package.json.
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('package.json', mcpPackage)), 'utf8')
    ) as { name: string; files: Array<string> }
    expect(manifest.name).toBe('@cloudflare/mcp')
    expect(manifest.files).toContain(skill.split('/')[0])
  })

  it('has the frontmatter agents find it by', () => {
    const frontmatter = /^---\n([^]*?)\n---\n/.exec(contents)?.[1] ?? ''
    // The Agent Skills format: the name is the directory's, and the description at most 1024 characters.
    expect(frontmatter).toMatch(new RegExp(`^name: ${skill.split('/').at(-2)}$`, 'm'))
    const description = /^description: (.+)$/m.exec(frontmatter)?.[1] ?? ''
    expect(description).not.toBe('')
    expect(description.length).toBeLessThanOrEqual(1024)
  })

  it('links only to files that exist', () => {
    const links = [...contents.matchAll(/\]\(([^)#:]+)\)/g)].map((match) => match[1] ?? '')
    expect(links).toContain('references/production.md')
    for (const link of links) {
      expect(existsSync(new URL(link, new URL(skill, mcpPackage))), link).toBe(true)
    }
  })
})
