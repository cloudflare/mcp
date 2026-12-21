/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { build, createServer as createViteServer } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolError, createServer } from '../src/index.js'
import { isObject } from '../src/openapi/document.js'
import type { JsonObject } from '../src/openapi/document.js'
import { fromOpenApi } from '../src/openapi/index.js'
import { byOperationId, mcp } from '../src/vite.js'
import type { McpViteOptions, OpenApiSourceFactory } from '../src/vite.js'
import { connect } from './helpers.js'
import { BASE_URL, Mcp, fixture, jsonResult, objectOf } from './openapi/harness.js'

const tempDirs: Array<string> = []

interface BuiltModule {
  readonly acme?: OpenApiSourceFactory
  readonly jsonApi?: OpenApiSourceFactory
  readonly plain?: unknown
  readonly reexported?: OpenApiSourceFactory
  readonly withExtraQuery?: OpenApiSourceFactory
  readonly plainOpenApi?: unknown
  readonly plainOtherSource?: unknown
  readonly plainHashQuery?: unknown
  readonly big?: OpenApiSourceFactory
  readonly small?: OpenApiSourceFactory
  readonly loadDynamic?: () => Promise<{ readonly default?: OpenApiSourceFactory }>
  readonly ToolError?: unknown
  readonly api?: () => { readonly ToolError?: unknown }
}

function asBuiltModule(value: unknown): BuiltModule {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Expected ES module namespace object')
  }
  return value
}

function makeProject(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cloudflare-mcp-vite-')))
  tempDirs.push(dir)
  for (const [relativePath, content] of Object.entries(files)) {
    writeFileSync(join(dir, relativePath), content, 'utf8')
  }
  return dir
}

async function buildEntry(
  root: string,
  entry: string,
  options?: McpViteOptions
): Promise<{ readonly code: string; readonly exports: BuiltModule }> {
  const outDir = join(root, 'dist')
  await build({
    root,
    logLevel: 'silent',
    plugins: [mcp(options)],
    build: {
      outDir,
      minify: false,
      target: 'es2023',
      lib: {
        entry: join(root, entry),
        formats: ['es'],
        fileName: () => 'out.js'
      }
    }
  })
  const outFile = join(outDir, 'out.js')
  const code = await readFile(outFile, 'utf8')
  const mod: unknown = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
  return { code, exports: asBuiltModule(mod) }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

const JSON_SPEC = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'JSON API', version: '1.0', description: 'Drop this description' },
  servers: [{ url: 'https://ignored.example' }],
  paths: {
    '/keep': {
      get: {
        operationId: 'items/keep',
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id'],
                  properties: { id: { type: 'string' } }
                }
              }
            }
          },
          '500': { description: 'Error' }
        }
      }
    },
    '/drop': {
      get: {
        operationId: 'items/drop',
        deprecated: true,
        responses: { '200': { description: 'OK' } }
      }
    }
  },
  components: {
    schemas: {
      Unused: { type: 'string', description: 'UNUSED_SCHEMA_MARKER' }
    }
  }
})

it('initializes a default server at workerd module scope outside a request', async () => {
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const root = makeProject({
    'entry.ts': `import { createServer } from ${JSON.stringify(entry)}
      const server = createServer({ name: 'plain', version: '1' })
      export default { test() { if (!server.fetch) throw new Error('Expected a server') } }`,
    'test.capnp': `using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (services = [(name = "plain", worker = (
        compatibilityDate = "2026-07-28", modules = [(name = "entry.js", esModule = embed "dist/out.js")]
      ))]);`
  })
  await buildEntry(root, 'entry.ts')
  expect(() => execFileSync('workerd', ['test', 'test.capnp'], { cwd: root })).not.toThrow()
})

describe('mcp Vite plugin (vite build)', () => {
  it('pre-compiles ?source=openapi YAML and JSON imports into Source factories without bundling the parser/compiler', async () => {
    const acmeYaml = fixture('acme.openapi-3.0.yaml')
    const root = makeProject({
      'acme.yaml': acmeYaml,
      'spec.json': JSON_SPEC,
      'plain.json': JSON.stringify({ hello: 'world' }),
      'plain.js': 'export default "from-js"\n',
      'entry.ts': [
        "import acme from './acme.yaml?source=openapi'",
        "import jsonApi from './spec.json?source=openapi'",
        "import plain from './plain.json'",
        "import plainOpenApi from './plain.json?raw&openapi'",
        "import plainOtherSource from './plain.json?raw&source=other'",
        "import plainHashQuery from './plain.js#frag?source=openapi'",
        "import withExtraQuery from './spec.json?foo=1&source=openapi'",
        "export { default as reexported } from './spec.json?source=openapi'",
        "export const loadDynamic = () => import('./spec.json?source=openapi')",
        'export { acme, jsonApi, plain, plainOpenApi, plainOtherSource, plainHashQuery, withExtraQuery }'
      ].join('\n')
    })

    const { code, exports: mod } = await buildEntry(root, 'entry.ts', {
      openapi: {
        filter: (op) => !op.deprecated,
        toolName: byOperationId('_'),
        outputSchema: true
      }
    })

    // Built Worker bundle excludes @scalar/openapi-parser, the compiler, and unused schemas.
    expect(code).not.toContain('@scalar/openapi-parser')
    expect(code).not.toContain('upgradeFromThreeToThreeOne')
    expect(code).not.toContain('SchemaLibrary')
    expect(code).not.toContain('compileOperation')
    expect(code).not.toContain('UNUSED_SCHEMA_MARKER')

    expect(mod.plain).toEqual({ hello: 'world' })
    expect(mod.plainOpenApi).toBe(JSON.stringify({ hello: 'world' }))
    expect(mod.plainOtherSource).toBe(JSON.stringify({ hello: 'world' }))
    expect(mod.plainHashQuery).toBe('from-js')
    expect(typeof mod.jsonApi).toBe('function')
    expect(typeof mod.withExtraQuery).toBe('function')
    expect(typeof mod.reexported).toBe('function')

    const dynamicMod = await mod.loadDynamic?.()
    expect(typeof dynamicMod?.default).toBe('function')

    // End-to-end MCP tool call through the pre-compiled factory with structuredContent.
    const received: Array<Request> = []
    const jsonSource = mod.jsonApi?.({
      baseUrl: BASE_URL,
      fetch: async (request) => {
        received.push(request)
        return Response.json({ id: 'abc' })
      }
    })
    if (!jsonSource) {
      throw new Error('Expected jsonSource')
    }
    const server = createServer({ name: 'built-json', version: '1.0.0', sources: [jsonSource] })
    const client = new Mcp(await connect(server, { protocolVersion: '2026-07-28' }))
    expect((await client.tools()).map((t) => t.name)).toEqual(['items_2Fkeep'])
    expect(await client.send('items_2Fkeep')).toEqual({
      ...jsonResult({ id: 'abc' }),
      structuredContent: { id: 'abc' }
    })
    expect(received[0]?.url).toBe(`${BASE_URL}/keep`)
    expect(received[0]?.headers.get('accept')).toBe('application/json')

    // Pre-compiled Acme YAML factory matches fromOpenApi with the same compile options.
    const acmeSource = mod.acme?.({ baseUrl: BASE_URL })
    const rawSource = fromOpenApi(acmeYaml, {
      baseUrl: BASE_URL,
      toolName: byOperationId('_'),
      outputSchema: true
    })
    const normalize = (tools: typeof rawSource.tools) =>
      tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        outputSchema: t.outputSchema,
        annotations: t.annotations
      }))
    expect(normalize(acmeSource?.tools ?? [])).toEqual(normalize(rawSource.tools))
  })

  it('deduplicates shared $defs in the bundle, shares openapi options across specs, and uses JSON.parse for large specs', async () => {
    const bigPaths: JsonObject = {}
    for (let i = 0; i < 40; i++) {
      bigPaths[`/items/${i}`] = {
        post: {
          operationId: `postItem${i}`,
          description: 'A'.repeat(250),
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/SharedPayload' } }
            }
          }
        }
      }
    }
    const root = makeProject({
      'big.json': JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Big', version: '1.0' },
        paths: bigPaths,
        components: {
          schemas: {
            SharedPayload: {
              type: 'object',
              properties: { tag: { type: 'string', description: 'UNIQUE_DEDUP_MARKER' } }
            }
          }
        }
      }),
      'small.json': JSON_SPEC,
      'entry.ts': [
        "import big from './big.json?source=openapi'",
        "import small from './small.json?source=openapi'",
        'export { big, small }'
      ].join('\n')
    })

    const { code, exports: mod } = await buildEntry(root, 'entry.ts', {
      openapi: {
        filter: (_op, endpoint) => endpoint.path !== '/keep' && endpoint.path !== '/items/0'
      }
    })

    expect(code).toContain('JSON.parse(')
    // SharedPayload appears once in the bundle despite being referenced by 39 operations.
    expect(code.split('UNIQUE_DEDUP_MARKER')).toHaveLength(2)
    expect(mod.small?.({ baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual(['items.2Fdrop'])
    expect(mod.big?.({ baseUrl: BASE_URL }).tools).toHaveLength(39)
  })

  it('surfaces build-time OpenAPI validation errors during vite build', async () => {
    const root = makeProject({
      'broken.yaml':
        'openapi: 3.1.0\npaths:\n  /x:\n    get:\n      operationId: getX\n      parameters:\n        - $ref: "#/components/parameters/Missing"\n',
      'entry.ts': "import api from './broken.yaml?source=openapi'\nexport { api }\n"
    })
    await expect(buildEntry(root, 'entry.ts')).rejects.toThrow(
      "Can't resolve reference: #/components/parameters/Missing"
    )
  })

  it('preserves own __proto__ properties in small pre-compiled schemas and form encodings', async () => {
    const protoSpec =
      '{"openapi":"3.1.0","info":{"title":"Proto","version":"1.0"},"paths":{"/p":{"post":{"operationId":"postProto","requestBody":{"required":true,"content":{"application/json":{"schema":{"const":{"__proto__":{"a":1}}}}}}}},"/f":{"post":{"operationId":"postForm","requestBody":{"required":true,"content":{"application/x-www-form-urlencoded":{"schema":{"type":"object","properties":{"__proto__":{"type":"array","items":{"type":"string"}}}},"encoding":{"__proto__":{"style":"pipeDelimited","explode":false}}}}}}}}}'
    const root = makeProject({
      'proto.json': protoSpec,
      'entry.ts': "import api from './proto.json?source=openapi'\nexport { api as jsonApi }\n"
    })
    const { code, exports: mod } = await buildEntry(root, 'entry.ts')
    expect(code).toContain('JSON.parse(')
    const bodies: Array<string> = []
    const source = mod.jsonApi?.({
      baseUrl: BASE_URL,
      fetch: async (request) => {
        bodies.push(await request.text())
        return Response.json({ ok: true })
      }
    })
    if (!source) {
      throw new Error('Expected jsonApi source')
    }
    const protoTool = source.tools[0]
    const bodySchema = objectOf(objectOf(objectOf(protoTool?.inputSchema).properties).body)
    const constValue = bodySchema.const
    expect(isObject(constValue) && Object.hasOwn(constValue, '__proto__')).toBe(true)
    expect(isObject(constValue) ? constValue.__proto__ : undefined).toEqual({ a: 1 })

    const mcpServer = createServer({ name: 'proto-form', version: '1.0.0', sources: [source] })
    const client = new Mcp(await connect(mcpServer, { protocolVersion: '2026-07-28' }))
    await client.send('postForm', {
      body: objectOf(JSON.parse('{"__proto__":["x","y"]}'))
    })
    expect(bodies[0]).toBe('__proto__=x%7Cy')
  })

  it('preserves ToolError custom content and _meta across built bundles', async () => {
    const root = makeProject({
      'spec.json': JSON_SPEC,
      'entry.ts': "import api from './spec.json?source=openapi'\nexport { api as jsonApi }\n"
    })
    const { exports: mod } = await buildEntry(root, 'entry.ts', {
      openapi: { filter: (op) => !op.deprecated }
    })
    const source = mod.jsonApi?.({
      baseUrl: BASE_URL,
      fetch: async () => {
        throw new ToolError('Additional scope required', {
          _meta: { 'mcp/www_authenticate': ['Bearer error="insufficient_scope", scope="read"'] }
        })
      }
    })
    if (!source) {
      throw new Error('Expected jsonApi source')
    }
    const mcpServer = createServer({
      name: 'built-tool-error',
      version: '1.0.0',
      sources: [source]
    })
    const client = new Mcp(await connect(mcpServer, { protocolVersion: '2026-07-28' }))
    const result = await client.client.callTool({ name: 'items.2Fkeep', arguments: {} })
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: 'Additional scope required' }])
    expect(result._meta).toMatchObject({
      'mcp/www_authenticate': ['Bearer error="insufficient_scope", scope="read"']
    })
  })

  it('resolves @cloudflare/mcp/internal/openapi-runtime via package exports (including shared spec dirs) and deduplicates ToolError', async () => {
    // Place the spec in a sibling directory outside the app root so resolution from the
    // spec directory alone fails and must fall through to the importing file / project root.
    const workspace = makeProject({})
    const sharedDir = join(workspace, 'shared')
    const appRoot = join(workspace, 'app')
    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(appRoot, { recursive: true })
    writeFileSync(join(sharedDir, 'spec.json'), JSON_SPEC, 'utf8')
    writeFileSync(
      join(appRoot, 'entry.ts'),
      [
        "import { ToolError } from '@cloudflare/mcp'",
        "import api from '../shared/spec.json?source=openapi'",
        'export { api, ToolError }'
      ].join('\n'),
      'utf8'
    )

    const pkgDir = join(appRoot, 'node_modules', '@cloudflare', 'mcp')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@cloudflare/mcp',
        type: 'module',
        exports: {
          '.': './index.js',
          './internal/openapi-runtime': './runtime.js'
        }
      }),
      'utf8'
    )
    writeFileSync(
      join(pkgDir, 'tool.js'),
      "export class ToolError extends Error { kind = 'TOOL_ERROR_UNIQUE_MARKER' }\n",
      'utf8'
    )
    writeFileSync(join(pkgDir, 'index.js'), "export { ToolError } from './tool.js'\n", 'utf8')
    writeFileSync(
      join(pkgDir, 'runtime.js'),
      "import { ToolError } from './tool.js'\nexport function createCompiledOpenApi(d) { return () => ({ data: d, ToolError }) }\n",
      'utf8'
    )

    const outDir = join(appRoot, 'dist')
    await build({
      root: appRoot,
      logLevel: 'silent',
      plugins: [mcp()],
      build: {
        outDir,
        minify: false,
        target: 'es2023',
        lib: {
          entry: join(appRoot, 'entry.ts'),
          formats: ['es'],
          fileName: () => 'out.js'
        }
      }
    })
    const outFile = join(outDir, 'out.js')
    const built = await readFile(outFile, 'utf8')
    // Bundling without `external` must include exactly one copy of tool.js from the shared package.
    expect(built.split('TOOL_ERROR_UNIQUE_MARKER')).toHaveLength(2)

    const loaded = asBuiltModule(await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`))
    expect(typeof loaded.ToolError).toBe('function')
    expect(loaded.api?.().ToolError).toBe(loaded.ToolError)
  })

  it('types ?source=openapi imports via client.d.ts without pulling Node or Vite globals into Worker projects', () => {
    const pkgRoot = dirname(import.meta.dirname)
    const root = makeProject({
      'spec.json': JSON_SPEC,
      'worker.ts': [
        `/// <reference path=${JSON.stringify(join(pkgRoot, 'client.d.ts'))} />`,
        "import { createServer } from '@cloudflare/mcp'",
        "import yamlApi from './spec.yaml?source=openapi'",
        "import jsonApi from './spec.json?source=openapi'",
        "import extraQueryApi from './spec.json?foo=1&source=openapi'",
        "import rawJson from './spec.json'",
        '// @ts-expect-error Old ?openapi suffix is not declared by client.d.ts',
        "import _oldSuffix from './spec.yaml?openapi'",
        'void _oldSuffix',
        '',
        '// @ts-expect-error Node globals must not exist when referencing client.d.ts',
        'export const noNode = process.env',
        '',
        "const s1 = yamlApi({ baseUrl: 'https://api.example.com' })",
        'const s2 = jsonApi({',
        "  baseUrl: 'https://api.example.com',",
        '  fetch: (req, ctx) => {',
        '    const _signal: AbortSignal = ctx.signal',
        '    void _signal',
        '    return fetch(req)',
        '  },',
        '  serialization: { encodeDelimiters: false }',
        '})',
        'export const version: string = rawJson.openapi',
        "const s3 = extraQueryApi({ baseUrl: 'https://api.example.com' })",
        "export default createServer({ name: 'demo', version: '1.0.0', sources: [s1, s2, s3] })"
      ].join('\n')
    })

    const program = ts.createProgram([join(root, 'worker.ts')], {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'],
      types: [],
      resolveJsonModule: true,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      paths: {
        '@cloudflare/mcp': [join(pkgRoot, 'src/index.ts')],
        '@cloudflare/mcp/openapi': [join(pkgRoot, 'src/openapi/index.ts')]
      }
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    const messages = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    expect(messages).toEqual([])
  })

  it('tree-shakes an unused ?source=openapi import and rejects malformed branded ToolError objects', async () => {
    const root = makeProject({
      'spec.json': JSON_SPEC,
      'entry.ts': "import _unused from './spec.json?source=openapi'\nexport const ok = 1\n"
    })
    const { code } = await buildEntry(root, 'entry.ts')
    expect(code).not.toContain('items/keep')
    expect(code).not.toContain('createCompiledOpenApi')

    // A plain object carrying the symbol without a valid `result` must not pass `instanceof ToolError`.
    expect({ [Symbol.for('@cloudflare/mcp/ToolError')]: true } instanceof ToolError).toBe(false)
    expect(
      { [Symbol.for('@cloudflare/mcp/ToolError')]: true, result: null } instanceof ToolError
    ).toBe(false)
    // Subclasses keep normal prototype-chain instanceof semantics.
    class SubToolError extends ToolError {}
    expect(new ToolError('base') instanceof SubToolError).toBe(false)
    expect(new SubToolError('sub') instanceof SubToolError).toBe(true)
    expect(new SubToolError('sub') instanceof ToolError).toBe(true)
  })
})

describe('mcp Vite plugin (vite dev)', () => {
  it('preserves ToolError custom content and _meta in dev mode', async () => {
    const root = makeProject({
      'spec.json': JSON_SPEC,
      'entry.ts': "import jsonApi from './spec.json?source=openapi'\nexport { jsonApi }\n"
    })
    const server = await createViteServer({
      root,
      logLevel: 'silent',
      server: { middlewareMode: true },
      appType: 'custom',
      plugins: [mcp({ openapi: { filter: (op) => !op.deprecated } })]
    })
    try {
      const mod = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      const source = mod.jsonApi?.({
        baseUrl: BASE_URL,
        fetch: async () => {
          throw new ToolError('Additional scope required', {
            _meta: { 'mcp/www_authenticate': ['Bearer error="insufficient_scope", scope="read"'] }
          })
        }
      })
      if (!source) {
        throw new Error('Expected jsonApi source')
      }
      const mcpServer = createServer({
        name: 'dev-tool-error',
        version: '1.0.0',
        sources: [source]
      })
      const client = new Mcp(await connect(mcpServer, { protocolVersion: '2026-07-28' }))
      const result = await client.client.callTool({ name: 'items.2Fkeep', arguments: {} })
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: 'text', text: 'Additional scope required' }])
      expect(result._meta).toMatchObject({
        'mcp/www_authenticate': ['Bearer error="insufficient_scope", scope="read"']
      })
    } finally {
      await server.close()
    }
  })
  it('pre-compiles ?source=openapi imports in dev mode and reloads on hotUpdate', async () => {
    const acmeYaml = fixture('acme.openapi-3.0.yaml')
    const root = makeProject({
      'acme.yaml': acmeYaml,
      'spec.json': JSON_SPEC,
      'plain.json': JSON.stringify({ ok: true }),
      'entry.ts': [
        "import acme from './acme.yaml?source=openapi'",
        "import jsonApi from './spec.json?source=openapi'",
        "import plain from './plain.json'",
        "export { default as reexported } from './spec.json?source=openapi'",
        "export const loadDynamic = () => import('./spec.json?source=openapi')",
        'export { acme, jsonApi, plain }'
      ].join('\n')
    })

    const server = await createViteServer({
      root,
      logLevel: 'silent',
      server: { middlewareMode: true },
      appType: 'custom',
      plugins: [mcp({ openapi: { filter: (op) => !op.deprecated } })]
    })
    try {
      const mod = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      expect(mod.plain).toEqual({ ok: true })
      expect(mod.jsonApi?.({ baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual([
        'items.2Fkeep'
      ])
      expect(mod.reexported?.({ baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual([
        'items.2Fkeep'
      ])
      const dynamicMod = await mod.loadDynamic?.()
      expect(dynamicMod?.default?.({ baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual([
        'items.2Fkeep'
      ])
      expect(mod.acme?.({ baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual([
        'tickets.2Flist',
        'tickets.2Fcreate',
        'createUpload'
      ])

      // Simulate updating spec.json on disk and triggering the plugin's hotUpdate hook.
      const specFile = join(root, 'spec.json')
      writeFileSync(
        specFile,
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Updated API', version: '2.0' },
          paths: {
            '/v2': { get: { operationId: 'getV2' } }
          }
        }),
        'utf8'
      )
      const ssrEnv = server.environments.ssr
      if (!ssrEnv) {
        throw new Error('Expected Vite SSR environment')
      }
      const virtualMod = ssrEnv.moduleGraph.getModuleById(`\0cloudflare-mcp:openapi:${specFile}.js`)
      expect(virtualMod).toBeDefined()
      const plugin = server.config.plugins.find((p) => p.name === 'cloudflare-mcp')
      const hotUpdate =
        plugin && typeof plugin.hotUpdate === 'function' ? plugin.hotUpdate : undefined
      expect(hotUpdate).toBeDefined()
      const updated = await hotUpdate?.call(
        {
          environment: ssrEnv,
          meta: { rollupVersion: '', rolldownVersion: '', viteVersion: '', watchMode: true },
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: (err) => {
            throw new Error(typeof err === 'string' ? err : err.message)
          }
        },
        {
          type: 'update',
          file: specFile,
          timestamp: Date.now(),
          modules: [],
          read: () => Promise.resolve(''),
          server
        }
      )
      expect(updated).toEqual(virtualMod ? [virtualMod] : [])

      const reloaded = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      expect(reloaded.jsonApi?.({ baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual(['getV2'])
    } finally {
      await server.close()
    }
  })
})
