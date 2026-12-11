import { describe, expect, it } from 'vitest'
import {
  BASE_URL,
  NO_CONTENT_RESULT,
  base64,
  doc,
  errorOf,
  jsonResult,
  objectOf,
  openApi
} from './harness.js'

const CALL_DOC = doc({
  '/item': {
    get: {
      operationId: 'getItem',
      responses: { '200': { description: 'OK' } }
    },
    delete: {
      operationId: 'deleteItem',
      responses: { '204': { description: 'Deleted' } }
    },
    head: {
      operationId: 'headItem',
      responses: { '200': { description: 'OK' } }
    }
  }
})

describe('successful responses', () => {
  it('preserves raw JSON text (including int64 precision) for JSON media types and fails explicitly on malformed JSON', async () => {
    const raw = '{ "id": 9007199254740993,  "name": "rocket" }'
    const { mcp } = await openApi(CALL_DOC, {
      respond: () =>
        new Response(raw, {
          headers: { 'content-type': 'application/vnd.acme+json; charset=utf-8' }
        })
    })
    expect(await mcp.send('getItem')).toEqual({ content: [{ type: 'text', text: raw }] })

    const { mcp: invalidJson } = await openApi(CALL_DOC, {
      respond: () =>
        new Response('not actually json', { headers: { 'content-type': 'application/json' } })
    })
    expect(errorOf(await invalidJson.call('getItem'))).toMatch(
      /^Invalid JSON in application\/json response:/
    )
  })

  it('decodes text media types using their declared charset and treats binary or untyped payloads strictly as binary', async () => {
    const { mcp: csvMcp } = await openApi(CALL_DOC, {
      respond: () =>
        new Response('id,email\n1,a@example.com\n', { headers: { 'content-type': 'text/csv' } })
    })
    expect(await csvMcp.send('getItem')).toEqual({
      content: [{ type: 'text', text: 'id,email\n1,a@example.com\n' }]
    })

    // Non-UTF-8 charset (ISO-8859-1 `café` = 63 61 66 e9) is decoded using its charset.
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9])
    const { mcp: latinMcp } = await openApi(CALL_DOC, {
      respond: () =>
        new Response(latin1, { headers: { 'content-type': 'text/plain; charset=iso-8859-1' } })
    })
    expect(await latinMcp.send('getItem')).toEqual({
      content: [{ type: 'text', text: 'café' }]
    })

    // Invalid UTF-8 bytes in a UTF-8 text response fail explicitly.
    const { mcp: badUtf8 } = await openApi(CALL_DOC, {
      respond: () => new Response(latin1, { headers: { 'content-type': 'text/plain' } })
    })
    expect(errorOf(await badUtf8.call('getItem'))).toBe(
      'Invalid utf-8 byte sequence in text/plain response'
    )

    // application/octet-stream and missing Content-Type remain binary even when bytes are valid UTF-8.
    const asciiBytes = new TextEncoder().encode('{"note": "café"}')
    for (const contentType of ['application/octet-stream', undefined] as const) {
      const { mcp } = await openApi(CALL_DOC, {
        respond: () =>
          new Response(asciiBytes, {
            headers: contentType ? { 'content-type': contentType } : {}
          })
      })
      expect(await mcp.send('getItem')).toEqual({
        content: [
          {
            type: 'resource',
            resource: {
              uri: `${BASE_URL}/item`,
              mimeType: 'application/octet-stream',
              blob: base64(asciiBytes)
            }
          }
        ]
      })
    }
  })

  it('returns non-UTF-8 image and audio bytes as image and audio content blocks', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff])
    const mp3 = new Uint8Array([0xff, 0xfb, 0x01, 0x02])

    const { mcp: imgMcp } = await openApi(CALL_DOC, {
      respond: () => new Response(png, { headers: { 'content-type': 'image/png' } })
    })
    expect(await imgMcp.send('getItem')).toEqual({
      content: [{ type: 'image', data: base64(png), mimeType: 'image/png' }]
    })

    const { mcp: audioMcp } = await openApi(CALL_DOC, {
      respond: () => new Response(mp3, { headers: { 'content-type': 'audio/mpeg' } })
    })
    expect(await audioMcp.send('getItem')).toEqual({
      content: [{ type: 'audio', data: base64(mp3), mimeType: 'audio/mpeg' }]
    })
  })

  it('returns other binary bodies whole as embedded resources, including large chunked payloads', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xe2, 0xe3, 0xcf, 0xd3])
    const large = new Uint8Array(200_000).map((_, i) => (i === 0 ? 0xff : (i * 7) % 256))

    for (const [bytes, mimeType] of [
      [pdf, 'application/pdf'],
      [large, 'application/octet-stream']
    ] as const) {
      const { mcp } = await openApi(CALL_DOC, {
        respond: () => new Response(bytes, { headers: { 'content-type': mimeType } })
      })
      expect(await mcp.send('getItem')).toEqual({
        content: [
          {
            type: 'resource',
            resource: { uri: `${BASE_URL}/item`, mimeType, blob: base64(bytes) }
          }
        ]
      })
    }
  })

  it('reports the HTTP status line when the response body is empty', async () => {
    const { mcp } = await openApi(CALL_DOC, {
      respond: (req) =>
        req.method === 'DELETE'
          ? new Response(null, { status: 204, statusText: 'No Content' })
          : new Response(null, { status: 200, statusText: 'OK' })
    })
    expect(await mcp.send('deleteItem')).toEqual(NO_CONTENT_RESULT)
    expect(await mcp.send('headItem')).toEqual({
      content: [{ type: 'text', text: 'HTTP 200 OK' }]
    })
  })
})

describe('error responses', () => {
  it('returns status and body text, omits trailing blank lines on empty body, and summarizes binary errors', async () => {
    const { mcp: jsonErr } = await openApi(CALL_DOC, {
      respond: () =>
        Response.json(
          { title: 'Not Found', detail: 'no such item' },
          {
            status: 404,
            statusText: 'Not Found',
            headers: { 'content-type': 'application/problem+json' }
          }
        )
    })
    expect(await jsonErr.call('getItem')).toEqual({
      content: [
        {
          type: 'text',
          text: 'HTTP 404 Not Found\n\n{"title":"Not Found","detail":"no such item"}'
        }
      ],
      isError: true
    })

    const { mcp: emptyErr } = await openApi(CALL_DOC, {
      respond: () => new Response(null, { status: 403, statusText: 'Forbidden' })
    })
    expect(await emptyErr.call('getItem')).toEqual({
      content: [{ type: 'text', text: 'HTTP 403 Forbidden' }],
      isError: true
    })

    const { mcp: binErr } = await openApi(CALL_DOC, {
      respond: () =>
        new Response(new Uint8Array([0xff, 0xfe]), {
          status: 500,
          statusText: 'Internal Server Error',
          headers: { 'content-type': 'image/png' }
        })
    })
    expect(await binErr.call('getItem')).toEqual({
      content: [{ type: 'text', text: 'HTTP 500 Internal Server Error\n\n[2 bytes of image/png]' }],
      isError: true
    })

    const { mcp: redirectErr } = await openApi(CALL_DOC, {
      respond: () =>
        new Response(null, {
          status: 302,
          statusText: 'Found',
          headers: { location: 'https://downloads.example.test/archive.zip' }
        })
    })
    expect(await redirectErr.call('getItem')).toEqual({
      content: [
        {
          type: 'text',
          text: 'HTTP 302 Found\n\nLocation: https://downloads.example.test/archive.zip'
        }
      ],
      isError: true
    })
  })
})

describe('output schemas and structuredContent', () => {
  const SCHEMA_DOC = doc(
    {
      '/project': {
        get: {
          operationId: 'getProject',
          responses: {
            '200': {
              description: 'Project',
              content: {
                'application/vnd.acme+json': {
                  schema: { $ref: '#/components/schemas/ProjectAlias', description: 'The project' }
                }
              }
            }
          }
        }
      },
      '/nodes': {
        get: {
          operationId: 'listNodes',
          responses: {
            '200': {
              description: 'Nodes',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/NodeList' } }
              }
            }
          }
        }
      },
      '/users': {
        post: {
          operationId: 'createUser',
          responses: {
            '201': {
              description: 'Created',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/User' } }
              }
            }
          }
        }
      },
      '/multi-ok': {
        post: {
          operationId: 'multiOk',
          responses: {
            '200': {
              description: 'Done',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['result'],
                    properties: { result: { type: 'string' } }
                  }
                }
              }
            },
            '202': {
              description: 'Queued',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['jobId'],
                    properties: { jobId: { type: 'string' } }
                  }
                }
              }
            }
          }
        }
      },
      '/maybe-empty': {
        post: {
          operationId: 'maybeEmpty',
          responses: {
            '200': {
              description: 'Body',
              content: { 'application/json': { schema: { type: 'object' } } }
            },
            '204': { description: 'No content' }
          }
        }
      },
      '/mixed-media': {
        get: {
          operationId: 'mixedMedia',
          responses: {
            '200': {
              description: 'JSON or CSV',
              content: {
                'application/json': { schema: { type: 'object' } },
                'text/csv': { schema: { type: 'string' } }
              }
            }
          }
        }
      },
      '/array': {
        get: {
          operationId: 'listArray',
          responses: {
            '200': {
              description: 'Array',
              content: {
                'application/json': { schema: { type: 'array', items: { type: 'string' } } }
              }
            }
          }
        }
      },
      '/csv': {
        get: {
          operationId: 'exportCsv',
          responses: {
            '200': { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }
          }
        }
      }
    },
    {
      components: {
        schemas: {
          ProjectAlias: { $ref: '#/components/schemas/Project' },
          Project: {
            type: 'object',
            required: ['id', 'name'],
            properties: {
              id: { type: 'integer' },
              name: { type: 'string' },
              forked_from: { $ref: '#/components/schemas/Project' }
            }
          },
          NodeList: {
            type: 'object',
            required: ['items'],
            properties: {
              items: { type: 'array', items: { $ref: '#/components/schemas/Node' } }
            }
          },
          Node: {
            type: 'object',
            properties: { name: { type: 'string' } }
          },
          User: {
            type: 'object',
            required: ['login', 'password', 'secret'],
            properties: {
              id: { type: 'integer', readOnly: true },
              login: { type: 'string' },
              password: { type: 'string', writeOnly: true },
              secret: { $ref: '#/components/schemas/Secret' }
            }
          },
          Secret: { type: 'string', writeOnly: true }
        }
      }
    }
  )

  it('is omitted by default', async () => {
    const { mcp } = await openApi(SCHEMA_DOC, {
      respond: () => Response.json({ id: 1, name: 'rocket' })
    })
    expect((await mcp.tools()).some((t) => t.outputSchema)).toBe(false)
    expect((await mcp.send('getProject')).structuredContent).toBeUndefined()
  })

  it('inlines chained and recursive root $refs with siblings, drops unused root defs, and returns structuredContent', async () => {
    const project = { id: 1, name: 'rocket', forked_from: { id: 2, name: 'engine' } }
    const { mcp } = await openApi(SCHEMA_DOC, {
      outputSchema: true,
      respond: (req) =>
        req.path === '/project'
          ? Response.json(project, { headers: { 'content-type': 'application/vnd.acme+json' } })
          : Response.json({ items: [{ name: 'n1' }] })
    })

    // Chained $ref (ProjectAlias -> Project) with sibling description, recursive $defs keeps Project only.
    const projectTool = await mcp.tool('getProject')
    expect(projectTool.outputSchema).toMatchObject({
      type: 'object',
      description: 'The project',
      required: ['id', 'name'],
      properties: { forked_from: { $ref: '#/$defs/Project' } }
    })
    expect(Object.keys(objectOf(projectTool.outputSchema?.$defs))).toEqual(['Project'])
    expect(await mcp.send('getProject')).toEqual({
      ...jsonResult(project),
      structuredContent: project
    })

    // Non-recursive root $ref (NodeList) is inlined and NOT duplicated into $defs.
    const nodesTool = await mcp.tool('listNodes')
    expect(Object.keys(objectOf(nodesTool.outputSchema?.$defs))).toEqual(['Node'])
    expect(await mcp.send('listNodes')).toEqual({
      ...jsonResult({ items: [{ name: 'n1' }] }),
      structuredContent: { items: [{ name: 'n1' }] }
    })
  })

  it('strips writeOnly properties (direct and via $ref) from output schemas', async () => {
    const { mcp } = await openApi(SCHEMA_DOC, {
      outputSchema: true,
      respond: () => Response.json({ id: 1, login: 'ada' }, { status: 201 })
    })
    const { outputSchema } = await mcp.tool('createUser')
    expect(outputSchema).toMatchObject({ type: 'object', required: ['login'] })
    expect(Object.keys(outputSchema?.properties ?? {})).toEqual(['id', 'login'])
    expect((await mcp.send('createUser')).structuredContent).toEqual({ id: 1, login: 'ada' })
  })

  it('combines multiple distinct 2xx JSON object schemas with anyOf and accepts both responses', async () => {
    let toggle = false
    const { mcp } = await openApi(SCHEMA_DOC, {
      outputSchema: true,
      respond: () => {
        toggle = !toggle
        return toggle
          ? Response.json({ result: 'done' }, { status: 200 })
          : Response.json({ jobId: 'j-1' }, { status: 202 })
      }
    })
    expect((await mcp.tool('multiOk')).outputSchema).toMatchObject({
      type: 'object',
      anyOf: [
        { type: 'object', required: ['result'] },
        { type: 'object', required: ['jobId'] }
      ]
    })
    expect((await mcp.send('multiOk')).structuredContent).toEqual({ result: 'done' })
    expect((await mcp.send('multiOk')).structuredContent).toEqual({ jobId: 'j-1' })
  })

  it('omits outputSchema when any 2xx response can be non-object, empty, or non-JSON', async () => {
    const { mcp } = await openApi(SCHEMA_DOC, { outputSchema: true })
    for (const name of ['maybeEmpty', 'mixedMedia', 'listArray', 'exportCsv']) {
      expect((await mcp.tool(name)).outputSchema, name).toBeUndefined()
    }
  })

  it('never returns structuredContent on error responses and turns mismatched success bodies into error results', async () => {
    let fail = true
    const { mcp } = await openApi(SCHEMA_DOC, {
      outputSchema: true,
      respond: () =>
        fail
          ? Response.json({ error: 'bad' }, { status: 422, statusText: 'Unprocessable Content' })
          : Response.json({ id: 'wrong-type', name: 'rocket' })
    })
    await mcp.tools()

    const errResult = await mcp.call('getProject')
    expect(errResult.structuredContent).toBeUndefined()
    expect(errorOf(errResult)).toMatch(/^HTTP 422 /)

    fail = false
    expect(await mcp.call('getProject')).toEqual({
      content: [
        { type: 'text', text: '{"id":"wrong-type","name":"rocket"}' },
        { type: 'text', text: expect.stringMatching(/output schema/i) }
      ],
      isError: true
    })
  })

  it('supports allOf root object schemas and fails explicitly when a structured tool receives a non-object 2xx response', async () => {
    const spec = doc(
      {
        '/composed': {
          get: {
            operationId: 'getComposed',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      allOf: [
                        { $ref: '#/components/schemas/Base' },
                        {
                          type: 'object',
                          required: ['extra'],
                          properties: { extra: { type: 'string' } }
                        }
                      ]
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
            Base: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } }
          }
        }
      }
    )
    let empty = false
    const { mcp } = await openApi(spec, {
      outputSchema: true,
      respond: () =>
        empty ? new Response(null, { status: 204 }) : Response.json({ id: 1, extra: 'ok' })
    })
    expect((await mcp.tool('getComposed')).outputSchema).toMatchObject({ type: 'object' })
    expect((await mcp.send('getComposed')).structuredContent).toEqual({ id: 1, extra: 'ok' })

    empty = true
    expect(errorOf(await mcp.call('getComposed'))).toBe(
      'Expected a JSON object response to match outputSchema, got an empty body'
    )
  })

  it('normalizes type: ["object"] outputSchema, reports JSON null accurately, and preserves non-annotation $ref sibling semantics', async () => {
    const spec = doc(
      {
        '/typed': {
          get: {
            operationId: 'getTyped',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: { type: ['object'], properties: { ok: { type: 'boolean' } } }
                  }
                }
              }
            }
          }
        },
        '/unsatisfiable': {
          get: {
            operationId: 'getUnsatisfiable',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      $ref: '#/components/schemas/StrictBase',
                      additionalProperties: false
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
            StrictBase: {
              type: 'object',
              required: ['a'],
              properties: { a: { type: 'string' } }
            }
          }
        }
      }
    )
    let sendNull = false
    const { mcp } = await openApi(spec, {
      outputSchema: true,
      respond: () =>
        sendNull
          ? new Response('null', { headers: { 'content-type': 'application/json' } })
          : Response.json({ ok: true })
    })
    expect((await mcp.tool('getTyped')).outputSchema).toMatchObject({ type: 'object' })
    expect((await mcp.send('getTyped')).structuredContent).toEqual({ ok: true })

    sendNull = true
    expect(errorOf(await mcp.call('getTyped'))).toBe(
      'Expected a JSON object response to match outputSchema, got JSON null'
    )

    // In JSON Schema 2020-12, additionalProperties: false next to $ref rejects StrictBase's required 'a',
    // so the combined schema is unsatisfiable and outputSchema is omitted instead of merging flat.
    expect((await mcp.tool('getUnsatisfiable')).outputSchema).toBeUndefined()
  })

  it('preserves upstream error text when a non-2xx JSON response is invalid JSON and parses quoted Content-Type params', async () => {
    const { mcp: badGateway } = await openApi(CALL_DOC, {
      respond: () =>
        new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          statusText: 'Bad Gateway',
          headers: { 'content-type': 'application/json' }
        })
    })
    expect(errorOf(await badGateway.call('getItem'))).toBe(
      'HTTP 502 Bad Gateway\n\n<html>502 Bad Gateway</html>'
    )

    const { mcp: quotedCharset } = await openApi(CALL_DOC, {
      respond: () =>
        new Response(new TextEncoder().encode('café'), {
          headers: { 'content-type': 'text/plain; name="a;charset=iso-8859-1"; charset=utf-8' }
        })
    })
    expect(await quotedCharset.send('getItem')).toEqual({
      content: [{ type: 'text', text: 'café' }]
    })
  })
})

describe('Accept header', () => {
  it('lists media types from 2xx responses only, falling back to default when no 2xx declares content', async () => {
    const spec = doc({
      '/articles': {
        get: {
          operationId: 'listArticles',
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/vnd.api+json': {}, 'application/json': {} }
            },
            '404': {
              description: 'Not found',
              content: { 'application/problem+json': {} }
            },
            default: {
              description: 'Error fallback',
              content: { 'text/plain': {} }
            }
          }
        }
      },
      '/fallback': {
        get: {
          operationId: 'fallbackOnly',
          responses: {
            default: {
              description: 'Default response',
              content: { 'text/plain': {} }
            }
          }
        }
      }
    })
    const { mcp, lastRequest } = await openApi(spec)
    await mcp.send('listArticles')
    expect(lastRequest().headers.get('accept')).toBe('application/vnd.api+json, application/json')

    await mcp.send('fallbackOnly')
    expect(lastRequest().headers.get('accept')).toBe('text/plain')
  })
})
