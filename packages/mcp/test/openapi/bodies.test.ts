import { describe, expect, it } from 'vitest'
import { INVALID_TOOL_ARGS, base64, doc, errorOf, fileOf, openApi } from './harness.js'

describe('JSON bodies', () => {
  it('sends JSON with the operation media type, prefers exact application/json over +json and forms, and supports selectRequestBody', async () => {
    const spec = doc({
      '/articles': {
        post: {
          operationId: 'createArticle',
          requestBody: {
            required: true,
            content: {
              'application/vnd.api+json': { schema: { type: 'object' } }
            }
          }
        }
      },
      '/nodes': {
        patch: {
          operationId: 'patchNode',
          requestBody: {
            required: true,
            content: {
              'application/merge-patch+json': { schema: { type: 'object' } },
              'application/json': { schema: { type: 'object' } }
            }
          }
        }
      },
      '/notes': {
        post: {
          operationId: 'createNote',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': { schema: { type: 'object' } },
              'application/json': { schema: { type: 'object' } }
            }
          }
        }
      }
    })
    const { mcp, lastRequest } = await openApi(spec)

    await mcp.send('createArticle', { body: { data: { type: 'articles' } } })
    expect(lastRequest().headers.get('content-type')).toBe('application/vnd.api+json')
    expect(lastRequest().json()).toEqual({ data: { type: 'articles' } })

    // Exact application/json is preferred over +json variants regardless of document order.
    await mcp.send('patchNode', { body: { labels: { tier: 'edge' } } })
    expect(lastRequest().headers.get('content-type')).toBe('application/json')
    expect(lastRequest().json()).toEqual({ labels: { tier: 'edge' } })

    await mcp.send('createNote', { body: { channel: 'general' } })
    expect(lastRequest().headers.get('content-type')).toBe('application/json')
    expect(lastRequest().json()).toEqual({ channel: 'general' })

    // selectRequestBody overrides the chosen media type.
    const { mcp: customMcp, lastRequest: customLast } = await openApi(spec, {
      selectRequestBody: (content, { path }) =>
        path === '/nodes'
          ? content.find((m) => m.mediaType === 'application/merge-patch+json')
          : content[0]
    })
    await customMcp.send('patchNode', { body: { labels: { tier: 'edge' } } })
    expect(customLast().headers.get('content-type')).toBe('application/merge-patch+json')
  })

  it('validates required, oneOf, const, prefixItems and not before sending any request', async () => {
    const spec = doc({
      '/embeddings': {
        post: {
          operationId: 'createEmbedding',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['input'],
                  properties: {
                    input: {
                      oneOf: [
                        { type: 'string' },
                        { type: 'array', minItems: 1, items: { type: 'string' } },
                        { type: 'array', minItems: 1, items: { type: 'integer' } }
                      ]
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/places': {
        post: {
          operationId: 'createPlace',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['type', 'coordinates'],
                  properties: {
                    type: { const: 'Point' },
                    coordinates: {
                      type: 'array',
                      prefixItems: [{ type: 'number' }, { type: 'number' }],
                      items: false
                    },
                    visibility: { not: { const: 'hidden' } }
                  }
                }
              }
            }
          }
        }
      },
      '/optional': {
        patch: {
          operationId: 'updateOptional',
          requestBody: {
            content: { 'application/json': { schema: { type: 'object' } } }
          }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    for (const input of ['hi', ['a', 'b'], [1, 2]]) {
      await mcp.send('createEmbedding', { body: { input } })
      expect(lastRequest().json()).toEqual({ input })
    }
    await mcp.send('createPlace', { body: { type: 'Point', coordinates: [-9.14, 38.72] } })
    expect(lastRequest().json()).toEqual({ type: 'Point', coordinates: [-9.14, 38.72] })

    // Optional body omitted sends no body and no Content-Type.
    await mcp.send('updateOptional')
    expect(lastRequest().bytes.length).toBe(0)
    expect(lastRequest().headers.get('content-type')).toBeNull()

    clear()
    for (const bad of [{}, { input: [] }, { input: ['a', 1] }, { input: {} }]) {
      expect(errorOf(await mcp.call('createEmbedding', { body: bad }))).toMatch(INVALID_TOOL_ARGS)
    }
    for (const bad of [
      { type: 'Line', coordinates: [1, 2] },
      { type: 'Point', coordinates: [1, 2, 3] },
      { type: 'Point', coordinates: ['1', 2] },
      { type: 'Point', coordinates: [1, 2], visibility: 'hidden' }
    ]) {
      expect(errorOf(await mcp.call('createPlace', { body: bad }))).toMatch(INVALID_TOOL_ARGS)
    }
    expect(errorOf(await mcp.call('createEmbedding'))).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)
  })
})

describe('URL-encoded form bodies', () => {
  it('encodes default properties by type (+ for spaces, repeated arrays, objects as JSON) and rejects nested arrays', async () => {
    const spec = doc({
      '/form': {
        post: {
          operationId: 'submitForm',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: { type: 'object' }
              }
            }
          }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    await mcp.send('submitForm', {
      body: {
        text: 'Hi there, café & co',
        urls: ['https://a.example/1', 'https://a.example/2?s=1'],
        meta: { nested: { ok: true } },
        empty: null
      }
    })
    expect(lastRequest().headers.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(lastRequest().text).toBe(
      'text=Hi+there%2C+caf%C3%A9+%26+co' +
        '&urls=https%3A%2F%2Fa.example%2F1' +
        '&urls=https%3A%2F%2Fa.example%2F2%3Fs%3D1' +
        '&meta=%7B%22nested%22%3A%7B%22ok%22%3Atrue%7D%7D'
    )

    clear()
    expect(errorOf(await mcp.call('submitForm', { body: { grid: [[1, 2]] } }))).toMatch(
      INVALID_TOOL_ARGS
    )
    expect(requests).toHaveLength(0)
  })

  it('applies encoding styles (deepObject, spaceDelimited, pipeDelimited, form explode:false, allowReserved) and constrains their schemas', async () => {
    const spec = doc({
      '/styled-form': {
        post: {
          operationId: 'styledForm',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  properties: {
                    address: { anyOf: [{ type: 'object' }, { const: '' }] },
                    tags: { type: 'array', items: { type: 'string' } },
                    pipes: { type: 'array', items: { type: 'string' } },
                    csv: { type: 'array', items: { type: 'string' } },
                    query: { type: 'string' }
                  }
                },
                encoding: {
                  address: { style: 'deepObject', explode: true },
                  tags: { style: 'spaceDelimited', explode: false },
                  pipes: { style: 'pipeDelimited', explode: false },
                  csv: { style: 'form', explode: false },
                  query: { allowReserved: true }
                }
              }
            }
          }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    await mcp.send('styledForm', {
      body: {
        address: { city: 'Lisbon', country: 'PT' },
        tags: ['a', 'b'],
        pipes: ['x', 'y'],
        csv: ['1', '2'],
        query: 'a:b/c'
      }
    })
    expect(lastRequest().text).toBe(
      'address%5Bcity%5D=Lisbon&address%5Bcountry%5D=PT' +
        '&tags=a%20b' +
        '&pipes=x%7Cy' +
        '&csv=1,2' +
        '&query=a:b/c'
    )

    clear()
    for (const bad of [
      { address: '' },
      { address: {} },
      { address: ['a'] },
      { address: { city: { name: 'x' } } },
      { tags: [] },
      { pipes: [] }
    ]) {
      expect(errorOf(await mcp.call('styledForm', { body: bad })), JSON.stringify(bad)).toMatch(
        INVALID_TOOL_ARGS
      )
    }
    expect(requests).toHaveLength(0)
  })

  it('applies encoding contentType (JSON whole-value arrays/null/primitives, mixed media types, and text-only constraints)', async () => {
    const spec = doc({
      '/content-form': {
        post: {
          operationId: 'contentForm',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: { type: 'object' },
                encoding: {
                  jsonArr: { contentType: 'application/json' },
                  jsonEmpty: { contentType: 'application/json' },
                  jsonNested: { contentType: 'application/json' },
                  jsonPrim: { contentType: 'application/json' },
                  jsonNull: { contentType: 'application/json' },
                  mixed: { contentType: 'application/json, text/plain' },
                  plain: { contentType: 'text/plain' }
                }
              }
            }
          }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    await mcp.send('contentForm', {
      body: {
        jsonArr: ['a', 'b'],
        jsonEmpty: [],
        jsonNested: [[1, 2]],
        jsonPrim: 'hi',
        jsonNull: null,
        mixed: 'raw',
        plain: ['x', 'y']
      }
    })
    expect(lastRequest().text).toBe(
      'jsonArr=%5B%22a%22%2C%22b%22%5D' +
        '&jsonEmpty=%5B%5D' +
        '&jsonNested=%5B%5B1%2C2%5D%5D' +
        '&jsonPrim=%22hi%22' +
        '&jsonNull=null' +
        '&mixed=raw' +
        '&plain=x&plain=y'
    )

    // Mixed JSON + text/plain sends arrays as a single JSON value too.
    await mcp.send('contentForm', { body: { mixed: [1, 2] } })
    expect(lastRequest().text).toBe('mixed=%5B1%2C2%5D')

    // text/plain rejects objects before any request is sent.
    clear()
    expect(errorOf(await mcp.call('contentForm', { body: { plain: { a: 1 } } }))).toMatch(
      INVALID_TOOL_ARGS
    )
    expect(requests).toHaveLength(0)
  })

  it('supports opt-in formObjects: form and serialization.serialize overrides', async () => {
    const spec = doc({
      '/form': {
        post: {
          operationId: 'submitForm',
          requestBody: {
            required: true,
            content: { 'application/x-www-form-urlencoded': { schema: { type: 'object' } } }
          }
        }
      }
    })
    const { mcp: exploded, lastRequest: lastExploded } = await openApi(spec, {
      serialization: { formObjects: 'form' }
    })
    await exploded.send('submitForm', { body: { filter: { status: 'open', limit: 10 } } })
    expect(lastExploded().text).toBe('status=open&limit=10')

    const { mcp: custom, lastRequest: lastCustom } = await openApi(spec, {
      serialization: {
        serialize: ({ location, name, value }, standard) =>
          location === 'form' && value === null ? [`${name}=`] : standard()
      }
    })
    await custom.send('submitForm', { body: { note: null, title: 'hi' } })
    expect(lastCustom().text).toBe('note=&title=hi')
  })

  it('constrains patternProperties form fields with encoding and ignores trailing commas in contentType', async () => {
    const spec = doc({
      '/form': {
        post: {
          operationId: 'submitPatternForm',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  patternProperties: { '^f_': {} },
                  properties: { payload: {} },
                  additionalProperties: false
                },
                encoding: {
                  f_filter: { style: 'deepObject', explode: true },
                  payload: { contentType: 'application/json,' }
                }
              }
            }
          }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    // Trailing comma in application/json, still encodes null/strings as JSON.
    await mcp.send('submitPatternForm', {
      body: { f_filter: { status: 'open' }, payload: null }
    })
    expect(lastRequest().text).toBe('f_filter%5Bstatus%5D=open&payload=null')

    // patternProperties field with deepObject encoding still rejects nested objects at schema validation.
    clear()
    expect(
      errorOf(
        await mcp.call('submitPatternForm', {
          body: { f_filter: { nested: { bad: true } } }
        })
      )
    ).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)
  })
})

describe('multipart bodies', () => {
  it('sends uniform file objects (inline, chained $ref, arrays, encoding.contentType, custom filenames), JSON object parts, and text fields', async () => {
    const spec = doc(
      {
        '/upload': {
          post: {
            operationId: 'upload',
            requestBody: {
              required: true,
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    required: ['file'],
                    properties: {
                      file: { $ref: '#/components/schemas/FileAlias' },
                      photos: {
                        type: 'array',
                        items: {
                          type: 'string',
                          contentMediaType: 'image/jpeg',
                          contentEncoding: 'base64'
                        }
                      },
                      avatar: {
                        anyOf: [{ contentMediaType: 'image/*' }, { type: 'null' }]
                      },
                      attributes: {
                        type: 'object',
                        properties: { name: { type: 'string' } }
                      },
                      metadata: { type: 'string' },
                      purpose: { type: 'string' }
                    }
                  },
                  encoding: {
                    metadata: { contentType: 'text/csv' }
                  }
                },
                // Multipart is preferred over binary.
                'application/octet-stream': {}
              }
            }
          }
        }
      },
      {
        components: {
          schemas: {
            FileAlias: { $ref: '#/components/schemas/Binary' },
            Binary: { contentMediaType: 'application/octet-stream' }
          }
        }
      }
    )
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    const raw = new Uint8Array([0, 1, 2, 250, 255])
    await mcp.send('upload', {
      body: {
        file: { data: base64(raw), filename: 'payload.bin' },
        photos: [
          { data: base64('one') },
          { data: base64('two'), filename: 'two.jpg', contentType: 'image/jpeg' }
        ],
        avatar: { data: base64('PNG'), contentType: 'image/png', filename: 'me.png' },
        attributes: { name: 'notes.txt' },
        metadata: 'a,b\n1,2',
        purpose: 'search'
      }
    })
    const req = lastRequest()
    expect(req.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
    const form = await req.formData()
    expect(form.get('purpose')).toBe('search')

    const file = fileOf(form.get('file'))
    expect(file.name).toBe('payload.bin')
    expect(file.type).toBe('application/octet-stream')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(raw)

    const photos = form.getAll('photos').map((entry) => fileOf(entry))
    expect(photos).toHaveLength(2)
    expect(photos[0]?.name).toBe('photos')
    expect(photos[0]?.type).toBe('image/jpeg')
    expect(await photos[0]?.text()).toBe('one')
    expect(photos[1]?.name).toBe('two.jpg')
    expect(await photos[1]?.text()).toBe('two')

    const avatar = fileOf(form.get('avatar'))
    expect(avatar.name).toBe('me.png')
    expect(avatar.type).toBe('image/png')
    expect(await avatar.text()).toBe('PNG')

    const attrs = fileOf(form.get('attributes'))
    expect(attrs.type).toBe('application/json')
    expect(JSON.parse(await attrs.text())).toEqual({ name: 'notes.txt' })

    const metadata = fileOf(form.get('metadata'))
    expect(metadata.type).toBe('text/csv')
    expect(await metadata.text()).toBe('a,b\n1,2')

    // Invalid base64 or mismatched wildcard contentType fails before sending any request.
    clear()
    expect(errorOf(await mcp.call('upload', { body: { file: { data: '%%%' } } }))).toBe(
      'body.file.data is not valid base64'
    )
    expect(
      errorOf(
        await mcp.call('upload', {
          body: {
            file: { data: base64('x') },
            avatar: { data: base64('x'), contentType: 'text/plain' }
          }
        })
      )
    ).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)
  })
})

describe('text, binary, wildcard, and empty request bodies', () => {
  it('preserves string constraints on concrete text/* and sends application/xml as raw text', async () => {
    const spec = doc({
      '/csv': {
        post: {
          operationId: 'importCsv',
          requestBody: {
            required: true,
            content: { 'text/csv': { schema: { type: 'string', minLength: 3 } } }
          }
        }
      },
      '/xml': {
        post: {
          operationId: 'submitXml',
          requestBody: {
            required: true,
            content: {
              'application/xml': {
                schema: { type: 'object', properties: { id: { type: 'string' } } }
              }
            }
          }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    expect((await mcp.tool('importCsv')).inputSchema.properties?.body).toEqual({
      type: 'string',
      minLength: 3
    })
    expect((await mcp.tool('submitXml')).inputSchema.properties?.body).toEqual({ type: 'string' })

    await mcp.send('importCsv', { body: 'id,email\n1,a@example.com\n' })
    expect(lastRequest().headers.get('content-type')).toBe('text/csv')
    expect(lastRequest().text).toBe('id,email\n1,a@example.com\n')

    await mcp.send('submitXml', { body: '<order id="1"/>' })
    expect(lastRequest().headers.get('content-type')).toBe('application/xml')
    expect(lastRequest().text).toBe('<order id="1"/>')

    clear()
    expect(errorOf(await mcp.call('importCsv', { body: 'ab' }))).toMatch(INVALID_TOOL_ARGS)
    expect(errorOf(await mcp.call('submitXml', { body: { id: '1' } }))).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)
  })

  it('decodes base64 binary bodies, requires concrete contentType for wildcard bodies, and handles empty content maps', async () => {
    const spec = doc({
      '/blob': {
        put: {
          operationId: 'putBlob',
          requestBody: {
            required: true,
            content: { 'application/octet-stream': {} }
          }
        }
      },
      '/avatar': {
        put: {
          operationId: 'setAvatar',
          requestBody: {
            required: true,
            description: 'The new avatar.',
            content: { 'image/*': {} }
          }
        }
      },
      '/note': {
        put: {
          operationId: 'putNote',
          requestBody: {
            required: true,
            content: { 'text/*': {} }
          }
        }
      },
      '/any': {
        post: {
          operationId: 'sendAny',
          requestBody: {
            required: true,
            content: { '*/*': {} }
          }
        }
      },
      '/empty': {
        put: {
          operationId: 'emptyBody',
          requestBody: { description: 'No content map', content: {} }
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    expect((await mcp.tool('putBlob')).inputSchema.properties?.body).toEqual({
      type: 'string',
      contentEncoding: 'base64',
      contentMediaType: 'application/octet-stream',
      description: 'The application/octet-stream content, base64-encoded.'
    })
    expect((await mcp.tool('emptyBody')).inputSchema.properties).not.toHaveProperty('body')

    const allBytes = new Uint8Array(256).map((_, i) => i)
    await mcp.send('putBlob', { body: base64(allBytes) })
    expect(lastRequest().headers.get('content-type')).toBe('application/octet-stream')
    expect(lastRequest().bytes).toEqual(allBytes)

    // Base64 with line breaks.
    await mcp.send('putBlob', { body: 'aGVs\nbG8=' })
    expect(lastRequest().text).toBe('hello')

    // Binary wildcard requires a matching concrete contentType and base64 data.
    await mcp.send('setAvatar', { body: { contentType: 'image/gif', data: base64('GIF89a') } })
    expect(lastRequest().headers.get('content-type')).toBe('image/gif')
    expect(lastRequest().text).toBe('GIF89a')

    // Text wildcard requires a matching text/* concrete contentType and UTF-8 text.
    await mcp.send('putNote', { body: { contentType: 'text/markdown', data: '# Hello' } })
    expect(lastRequest().headers.get('content-type')).toBe('text/markdown')
    expect(lastRequest().text).toBe('# Hello')

    // */* defaults to base64 bytes and allows opt-in encoding: 'utf-8'.
    await mcp.send('sendAny', {
      body: { contentType: 'application/pdf', data: base64('%PDF-1.7') }
    })
    expect(lastRequest().headers.get('content-type')).toBe('application/pdf')
    expect(lastRequest().text).toBe('%PDF-1.7')

    await mcp.send('sendAny', {
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- IANA encoding name exposed in JSON Schema.
      body: { contentType: 'application/json', data: '{"ok":true}', encoding: 'utf-8' }
    })
    expect(lastRequest().headers.get('content-type')).toBe('application/json')
    expect(lastRequest().json()).toEqual({ ok: true })

    // Empty content map sends no body.
    await mcp.send('emptyBody')
    expect(lastRequest().bytes.length).toBe(0)

    // Rejects invalid base64, wildcard contentType, or mismatched range before sending.
    clear()
    expect(errorOf(await mcp.call('putBlob', { body: 'not base64!' }))).toBe(
      'body is not valid base64'
    )
    expect(
      errorOf(await mcp.call('setAvatar', { body: { contentType: 'image/*', data: base64('x') } }))
    ).toMatch(INVALID_TOOL_ARGS)
    expect(
      errorOf(
        await mcp.call('setAvatar', { body: { contentType: 'text/plain', data: base64('x') } })
      )
    ).toMatch(INVALID_TOOL_ARGS)
    expect(
      errorOf(await mcp.call('sendAny', { body: { contentType: '*/*', data: base64('x') } }))
    ).toMatch(INVALID_TOOL_ARGS)
    expect(
      errorOf(
        await mcp.call('setAvatar', {
          body: { contentType: 'image/png; a=\u0000', data: base64('x') }
        })
      )
    ).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)

    // Case-insensitive concrete media type passes both JSON Schema pattern and runtime check.
    await mcp.send('setAvatar', { body: { contentType: 'IMAGE/PNG', data: base64('PNG') } })
    expect(lastRequest().headers.get('content-type')).toBe('IMAGE/PNG')
    expect(lastRequest().text).toBe('PNG')
  })

  it('prefers supported wildcards over unsupported multipart/* media types', async () => {
    const spec = doc({
      '/upload': {
        post: {
          operationId: 'uploadMixed',
          requestBody: {
            required: true,
            content: {
              'multipart/related': { schema: { type: 'object' } },
              'image/*': {}
            }
          }
        }
      }
    })
    const { mcp, lastRequest } = await openApi(spec)
    await mcp.send('uploadMixed', { body: { contentType: 'image/webp', data: base64('WEBP') } })
    expect(lastRequest().headers.get('content-type')).toBe('image/webp')
    expect(lastRequest().text).toBe('WEBP')
  })

  it('handles multipart mixed file/non-file unions, nullable file arrays, allOf file refs, and null non-file parts', async () => {
    const spec = doc(
      {
        '/profile': {
          post: {
            operationId: 'updateProfile',
            requestBody: {
              required: true,
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    properties: {
                      avatar: {
                        anyOf: [
                          { type: 'string', format: 'binary' },
                          { type: 'string', format: 'uri' }
                        ]
                      },
                      attachments: {
                        type: ['array', 'null'],
                        items: { type: 'string', format: 'binary' }
                      },
                      wrapped: {
                        allOf: [{ $ref: '#/components/schemas/BinFile' }],
                        description: 'Wrapped binary file'
                      },
                      note: { type: ['string', 'null'] },
                      meta: { type: ['object', 'null'] }
                    }
                  },
                  encoding: {
                    meta: { contentType: 'application/json' }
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
            BinFile: { type: 'string', format: 'binary' }
          }
        }
      }
    )
    const { mcp, lastRequest } = await openApi(spec)

    // Non-file branch of mixed union + nullable file array + allOf file + null non-file parts.
    await mcp.send('updateProfile', {
      body: {
        avatar: 'https://cdn.example/a.png',
        attachments: [{ data: base64('att1'), filename: 'a.bin' }],
        wrapped: { data: base64('wrap'), filename: 'w.bin' },
        note: null,
        meta: null
      }
    })
    let form = await lastRequest().formData()
    expect(form.get('avatar')).toBe('https://cdn.example/a.png')
    expect(await fileOf(form.get('attachments')).text()).toBe('att1')
    expect(await fileOf(form.get('wrapped')).text()).toBe('wrap')
    expect(form.get('note')).toBeNull()
    expect(await fileOf(form.get('meta')).text()).toBe('null')

    // File branch of mixed union + null file array.
    await mcp.send('updateProfile', {
      body: {
        avatar: { data: base64('img'), filename: 'me.png', contentType: 'image/png' },
        attachments: null
      }
    })
    form = await lastRequest().formData()
    const avatarFile = fileOf(form.get('avatar'))
    expect(avatarFile.name).toBe('me.png')
    expect(avatarFile.type).toBe('image/png')
    expect(await avatarFile.text()).toBe('img')
    expect(form.get('attachments')).toBeNull()
  })
})
