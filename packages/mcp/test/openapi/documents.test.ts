import type { Document as Document31 } from '@scalar/openapi-types/3.1'
import { describe, expect, it } from 'vitest'
import { fromOpenApi } from '../../src/openapi/index.js'
import type { OpenApiOptions, OpenApiSource } from '../../src/openapi/index.js'
import type { JsonObject } from '../../src/openapi/document.js'
import {
  BASE_URL,
  PROTOCOL_ERAS,
  INVALID_TOOL_ARGS,
  base64,
  doc,
  errorOf,
  fileOf,
  fixture,
  jsonResult,
  objectOf,
  openApi,
  rawDoc
} from './harness.js'
import type { OpenApiDocument } from './harness.js'

const STATUS_DOC = doc(
  {
    '/status': {
      get: {
        operationId: 'getStatus',
        responses: {
          '200': {
            description: 'OK',
            content: { 'application/json': { schema: { type: 'object' } } }
          }
        }
      }
    }
  },
  { servers: [{ url: 'https://ignored.example/v9' }] }
)

const TICKET_YAML = `
openapi: 3.1.0
info: { title: Mini, version: '1.0' }
paths:
  /tickets:
    post:
      operationId: tickets/create
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [title]
              properties:
                title: { type: string }
      responses:
        '201': { description: Created }
`

const TICKET_OBJ: Document31 = {
  openapi: '3.1.0',
  info: { title: 'Mini', version: '1.0' },
  paths: {
    '/tickets': {
      post: {
        operationId: 'tickets/create',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['title'],
                properties: { title: { type: 'string' } }
              }
            }
          }
        },
        responses: { '201': { description: 'Created' } }
      }
    }
  }
}

describe('document formats and versions', () => {
  it.each(PROTOCOL_ERAS)('serve to a %s client', async (era) => {
    const { mcp, lastRequest } = await openApi(STATUS_DOC, {
      era,
      respond: () => Response.json({ status: 'ok' })
    })
    expect(await mcp.send('getStatus')).toEqual(jsonResult({ status: 'ok' }))
    expect(lastRequest().url).toBe(`${BASE_URL}/status`)
  })

  it('accept YAML text, JSON text, or a parsed object and produce identical tools', async () => {
    const { mcp: fromYaml } = await openApi(TICKET_YAML)
    const listed = await fromYaml.tools()
    for (const input of [
      JSON.stringify(TICKET_OBJ),
      JSON.stringify(TICKET_OBJ, null, 2),
      structuredClone(TICKET_OBJ)
    ]) {
      const { mcp, lastRequest } = await openApi(input)
      expect(await mcp.tools()).toEqual(listed)
      await mcp.send('tickets.2Fcreate', { body: { title: 'Crash on start' } })
      expect(lastRequest().method).toBe('POST')
      expect(lastRequest().path).toBe('/tickets')
      expect(lastRequest().json()).toEqual({ title: 'Crash on start' })
    }
  })

  it.each([
    ['Swagger 2.0', 'acme.swagger.yaml'],
    ['OpenAPI 3.0', 'acme.openapi-3.0.yaml']
  ] as const)('upgrade %s documents and send expected requests', async (_version, name) => {
    const { mcp, requests, lastRequest, clear } = await openApi(fixture(name))

    // Nullable field (x-nullable in Swagger 2.0, nullable in 3.0) + readOnly stripped.
    await mcp.send('tickets.2Fcreate', {
      path: { workspace: 'acme', project: 'rocket' },
      body: { title: 'Bug', body: null }
    })
    expect(lastRequest().method).toBe('POST')
    expect(lastRequest().path).toBe('/workspaces/acme/projects/rocket/tickets')
    expect(lastRequest().headers.get('accept')).toBe('application/vnd.acme+json')
    expect(lastRequest().json()).toEqual({ title: 'Bug', body: null })

    // Swagger csv collectionFormat / 3.0 form explode:false serializes comma-separated.
    await mcp.send('tickets.2Flist', {
      path: { workspace: 'acme', project: 'rocket' },
      query: { labels: ['feature', 'good first issue'], per_page: 10 }
    })
    expect(lastRequest().query).toBe('labels=feature,good%20first%20issue&per_page=10')

    // Exclusive/inclusive minimum bound is enforced before any request is sent.
    clear()
    expect(
      errorOf(
        await mcp.call('tickets.2Flist', {
          path: { workspace: 'acme', project: 'rocket' },
          query: { per_page: 0 }
        })
      )
    ).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)

    // File upload in multipart/form-data (Swagger type:file / 3.0 format:binary).
    await mcp.send('createUpload', { body: { file: { data: base64('data') }, purpose: 'search' } })
    const form = await lastRequest().formData()
    expect(form.get('purpose')).toBe('search')
    const file = fileOf(form.get('file'))
    expect(await file.text()).toBe('data')
  })

  it('upgrade Swagger 2.0 formData parameters to a URL-encoded form body', async () => {
    const { mcp, lastRequest } = await openApi(fixture('acme.swagger.yaml'))
    await mcp.send('SendSms', {
      path: { SenderId: 'SN0123abcd' },
      body: {
        Recipient: '+1555',
        AttachmentUrl: ['https://a.example/1', 'https://a.example/2']
      }
    })
    expect(lastRequest().headers.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(lastRequest().text).toBe(
      'Recipient=%2B1555&AttachmentUrl=https%3A%2F%2Fa.example%2F1&AttachmentUrl=https%3A%2F%2Fa.example%2F2'
    )
  })
})

describe('baseUrl', () => {
  it('joins baseUrl to each path, ignoring servers and trailing slashes', async () => {
    for (const baseUrl of [BASE_URL, `${BASE_URL}/`, `${BASE_URL}///`]) {
      const { mcp, lastRequest } = await openApi(STATUS_DOC, { baseUrl })
      await mcp.send('getStatus')
      expect(lastRequest().url).toBe(`${BASE_URL}/status`)
    }
  })

  it('rejects non-absolute URLs and surrounding whitespace', () => {
    for (const baseUrl of ['/v1', 'api.example.test', '', ' https://api.example.test/v1 ']) {
      expect(serving(STATUS_DOC, { baseUrl })).toThrow(
        `The baseUrl ${JSON.stringify(baseUrl)} is not an absolute URL`
      )
    }
  })

  it('rejects non-http(s) URLs and baseUrls carrying a query or fragment', () => {
    for (const baseUrl of [
      'ftp://api.example.test/v1',
      'https://api.example.test/v1?x=1',
      'https://api.example.test/v1?',
      'https://api.example.test/v1#frag',
      'https://api.example.test/v1#'
    ]) {
      expect(serving(STATUS_DOC, { baseUrl })).toThrow(
        `The baseUrl ${JSON.stringify(baseUrl)} must be an http(s) URL without a query or fragment`
      )
    }
  })
})

describe('invalid documents', () => {
  it('refuse inputs that are not OpenAPI documents or use unsupported versions', () => {
    expect(serving('not json or yaml')).toThrow(
      'Not an OpenAPI document: expected a JSON or YAML object'
    )
    expect(serving('[1, 2]')).toThrow('Not an OpenAPI document: expected a JSON or YAML object')
    for (const invalid of [
      { asyncapi: '3.0.0', info: { title: 't', version: '1' } },
      { openapi: '4.0.0', info: { title: 't', version: '1' }, paths: {} },
      { openapi: 'bogus', info: { title: 't', version: '1' }, paths: {} },
      { openapi: '', info: { title: 't', version: '1' }, paths: {} }
    ]) {
      expect(serving(invalid)).toThrow(
        'Not an OpenAPI document: no supported `openapi` or `swagger` version'
      )
    }
  })

  it.each<[string, string | OpenApiDocument, string]>([
    [
      'a missing local reference',
      doc({
        '/items': {
          get: { operationId: 'list', parameters: [{ $ref: '#/components/parameters/missing' }] }
        }
      }),
      "Can't resolve reference: #/components/parameters/missing"
    ],
    [
      'an external reference',
      doc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: { 'application/json': { schema: { $ref: './models.yaml#/Item' } } }
            }
          }
        }
      }),
      "Can't resolve external reference: ./models.yaml"
    ],
    [
      'a non-pointer fragment reference (anchor)',
      doc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#itemAnchor' } } }
            }
          }
        }
      }),
      "Can't resolve reference: #itemAnchor"
    ],
    [
      'a malformed percent-encoded pointer',
      doc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/%ZZ' } } }
            }
          }
        }
      }),
      "Can't resolve reference: #/components/schemas/%ZZ"
    ],
    [
      'a reference cycle',
      doc(
        {
          '/items': {
            get: { operationId: 'list', parameters: [{ $ref: '#/components/parameters/a' }] }
          }
        },
        {
          components: {
            parameters: {
              a: { $ref: '#/components/parameters/b' },
              b: { $ref: '#/components/parameters/a' }
            }
          }
        }
      ),
      'Reference cycle at #/components/parameters/a'
    ],
    [
      'deepObject with explode false',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              { name: 'filter', in: 'query', style: 'deepObject', explode: false, schema: {} }
            ]
          }
        }
      }),
      "GET /items: the query parameter filter has style deepObject with explode false, which OpenAPI doesn't define"
    ],
    [
      'spaceDelimited with explode true',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              { name: 'ids', in: 'query', style: 'spaceDelimited', explode: true, schema: {} }
            ]
          }
        }
      }),
      "GET /items: the query parameter ids has style spaceDelimited with explode true, which OpenAPI doesn't define"
    ],
    [
      'pipeDelimited with explode true',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              { name: 'ids', in: 'query', style: 'pipeDelimited', explode: true, schema: {} }
            ]
          }
        }
      }),
      "GET /items: the query parameter ids has style pipeDelimited with explode true, which OpenAPI doesn't define"
    ],
    [
      'a style unsupported by the parameter location',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [{ name: 'X-Version', in: 'header', style: 'form', schema: {} }]
          }
        }
      }),
      "GET /items: the header parameter X-Version has style form, which OpenAPI doesn't define for header parameters"
    ],
    [
      'a form encoding style unsupported for forms',
      rawDoc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: { type: 'object' },
                  encoding: { address: { style: 'matrix' } }
                }
              }
            }
          }
        }
      }),
      "POST /items: the form property address has style matrix, which OpenAPI doesn't define for forms"
    ],
    [
      'an operation without an operationId',
      doc({ '/items': { get: { responses: { '200': { description: 'OK' } } } } }),
      "GET /items can't be named: it has no operationId"
    ],
    [
      'two operations with the same operationId',
      doc({
        '/a': { get: { operationId: 'dup' } },
        '/b': { get: { operationId: 'dup' } }
      }),
      'GET /a and GET /b are both named dup'
    ],
    [
      'an escaped operationId longer than 128 characters',
      doc({ '/items': { get: { operationId: `items/${'x'.repeat(122)}` } } }),
      `GET /items is named "items.2F${'x'.repeat(122)}", but a tool name is 1 to 128 of A-Z a-z 0-9 _ - .`
    ]
  ])('refuse %s', (_label, document, message) => {
    expect(serving(document)).toThrow(message)
  })

  it('refuse invalid, duplicate, or throwing custom toolName results', () => {
    const twoOps = doc({
      '/items': {
        get: { operationId: 'items/get' },
        delete: { operationId: 'items/delete' }
      }
    })
    expect(serving(twoOps, { toolName: () => 'has space' })).toThrow(
      'GET /items is named "has space", but a tool name is 1 to 128 of A-Z a-z 0-9 _ - .'
    )
    expect(serving(twoOps, { toolName: () => 'same' })).toThrow(
      'GET /items and DELETE /items are both named same'
    )
    expect(
      serving(twoOps, {
        toolName: (op) => {
          throw new Error(`no name for ${String(op.operationId)}`)
        }
      })
    ).toThrow("GET /items can't be named: no name for items/get")
  })

  it('ignore broken output schema references until outputSchema is enabled', async () => {
    const brokenOutput = doc({
      '/items': {
        get: {
          operationId: 'listItems',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Missing' } }
              }
            }
          }
        }
      }
    })
    const { mcp } = await openApi(brokenOutput, {
      respond: () => Response.json({ items: [1] })
    })
    expect(await mcp.send('listItems')).toEqual(jsonResult({ items: [1] }))
    expect(serving(brokenOutput, { outputSchema: true })).toThrow(
      "Can't resolve reference: #/components/schemas/Missing"
    )
  })

  it('preserves Reference Object description overrides and non-conflicting Path Item $ref siblings', async () => {
    const spec = doc(
      {
        '/items/{id}': {
          $ref: '#/components/pathItems/Item',
          delete: { operationId: 'deleteItem' }
        }
      },
      {
        components: {
          pathItems: {
            Item: {
              parameters: [
                {
                  $ref: '#/components/parameters/itemId',
                  description: 'Overridden item ID description.'
                }
              ],
              get: { operationId: 'getItem' }
            }
          },
          parameters: {
            itemId: {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Original item ID description.',
              schema: { type: 'string' }
            }
          }
        }
      }
    )
    const { mcp } = await openApi(spec)
    expect((await mcp.tools()).map((t) => t.name)).toEqual(['getItem', 'deleteItem'])
    const pathProps = objectOf(
      objectOf((await mcp.tool('getItem')).inputSchema.properties?.path).properties
    )
    expect(objectOf(pathProps.id).description).toBe('Overridden item ID description.')
  })

  it.each<[string, string | OpenApiDocument, string | RegExp]>([
    [
      'OpenAPI 3.2 query method',
      rawDoc({ '/search': { query: { operationId: 'search' } } }),
      "OpenAPI 3.2 'query' method is not supported"
    ],
    [
      'OpenAPI 3.2 additionalOperations',
      rawDoc({ '/items': { additionalOperations: { PURGE: { operationId: 'purge' } } } }),
      "OpenAPI 3.2 'additionalOperations' is not supported"
    ],
    [
      'OpenAPI 3.2 querystring parameter',
      rawDoc({
        '/search': {
          get: {
            operationId: 'search',
            parameters: [{ name: 'raw', in: 'querystring', content: { 'text/plain': {} } }]
          }
        }
      }),
      "OpenAPI 3.2 location 'querystring', which is not supported"
    ],
    [
      'OpenAPI 3.2 itemSchema on media type',
      rawDoc({
        '/stream': {
          post: {
            operationId: 'stream',
            requestBody: { content: { 'application/jsonl': { itemSchema: { type: 'object' } } } }
          }
        }
      }),
      "OpenAPI 3.2 'itemSchema', which is not supported"
    ],
    [
      'a path without a leading slash',
      rawDoc({ items: { get: { operationId: 'list' } } }),
      'OpenAPI paths must start with'
    ],
    [
      'a path template parameter without a matching parameter definition',
      doc({ '/items/{id}': { get: { operationId: 'getItem' } } }),
      "path template parameter '{id}' has no matching 'path' parameter definition"
    ],
    [
      'a path parameter absent from the path template',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]
          }
        }
      }),
      "path parameter 'id' does not appear in path template '/items'"
    ],
    [
      'a path parameter without required: true',
      rawDoc({
        '/items/{id}': {
          get: {
            operationId: 'getItem',
            parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }]
          }
        }
      }),
      "path parameter 'id' must set required: true"
    ],
    [
      'an invalid parameter location (stray Swagger in: body)',
      rawDoc({
        '/items': {
          post: {
            operationId: 'create',
            parameters: [{ name: 'legacy', in: 'body', schema: { type: 'string' } }]
          }
        }
      }),
      "parameter 'legacy' has invalid location 'body'"
    ],
    [
      'a parameter with neither schema nor content',
      rawDoc({
        '/items': {
          get: { operationId: 'list', parameters: [{ name: 'q', in: 'query' }] }
        }
      }),
      "query parameter 'q' must define either 'schema' or 'content'"
    ],
    [
      'a parameter with both schema and content',
      rawDoc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              {
                name: 'q',
                in: 'query',
                schema: { type: 'string' },
                content: { 'application/json': { schema: { type: 'object' } } }
              }
            ]
          }
        }
      }),
      "query parameter 'q' must define either 'schema' or 'content', not both"
    ],
    [
      'a parameter content map with multiple media types',
      rawDoc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              {
                name: 'q',
                in: 'query',
                content: {
                  'application/json': { schema: { type: 'object' } },
                  'text/plain': { schema: { type: 'string' } }
                }
              }
            ]
          }
        }
      }),
      'content map must contain exactly one media type'
    ],
    [
      'a content parameter with style/explode/allowReserved',
      rawDoc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              {
                name: 'q',
                in: 'query',
                style: 'form',
                content: { 'application/json': { schema: { type: 'object' } } }
              }
            ]
          }
        }
      }),
      "uses 'content' and must not set style, explode, or allowReserved"
    ],
    [
      'duplicate headers differing only by case in the same parameter list',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
              { name: 'x-trace', in: 'header', schema: { type: 'string' } }
            ]
          }
        }
      }),
      "duplicate header parameter 'x-trace'"
    ],
    [
      'both a Cookie header parameter and cookie parameters',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              { name: 'Cookie', in: 'header', schema: { type: 'string' } },
              { name: 'sid', in: 'cookie', schema: { type: 'string' } }
            ]
          }
        }
      }),
      "cannot define both a 'Cookie' header parameter and 'cookie' parameters"
    ],
    [
      'a GET operation with a requestBody',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }
          }
        }
      }),
      'GET operations cannot have a requestBody'
    ],
    [
      'a Path Item $ref with a conflicting sibling field',
      rawDoc(
        {
          '/items': {
            $ref: '#/components/pathItems/Items',
            get: { operationId: 'overrideGet' }
          }
        },
        {
          components: {
            pathItems: { Items: { get: { operationId: 'baseGet' } } }
          }
        }
      ),
      "conflicting sibling field 'get'"
    ],
    [
      'an RFC 6901 array index with a leading zero',
      rawDoc(
        {
          '/items': {
            post: {
              operationId: 'create',
              requestBody: {
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/T/prefixItems/00' } }
                }
              }
            }
          }
        },
        { components: { schemas: { T: { type: 'array', prefixItems: [{ type: 'string' }] } } } }
      ),
      "Can't resolve reference: #/components/schemas/T/prefixItems/00"
    ],
    [
      'unsupported JSON Schema $id/$anchor/$dynamicRef/nullable keywords',
      rawDoc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: { 'application/json': { schema: { type: 'string', nullable: true } } }
            }
          }
        }
      }),
      "Unsupported OpenAPI 3.0 keyword 'nullable'"
    ],
    [
      'JSON Schema $dynamicRef',
      rawDoc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: { 'application/json': { schema: { $dynamicRef: '#meta' } } }
            }
          }
        }
      }),
      "Unsupported JSON Schema keyword '$dynamicRef'"
    ],
    [
      'an empty JSON Schema enum array',
      rawDoc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: { 'application/json': { schema: { type: 'string', enum: [] } } }
            }
          }
        }
      }),
      "Invalid JSON Schema: 'enum' must contain at least one value"
    ],
    [
      'a regex pattern invalid under the Unicode (u) flag',
      doc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'string', pattern: String.raw`^[a-z\:]+$` }
                }
              }
            }
          }
        }
      }),
      /Invalid JSON Schema regex pattern/
    ],
    [
      'conflicting required and readOnly across allOf branches',
      doc(
        {
          '/items': {
            post: {
              operationId: 'create',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      allOf: [
                        { $ref: '#/components/schemas/WithReadOnlyId' },
                        { $ref: '#/components/schemas/RequiresId' }
                      ]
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
              WithReadOnlyId: {
                type: 'object',
                properties: { id: { type: 'string', readOnly: true } }
              },
              RequiresId: { type: 'object', required: ['id'] }
            }
          }
        }
      ),
      "Conflicting 'required' and 'readOnly' for property 'id' across allOf branches"
    ],
    [
      'multipart/mixed request bodies',
      doc({
        '/batch': {
          post: {
            operationId: 'batch',
            requestBody: { content: { 'multipart/mixed': { schema: { type: 'object' } } } }
          }
        }
      }),
      "media type 'multipart/mixed' is not supported"
    ],
    [
      'multipart encoding with per-part headers',
      doc({
        '/upload': {
          post: {
            operationId: 'upload',
            requestBody: {
              content: {
                'multipart/form-data': {
                  schema: { type: 'object', properties: { file: { type: 'string' } } },
                  encoding: {
                    file: { headers: { 'X-Checksum': { schema: { type: 'string' } } } }
                  }
                }
              }
            }
          }
        }
      }),
      "declares 'headers', which Fetch FormData cannot send"
    ],
    [
      'form encoding combining contentType and style',
      rawDoc({
        '/form': {
          post: {
            operationId: 'submit',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: { type: 'object' },
                  encoding: { a: { contentType: 'application/json', style: 'form' } }
                }
              }
            }
          }
        }
      }),
      "cannot set both 'contentType' and style/explode/allowReserved"
    ],
    [
      'a non-object URL-encoded form body schema',
      doc({
        '/form': {
          post: {
            operationId: 'submit',
            requestBody: {
              content: { 'application/x-www-form-urlencoded': { schema: { type: 'string' } } }
            }
          }
        }
      }),
      'application/x-www-form-urlencoded request body schema must accept an object'
    ],
    [
      'an unsupported content parameter media type',
      doc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [
              {
                name: 'blob',
                in: 'query',
                content: { 'application/octet-stream': { schema: {} } }
              }
            ]
          }
        }
      }),
      "uses unsupported content media type 'application/octet-stream'"
    ],
    [
      'a path containing a query string',
      rawDoc({ '/items?active=true': { get: { operationId: 'list' } } }),
      'OpenAPI paths must not contain a query string or fragment'
    ],
    [
      'a path containing a fragment',
      rawDoc({ '/items#top': { get: { operationId: 'list' } } }),
      'OpenAPI paths must not contain a query string or fragment'
    ],
    [
      'a parameter with empty or non-string style',
      rawDoc({
        '/items': {
          get: {
            operationId: 'list',
            parameters: [{ name: 'q', in: 'query', style: '', schema: { type: 'string' } }]
          }
        }
      }),
      'has invalid style ""'
    ],
    [
      'an invalid regex key in patternProperties',
      doc({
        '/items': {
          post: {
            operationId: 'create',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', patternProperties: { '[unclosed': { type: 'string' } } }
                }
              }
            }
          }
        }
      }),
      'Invalid JSON Schema patternProperties regex'
    ],
    [
      'a text/plain body whose primitive union excludes strings',
      doc({
        '/note': {
          post: {
            operationId: 'note',
            requestBody: {
              content: {
                'text/plain': {
                  schema: { oneOf: [{ type: 'number' }, { type: 'boolean' }] }
                }
              }
            }
          }
        }
      }),
      'text/plain request body schema does not accept a string'
    ]
  ])('strictly refuse %s', (_label, document, message) => {
    expect(serving(document)).toThrow(message)
  })

  it('refuses non-string toolName returns and empty selectRequestBody mediaType', () => {
    expect(
      // @ts-expect-error -- Verifies JS callers returning a non-string tool name.
      serving(STATUS_DOC, { toolName: () => undefined })
    ).toThrow('a tool name is 1 to 128 of A-Z a-z 0-9 _ - .')
    const bodyDoc = doc({
      '/items': {
        post: {
          operationId: 'create',
          requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }
        }
      }
    })
    expect(serving(bodyDoc, { selectRequestBody: () => ({ mediaType: '', schema: {} }) })).toThrow(
      'invalid request body media type ""'
    )
  })
})

function serving(
  document: string | OpenApiDocument | JsonObject,
  options: Partial<OpenApiOptions> = {}
): () => OpenApiSource {
  return () => fromOpenApi(document, { baseUrl: BASE_URL, ...options })
}
