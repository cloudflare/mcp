/// <reference types="node" />
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { build, createServer as createViteServer } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { MCP_APP_MIME_TYPE, ToolError, createServer, tool } from '../src/index.js'
import type { AppResource } from '../src/index.js'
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
  readonly calculator?: AppResource
  readonly calculatorEntry?: AppResource
  readonly calculatorExtraQuery?: AppResource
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
    const fullPath = join(dir, relativePath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content, 'utf8')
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
        "import calculator from './apps/calculator?mcp-app'",
        "import calculatorExtra from './apps/calculator/index.html?v=1&mcp-app'",
        "import rawJson from './spec.json'",
        '// @ts-expect-error Old ?openapi suffix is not declared by client.d.ts',
        "import _oldSuffix from './spec.yaml?openapi'",
        '// @ts-expect-error Unprefixed ?app suffix is not declared by client.d.ts',
        "import _oldAppSuffix from './apps/calculator?app'",
        '// @ts-expect-error ?source=app is not declared by client.d.ts (apps are resources, not sources)',
        "import _sourceAppSuffix from './apps/calculator?source=app'",
        'void _oldSuffix',
        'void _oldAppSuffix',
        'void _sourceAppSuffix',
        'const _appUri: `ui://${string}` = calculator.uri',
        "const _appMime: 'text/html;profile=mcp-app' = calculatorExtra.mimeType",
        'void _appUri',
        'void _appMime',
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

async function readResource(app: AppResource | undefined): Promise<string> {
  if (!app) {
    throw new Error('Expected AppResource')
  }
  const client = await connect(
    createServer({ name: 'dev-app', version: '1.0.0', resources: [app] })
  )
  const read = await client.readResource({ uri: app.uri })
  return read.contents[0] && 'text' in read.contents[0] ? read.contents[0].text : ''
}

describe('mcp Vite plugin (?mcp-app)', () => {
  const APP_HTML = [
    '<!doctype html>',
    '<html>',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <style>body { font-family: sans-serif; }</style>',
    '  </head>',
    '  <body>',
    '    <main id="app">Coffee · 1:16</main>',
    '    <script type="module" src="./main.ts"></script>',
    '  </body>',
    '</html>'
  ].join('\n')

  const APP_MAIN_TS = [
    'const grams: number = 25',
    'const el = document.getElementById("app")',
    'if (el) el.textContent = `coffee-calculator: ${grams * 16} g`'
  ].join('\n')

  it('bundles ?mcp-app into a single-file AppResource with shared identity across folder and index.html spellings', async () => {
    const root = makeProject({
      'apps/calculator/index.html': APP_HTML,
      'apps/calculator/main.ts': APP_MAIN_TS,
      'entry.ts': [
        "import calculator from './apps/calculator?mcp-app'",
        "import calculatorEntry from './apps/calculator/index.html?mcp-app'",
        "import calculatorExtraQuery from './apps/calculator?v=1&mcp-app'",
        'export { calculator, calculatorEntry, calculatorExtraQuery }'
      ].join('\n')
    })

    const { code, exports: mod } = await buildEntry(root, 'entry.ts')
    // Bundled HTML is split into a lazy chunk rather than inlined in the main Worker entry.
    expect(code).not.toContain('coffee-calculator:')
    expect(code).not.toContain('Coffee · 1:16')
    expect(mod.calculator).toBeDefined()
    expect(mod.calculator).toBe(mod.calculatorEntry)
    expect(mod.calculator).toBe(mod.calculatorExtraQuery)

    const calc = mod.calculator
    const calcEntry = mod.calculatorEntry
    if (!calc || !calcEntry) {
      throw new Error('Expected calculator AppResource')
    }
    expect(calc.name).toBe('calculator')
    expect(calc.uri).toBe('ui://apps/calculator/index.html')
    expect(calc.mimeType).toBe(MCP_APP_MIME_TYPE)

    // Wire into createServer with shared reference + spread override.
    const custom: AppResource = {
      ...calc,
      name: `Custom ${calc.name}`,
      uri: 'ui://coffee/custom.html',
      _meta: { ui: { prefersBorder: true } }
    }
    const server = createServer({
      name: 'coffee',
      version: '1.0.0',
      resources: [calc],
      tools: [
        tool({
          name: 'small',
          ui: calc,
          _meta: { size: 'small', ui: { visibility: ['model', 'app'] } },
          handle: () => ({ content: [{ type: 'text', text: '160 g water' }] })
        }),
        tool({
          name: 'large',
          ui: calcEntry,
          _meta: { size: 'large' },
          handle: () => ({ content: [{ type: 'text', text: '480 g water' }] })
        }),
        tool({
          name: 'custom',
          ui: custom,
          handle: () => ({ content: [{ type: 'text', text: '320 g water' }] })
        })
      ]
    })

    const client = await connect(server)
    const { resources } = await client.listResources()
    expect(resources.map((r) => r.uri)).toEqual([
      'ui://apps/calculator/index.html',
      'ui://coffee/custom.html'
    ])
    expect(resources[1]).toMatchObject({
      name: 'Custom calculator',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: true } }
    })

    const readDefault = await client.readResource({ uri: 'ui://apps/calculator/index.html' })
    const defaultContent = readDefault.contents[0]
    expect(defaultContent).toMatchObject({
      uri: 'ui://apps/calculator/index.html',
      mimeType: MCP_APP_MIME_TYPE
    })
    const html = defaultContent && 'text' in defaultContent ? defaultContent.text : ''
    expect(html).toMatch(/<!doctype html>/i)
    expect(html).toContain('coffee-calculator:')
    expect(html).not.toMatch(/<script[^>]+src=/i)

    const readCustom = await client.readResource({ uri: 'ui://coffee/custom.html' })
    expect(readCustom.contents[0]).toMatchObject({
      uri: 'ui://coffee/custom.html',
      mimeType: MCP_APP_MIME_TYPE,
      text: html,
      _meta: { ui: { prefersBorder: true } }
    })
  })

  it('rejects ?mcp-app imports outside the project root or at the project root itself', async () => {
    const workspace = makeProject({
      'outside/index.html': '<!doctype html><html><body>outside</body></html>',
      'project/index.html': '<!doctype html><html><body>root</body></html>',
      'project/outside-entry.ts': "import outside from '../outside?mcp-app'\nexport { outside }\n",
      'project/root-entry.ts': "import rootApp from './index.html?mcp-app'\nexport { rootApp }\n"
    })
    const projectRoot = join(workspace, 'project')

    await expect(buildEntry(projectRoot, 'outside-entry.ts')).rejects.toThrow(
      'An MCP app must be in a subdirectory of the project root'
    )
    await expect(buildEntry(projectRoot, 'root-entry.ts')).rejects.toThrow(
      'An MCP app must be in a subdirectory of the project root'
    )
  })

  it('passes custom options.apps.plugins into the app Vite build', async () => {
    const root = makeProject({
      'apps/widget/index.html': APP_HTML,
      'apps/widget/main.ts': APP_MAIN_TS,
      'entry.ts': "import calculator from './apps/widget?mcp-app'\nexport { calculator }\n"
    })

    const { exports: mod } = await buildEntry(root, 'entry.ts', {
      apps: {
        plugins: [
          {
            name: 'test:inject-marker',
            transformIndexHtml(html) {
              return html.replace('Coffee · 1:16', 'PLUGIN_MARKER_INJECTED')
            }
          }
        ]
      }
    })
    const calc = mod.calculator
    if (!calc) {
      throw new Error('Expected widget AppResource')
    }
    const client = await connect(createServer({ name: 'p', version: '1.0.0', resources: [calc] }))
    const read = await client.readResource({ uri: 'ui://apps/widget/index.html' })
    const text = read.contents[0] && 'text' in read.contents[0] ? read.contents[0].text : ''
    expect(text).toContain('PLUGIN_MARKER_INJECTED')
  })

  it('bundles ?mcp-app in dev mode, reloads on HTML/TS hotUpdate, and ignores unrelated sibling apps', async () => {
    const root = makeProject({
      'apps/calculator/index.html': APP_HTML,
      'apps/calculator/main.ts': APP_MAIN_TS,
      'apps/other/index.html': '<!doctype html><html><body>OTHER_APP</body></html>',
      'entry.ts': [
        "import calculator from './apps/calculator?mcp-app'",
        "import calculatorEntry from './apps/other?mcp-app'",
        'export { calculator, calculatorEntry }'
      ].join('\n')
    })

    const server = await createViteServer({
      root,
      logLevel: 'silent',
      server: { middlewareMode: true },
      appType: 'custom',
      plugins: [mcp()]
    })
    try {
      const initial = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      const initialHtml = await readResource(initial.calculator)
      expect(initialHtml).toContain('Coffee · 1:16')
      expect(initialHtml).toContain('coffee-calculator:')
      expect(await readResource(initial.calculatorEntry)).toContain('OTHER_APP')

      const ssrEnv = server.environments.ssr
      if (!ssrEnv) {
        throw new Error('Expected Vite SSR environment')
      }
      const plugin = server.config.plugins.find((p) => p.name === 'cloudflare-mcp')
      const hotUpdate =
        plugin && typeof plugin.hotUpdate === 'function' ? plugin.hotUpdate : undefined
      expect(hotUpdate).toBeDefined()

      const triggerHotUpdate = (file: string) =>
        hotUpdate?.call(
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
            file,
            timestamp: Date.now(),
            modules: [],
            read: () => Promise.resolve(''),
            server
          }
        )

      const appFolder = join(root, 'apps', 'calculator')

      // Unrelated file change should not invalidate any app modules.
      expect(await triggerHotUpdate(join(root, 'unrelated.ts'))).toBeUndefined()

      // Edit imported TypeScript file inside calculator; other app must not be invalidated.
      const mainTsFile = join(appFolder, 'main.ts')
      writeFileSync(
        mainTsFile,
        'const el = document.getElementById("app")\nif (el) el.textContent = "UPDATED_TS_MARKER"\n',
        'utf8'
      )
      const updatedTs = await triggerHotUpdate(mainTsFile)
      expect(updatedTs?.length).toBeGreaterThan(0)
      expect(updatedTs?.every((m) => !m.id?.includes('/other'))).toBe(true)

      const reloaded = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      expect(await readResource(reloaded.calculator)).toContain('UPDATED_TS_MARKER')

      // Also edit index.html and verify hotUpdate invalidates and rebuilds.
      const indexHtmlFile = join(appFolder, 'index.html')
      writeFileSync(indexHtmlFile, APP_HTML.replace('Coffee · 1:16', 'UPDATED_HTML_MARKER'), 'utf8')
      const updatedHtml = await triggerHotUpdate(indexHtmlFile)
      expect(updatedHtml?.length).toBeGreaterThan(0)
      expect(updatedHtml?.every((m) => !m.id?.includes('/other'))).toBe(true)

      const reloadedAfterHtml = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      expect(await readResource(reloadedAfterHtml.calculator)).toContain('UPDATED_HTML_MARKER')
    } finally {
      await server.close()
    }
  })

  it('supports root-relative /apps/... and Vite resolve.alias imports, and rejects symlinks outside root and missing entries', async () => {
    const workspace = makeProject({
      'outside/index.html': '<!doctype html><html><body>outside</body></html>',
      'project/apps/calculator/index.html': APP_HTML,
      'project/apps/calculator/main.ts': APP_MAIN_TS,
      'project/apps/card.html': '<!doctype html><html><body>card</body></html>',
      'project/entry.ts': [
        "import calculator from '/apps/calculator?mcp-app'",
        "import calculatorEntry from '@/calculator?mcp-app'",
        'export { calculator, calculatorEntry }'
      ].join('\n'),
      'project/symlink-entry.ts': "import linked from './apps/escape?mcp-app'\nexport { linked }\n",
      'project/missing-entry.ts': "import missing from './apps/nope?mcp-app'\nexport { missing }\n",
      'project/non-index-entry.ts': "import card from './apps/card.html?mcp-app'\nexport { card }\n"
    })
    const projectRoot = join(workspace, 'project')
    symlinkSync(join(workspace, 'outside'), join(projectRoot, 'apps', 'escape'))

    const outDir = join(projectRoot, 'dist')
    await build({
      root: projectRoot,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@': '/apps'
        }
      },
      plugins: [mcp()],
      build: {
        outDir,
        minify: false,
        target: 'es2023',
        lib: {
          entry: join(projectRoot, 'entry.ts'),
          formats: ['es'],
          fileName: () => 'out.js'
        }
      }
    })
    const outFile = join(outDir, 'out.js')
    const mod = asBuiltModule(await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`))
    expect(mod.calculator).toBeDefined()
    expect(mod.calculator).toBe(mod.calculatorEntry)

    await expect(buildEntry(projectRoot, 'symlink-entry.ts')).rejects.toThrow(
      'An MCP app must be in a subdirectory of the project root'
    )
    await expect(buildEntry(projectRoot, 'missing-entry.ts')).rejects.toThrow(
      /Could not find MCP app entry/
    )
    await expect(buildEntry(projectRoot, 'non-index-entry.ts')).rejects.toThrow(
      /Could not find MCP app entry/
    )
  })

  it('inlines external CSS, invokes options.apps.plugins factory per build, and tree-shakes unused ?mcp-app imports', async () => {
    const root = makeProject({
      'apps/styled/index.html': [
        '<!doctype html>',
        '<html>',
        '  <head><link rel="stylesheet" href="./style.css" /></head>',
        '  <body><main id="app">Styled</main></body>',
        '</html>'
      ].join('\n'),
      'apps/styled/style.css': 'body { color: rgb(12, 34, 56); }\n',
      'apps/second/index.html': '<!doctype html><html><body>Second</body></html>',
      'apps/unused/index.html': '<!doctype html><html><body>UNUSED_APP_MARKER</body></html>',
      'entry.ts': [
        "import calculator from './apps/styled?mcp-app'",
        "import calculatorEntry from './apps/second?mcp-app'",
        "import _unused from './apps/unused?mcp-app'",
        'export { calculator, calculatorEntry }'
      ].join('\n')
    })

    let factoryCalls = 0
    const { code, exports: mod } = await buildEntry(root, 'entry.ts', {
      apps: {
        plugins: () => {
          factoryCalls += 1
          return []
        }
      }
    })
    expect(factoryCalls).toBe(2)
    expect(code).not.toContain('ui://apps/unused')
    // Verify no emitted chunk in dist/ contains the unused app, while lazy chunks exist for used apps.
    const distFiles = readdirSync(join(root, 'dist'))
    expect(distFiles.length).toBeGreaterThan(1)
    for (const file of distFiles) {
      const content = await readFile(join(root, 'dist', file), 'utf8')
      expect(content).not.toContain('UNUSED_APP_MARKER')
    }
    const calc = mod.calculator
    if (!calc) {
      throw new Error('Expected styled AppResource')
    }
    const client = await connect(createServer({ name: 'css', version: '1.0.0', resources: [calc] }))
    const read = await client.readResource({ uri: calc.uri })
    const html = read.contents[0] && 'text' in read.contents[0] ? read.contents[0].text : ''
    expect(html).toContain('#0c2238')
    expect(html).not.toMatch(/<link[^>]+stylesheet/i)
  })

  it('resolves an aliased app directory even when it also contains index.ts', async () => {
    const root = makeProject({
      'apps/calculator/index.html': APP_HTML,
      'apps/calculator/main.ts': APP_MAIN_TS,
      'apps/calculator/index.ts': 'export const helper = 42\n',
      'entry.ts': "import calculator from '@/calculator?mcp-app'\nexport { calculator }\n"
    })
    const outDir = join(root, 'dist')
    await build({
      root,
      logLevel: 'silent',
      resolve: { alias: { '@': '/apps' } },
      plugins: [mcp()],
      build: {
        outDir,
        minify: false,
        target: 'es2023',
        lib: {
          entry: join(root, 'entry.ts'),
          formats: ['es'],
          fileName: () => 'out.js'
        }
      }
    })
    const mod = asBuiltModule(
      await import(`${pathToFileURL(join(outDir, 'out.js')).href}?t=${Date.now()}`)
    )
    expect(await readResource(mod.calculator)).toContain('coffee-calculator:')
  })

  it('recovers in dev mode after a failed app build and reloads on external CSS hotUpdate', async () => {
    const root = makeProject({
      'apps/broken/index.html': [
        '<!doctype html>',
        '<html>',
        '  <head><link rel="stylesheet" href="./style.css" /></head>',
        '  <body><main id="app">Initial</main><script type="module" src="./main.ts"></script></body>',
        '</html>'
      ].join('\n'),
      'apps/broken/style.css': 'body { color: #112233; }\n',
      'apps/broken/main.ts': 'const broken = (\n',
      'entry.ts': "import calculator from './apps/broken?mcp-app'\nexport { calculator }\n"
    })

    const server = await createViteServer({
      root,
      logLevel: 'silent',
      server: { middlewareMode: true },
      appType: 'custom',
      plugins: [mcp()]
    })
    try {
      const ssrEnv = server.environments.ssr
      if (!ssrEnv) {
        throw new Error('Expected Vite SSR environment')
      }
      const plugin = server.config.plugins.find((p) => p.name === 'cloudflare-mcp')
      const hotUpdate =
        plugin && typeof plugin.hotUpdate === 'function' ? plugin.hotUpdate : undefined
      expect(hotUpdate).toBeDefined()

      const triggerHotUpdate = (file: string) =>
        hotUpdate?.call(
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
            file,
            timestamp: Date.now(),
            modules: [],
            read: () => Promise.resolve(''),
            server
          }
        )

      // Initial read fails due to syntax error in main.ts.
      const initialMod = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      await expect(readResource(initialMod.calculator)).rejects.toThrow(/./)

      // Fix main.ts and trigger hotUpdate; app must recover cleanly.
      const appFolder = join(root, 'apps', 'broken')
      const mainTsFile = join(appFolder, 'main.ts')
      writeFileSync(
        mainTsFile,
        'const el = document.getElementById("app"); if (el) el.textContent = "RECOVERED_APP"\n',
        'utf8'
      )
      const recoveredModules = await triggerHotUpdate(mainTsFile)
      expect(recoveredModules?.length).toBeGreaterThan(0)

      const recoveredMod = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      const recoveredHtml = await readResource(recoveredMod.calculator)
      expect(recoveredHtml).toContain('RECOVERED_APP')
      expect(recoveredHtml).toContain('#123')

      // Edit external CSS file and verify hotUpdate invalidates and rebuilds.
      const cssFile = join(appFolder, 'style.css')
      writeFileSync(cssFile, 'body { color: #abcdef; }\n', 'utf8')
      const cssModules = await triggerHotUpdate(cssFile)
      expect(cssModules?.length).toBeGreaterThan(0)

      const afterCssMod = asBuiltModule(await server.ssrLoadModule('/entry.ts'))
      expect(await readResource(afterCssMod.calculator)).toContain('#abcdef')
    } finally {
      await server.close()
    }
  })

  it('lists emitted file names when an app build emits extra assets alongside index.html', async () => {
    const root = makeProject({
      'apps/extra/index.html': '<!doctype html><html><body>Extra</body></html>',
      'entry.ts': "import calculator from './apps/extra?mcp-app'\nexport { calculator }\n"
    })
    await expect(
      buildEntry(root, 'entry.ts', {
        apps: {
          plugins: [
            {
              name: 'test:emit-extra-asset',
              generateBundle() {
                this.emitFile({ type: 'asset', fileName: 'extra.txt', source: 'oops' })
              }
            }
          ]
        }
      })
    ).rejects.toThrow(/Expected a self-contained index.html bundle for extra, but got:.*extra.txt/)
  })
})
