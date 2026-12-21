import { describe, expect, it } from 'vitest'
import { createServer } from '../../src/index.js'
import { byOperationId, fromOpenApi } from '../../src/openapi/index.js'
import { precompileOpenApi } from '../../src/openapi/precompile.js'
import { createCompiledOpenApi } from '../../src/openapi/runtime.js'
import type { OpenApiRuntimeOptions } from '../../src/openapi/runtime.js'
import { connect } from '../helpers.js'
import {
  BASE_URL,
  Mcp,
  base64,
  doc,
  fileOf,
  fixture,
  jsonResult,
  objectOf,
  openApi,
  rawDoc
} from './harness.js'

import type { OpenApiDocument } from './harness.js'

async function serveCompiled(
  document: string | OpenApiDocument,
  compileOptions: Parameters<typeof precompileOpenApi>[1] = {},
  runtimeOptions: Partial<OpenApiRuntimeOptions> = {}
) {
  const requests: Array<{
    method: string
    url: string
    headers: Headers
    text: string
    bytes: Uint8Array<ArrayBuffer>
  }> = []
  const compiled = precompileOpenApi(document, compileOptions)
  const serialized = JSON.stringify(compiled)
  expect(JSON.parse(serialized)).toEqual(compiled)
  const factory = createCompiledOpenApi(compiled)
  const source = factory({
    baseUrl: runtimeOptions.baseUrl ?? BASE_URL,
    fetch:
      runtimeOptions.fetch ??
      (async (request) => {
        const bytes = new Uint8Array(await request.clone().arrayBuffer())
        requests.push({
          method: request.method,
          url: request.url,
          headers: new Headers(request.headers),
          text: new TextDecoder().decode(bytes),
          bytes
        })
        return Response.json({ ok: true })
      }),
    ...(runtimeOptions.serialization && { serialization: runtimeOptions.serialization })
  })
  const server = createServer({ name: 'test-precompiled', version: '1.0.0', sources: [source] })
  const client = await connect(server, { protocolVersion: '2026-07-28' })
  return { mcp: new Mcp(client), requests, compiled }
}

describe('precompileOpenApi and createCompiledOpenApi', () => {
  it.each([
    ['OpenAPI 3.0', 'acme.openapi-3.0.yaml'],
    ['Swagger 2.0', 'acme.swagger.yaml']
  ] as const)('produces identical tools and requests to fromOpenApi for %s', async (_, name) => {
    const raw = fixture(name)
    const original = await openApi(raw)
    const precompiled = await serveCompiled(raw)

    expect(await precompiled.mcp.tools()).toEqual(await original.mcp.tools())

    await precompiled.mcp.send('tickets.2Fcreate', {
      path: { workspace: 'acme', project: 'rocket' },
      body: { title: 'Bug', body: null }
    })
    const createReq = precompiled.requests.at(-1)
    expect(createReq?.method).toBe('POST')
    expect(createReq?.url).toBe(`${BASE_URL}/workspaces/acme/projects/rocket/tickets`)
    expect(createReq?.headers.get('accept')).toBe('application/vnd.acme+json')
    expect(createReq?.text).toBe(JSON.stringify({ title: 'Bug', body: null }))

    await precompiled.mcp.send('tickets.2Flist', {
      path: { workspace: 'acme', project: 'rocket' },
      query: { labels: ['feature', 'good first issue'], per_page: 10 }
    })
    expect(precompiled.requests.at(-1)?.url).toBe(
      `${BASE_URL}/workspaces/acme/projects/rocket/tickets?labels=feature,good%20first%20issue&per_page=10`
    )

    await precompiled.mcp.send('createUpload', {
      body: { file: { data: base64('hello') }, purpose: 'search' }
    })
    const uploadReq = precompiled.requests.at(-1)
    if (!uploadReq) {
      throw new Error('Expected upload request')
    }
    const form = await new Response(uploadReq.bytes, { headers: uploadReq.headers }).formData()
    expect(form.get('purpose')).toBe('search')
    expect(await fileOf(form.get('file')).text()).toBe('hello')
  })

  it('deduplicates shared $defs across operations in the serialized bundle and hydrates shared references', async () => {
    const spec = doc(
      {
        '/a': {
          post: {
            operationId: 'opA',
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Shared' } } }
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { data: { $ref: '#/components/schemas/Shared' } }
                    }
                  }
                }
              }
            }
          }
        },
        '/b': {
          post: {
            operationId: 'opB',
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Shared' } } }
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { data: { $ref: '#/components/schemas/Shared' } }
                    }
                  }
                }
              }
            }
          }
        }
      },
      {
        components: {
          schemas: {
            Shared: {
              type: 'object',
              properties: {
                id: { type: 'string', readOnly: true },
                uniqueMarkerField: { type: 'string', description: 'SHARED_MARKER_ONCE' },
                child: { $ref: '#/components/schemas/Shared' }
              }
            },
            Unused: { type: 'string', description: 'NEVER_INCLUDED' }
          }
        }
      }
    )

    const compiled = precompileOpenApi(spec, { outputSchema: true })
    const serialized = JSON.stringify(compiled)
    // Shared definition appears once in inputDefs and once in outputDefs (not once per operation).
    expect(serialized.split('SHARED_MARKER_ONCE')).toHaveLength(3)
    expect(serialized).not.toContain('NEVER_INCLUDED')
    expect(compiled.operations[0]?.inputSchema.$defs).toBeUndefined()
    expect(compiled.operations[0]?.inputDefs).toEqual(['Shared'])
    expect(compiled.operations[1]?.inputDefs).toEqual(['Shared'])

    // Hydrated tools share exact object references for Shared $defs and match fromOpenApi.
    const factory = createCompiledOpenApi(compiled)
    const source = factory({ baseUrl: BASE_URL })
    const defA = objectOf(objectOf(source.tools[0]?.inputSchema).$defs).Shared
    const defB = objectOf(objectOf(source.tools[1]?.inputSchema).$defs).Shared
    expect(defA).toBe(defB)

    const original = await openApi(spec, { outputSchema: true })
    const { mcp } = await serveCompiled(
      spec,
      { outputSchema: true },
      { fetch: async () => Response.json({ data: { id: '1', uniqueMarkerField: 'hi' } }) }
    )
    expect(await mcp.tools()).toEqual(await original.mcp.tools())
    expect(await mcp.send('opA', { body: { uniqueMarkerField: 'hi' } })).toEqual({
      ...jsonResult({ data: { id: '1', uniqueMarkerField: 'hi' } }),
      structuredContent: { data: { id: '1', uniqueMarkerField: 'hi' } }
    })
  })

  it('supports filter, toolName, annotations, examples, schemaDirection, and runtime serialization', async () => {
    const spec = rawDoc({
      '/items': {
        get: {
          operationId: 'items/list',
          parameters: [
            {
              name: 'filter',
              in: 'query',
              style: 'deepObject',
              explode: true,
              schema: {
                type: 'object',
                examples: [{ nested: { a: '1' } }],
                $comment: 'internal note',
                properties: {
                  nested: { type: 'object', properties: { a: { type: 'string' } } }
                }
              }
            }
          ],
          responses: { '200': { description: 'OK' } }
        },
        post: {
          operationId: 'items/create',
          deprecated: true,
          requestBody: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Broken' } } }
          }
        }
      },
      '/unsupported': {
        query: { operationId: 'queryOp' }
      }
    })

    // Default strips examples/$comment; filter skips deprecated & broken ops, and explicitly excludes query.
    const { mcp, requests } = await serveCompiled(
      spec,
      {
        filter: (op, ep) => !op.deprecated && ep.method !== 'query',
        toolName: byOperationId('_'),
        annotations: (_op, _ep, defaults) => ({ ...defaults, title: 'Custom List' }),
        serialization: { deepObject: 'brackets', encodeDelimiters: false }
      },
      {}
    )

    const tools = await mcp.tools()
    expect(tools.map((t) => t.name)).toEqual(['items_2Flist'])
    expect(tools[0]?.annotations?.title).toBe('Custom List')
    expect(JSON.stringify(tools[0]?.inputSchema)).not.toContain('internal note')
    expect(JSON.stringify(tools[0]?.inputSchema)).not.toContain('examples')

    await mcp.send('items_2Flist', { query: { filter: { nested: { a: '1' } } } })
    expect(requests.at(-1)?.url).toBe(`${BASE_URL}/items?filter[nested][a]=1`)

    // examples: true preserves schema examples.
    const withExamples = precompileOpenApi(spec, {
      filter: (op, ep) => !op.deprecated && ep.method !== 'query',
      examples: true,
      serialization: { deepObject: 'brackets' }
    })
    expect(JSON.stringify(withExamples.operations[0]?.inputSchema)).toContain('examples')

    // customSerialize: true without runtime serialize throws clearly instead of silently mis-serializing.
    const customFactory = createCompiledOpenApi(
      precompileOpenApi(spec, {
        filter: (op, ep) => !op.deprecated && ep.method !== 'query',
        serialization: { customSerialize: true }
      })
    )
    expect(() => customFactory({ baseUrl: BASE_URL })).toThrow(
      'This OpenAPI source was compiled with serialization.customSerialize: true and requires a runtime serialization.serialize function'
    )

    // fromOpenApi supports the same filter option.
    expect(
      fromOpenApi(spec, {
        baseUrl: BASE_URL,
        filter: (op, ep) => !op.deprecated && ep.method !== 'query'
      }).tools.map((t) => t.name)
    ).toEqual(['items.2Flist'])

    // customSerialize: true relaxes shape constraints and works with runtime serialize callback.
    const custom = await serveCompiled(
      spec,
      {
        filter: (op, ep) => !op.deprecated && ep.method !== 'query',
        serialization: { customSerialize: true }
      },
      {
        serialization: {
          serialize: ({ name, value }) => `${name}=${JSON.stringify(value)}`
        }
      }
    )
    await custom.mcp.send('items.2Flist', { query: { filter: { nested: { a: '1' } } } })
    expect(custom.requests.at(-1)?.url).toBe(
      `${BASE_URL}/items?filter={%22nested%22:{%22a%22:%221%22}}`
    )
  })

  it('rejects OpenAPI 3.2 query and additionalOperations unless explicitly excluded by filter', () => {
    const withQuery = rawDoc({
      '/ok': { get: { operationId: 'getOk' } },
      '/search': { query: { operationId: 'querySearch' } }
    })
    const withAdditional = rawDoc({
      '/ok': { get: { operationId: 'getOk' } },
      '/cache': { additionalOperations: { PURGE: { operationId: 'purgeCache' } } }
    })

    // filter: () => true must NOT silently omit unsupported OpenAPI 3.2 operations.
    expect(() => precompileOpenApi(withQuery, { filter: () => true })).toThrow(
      "/search: OpenAPI 3.2 'query' method is not supported"
    )
    expect(() => precompileOpenApi(withAdditional, { filter: () => true })).toThrow(
      "/cache: OpenAPI 3.2 'additionalOperations' is not supported"
    )

    // Explicitly excluding them via method or path succeeds.
    expect(
      precompileOpenApi(withQuery, { filter: (_op, ep) => ep.method !== 'query' }).operations.map(
        (op) => op.name
      )
    ).toEqual(['getOk'])
    expect(
      precompileOpenApi(withAdditional, {
        filter: (_op, ep) => ep.method !== 'purge'
      }).operations.map((op) => op.name)
    ).toEqual(['getOk'])
  })

  it('allows calling the same factory with different baseUrl/fetch and validates baseUrl', () => {
    const spec = doc({ '/ping': { get: { operationId: 'ping' } } })
    const factory = createCompiledOpenApi(precompileOpenApi(spec))

    const prod = factory({ baseUrl: 'https://prod.example.test' })
    const staging = factory({ baseUrl: 'https://staging.example.test' })
    expect(prod.tools).toHaveLength(1)
    expect(staging.tools).toHaveLength(1)
    expect(() => factory({ baseUrl: '/relative' })).toThrow('is not an absolute URL')

    // Non-mutating check on Swagger 2.0 object input.
    const swagger = {
      swagger: '2.0',
      info: { title: 'S', version: '1' },
      paths: {
        '/ping': { get: { operationId: 'ping', responses: { '200': { description: 'OK' } } } }
      }
    }
    const before = structuredClone(swagger)
    const pre = precompileOpenApi(swagger)
    expect(swagger).toEqual(before)
    expect(fromOpenApi(swagger, { baseUrl: BASE_URL }).tools.map((t) => t.name)).toEqual(
      pre.operations.map((op) => op.name)
    )
  })
})
