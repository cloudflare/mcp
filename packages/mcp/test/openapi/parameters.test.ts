import type { Document, ParameterObject } from '@scalar/openapi-types/3.2'
import { describe, expect, it } from 'vitest'
import type { JsonValue } from '../../src/openapi/document.js'
import { INVALID_TOOL_ARGS, doc, errorOf, objectOf, openApi } from './harness.js'

const COLOR_ARRAY = ['blue', 'black', 'brown']
const COLOR_OBJECT = { R: 100, G: 200, B: 150 }

/** Builds a single-operation spec with one parameter `color` of the given location/style/explode. */
function styleDoc(
  location: 'path' | 'query' | 'header' | 'cookie',
  style: string,
  explode: boolean,
  extra: Partial<Extract<ParameterObject, { schema: unknown }>> = {}
): Document {
  const path = location === 'path' ? '/echo/{color}' : '/echo'
  return doc({
    [path]: {
      get: {
        operationId: 'echo',
        parameters: [
          {
            name: 'color',
            in: location,
            ...(location === 'path' && { required: true }),
            style,
            explode,
            schema: {},
            ...extra
          }
        ],
        responses: { '200': { description: 'OK' } }
      }
    }
  })
}

describe("OpenAPI's style table", () => {
  it.each([
    ['simple', false, 'blue', 'blue,black,brown', 'R,100,G,200,B,150'],
    ['simple', true, 'blue', 'blue,black,brown', 'R=100,G=200,B=150'],
    ['label', false, '.blue', '.blue,black,brown', '.R,100,G,200,B,150'],
    ['label', true, '.blue', '.blue.black.brown', '.R=100.G=200.B=150'],
    ['matrix', false, ';color=blue', ';color=blue,black,brown', ';color=R,100,G,200,B,150'],
    ['matrix', true, ';color=blue', ';color=blue;color=black;color=brown', ';R=100;G=200;B=150']
  ])(
    'path style %s (explode=%s) serializes primitive, array and object',
    async (style, explode, primitive, array, object) => {
      const { mcp, lastRequest } = await openApi(styleDoc('path', style, explode))
      for (const [value, expected] of [
        ['blue', primitive],
        [COLOR_ARRAY, array],
        [COLOR_OBJECT, object]
      ] as const) {
        await mcp.send('echo', { path: { color: value } })
        expect(lastRequest().path, JSON.stringify(value)).toBe(`/echo/${expected}`)
      }
    }
  )

  it('path allows undefined values only in matrix style, rejecting them for simple and label without sending a request', async () => {
    const { mcp: matrixMcp, lastRequest } = await openApi(styleDoc('path', 'matrix', false))
    for (const value of [null, [], {}] as const) {
      await matrixMcp.send('echo', { path: { color: value } })
      expect(lastRequest().path, JSON.stringify(value)).toBe('/echo/;color')
    }

    for (const [style, explode] of [
      ['simple', false],
      ['label', true]
    ] as const) {
      const { mcp, requests } = await openApi(styleDoc('path', style, explode))
      for (const value of [null, [], {}] as const) {
        expect(errorOf(await mcp.call('echo', { path: { color: value } }))).toMatch(
          INVALID_TOOL_ARGS
        )
      }
      expect(requests).toHaveLength(0)
    }
  })

  it.each([
    ['form', false, 'color=', 'color=blue', 'color=blue,black,brown', 'color=R,100,G,200,B,150'],
    [
      'form',
      true,
      'color=',
      'color=blue',
      'color=blue&color=black&color=brown',
      'R=100&G=200&B=150'
    ],
    [
      'spaceDelimited',
      false,
      undefined,
      undefined,
      'color=blue%20black%20brown',
      'color=R%20100%20G%20200%20B%20150'
    ],
    [
      'pipeDelimited',
      false,
      undefined,
      undefined,
      'color=blue%7Cblack%7Cbrown',
      'color=R%7C100%7CG%7C200%7CB%7C150'
    ],
    [
      'deepObject',
      true,
      undefined,
      undefined,
      undefined,
      'color%5BR%5D=100&color%5BG%5D=200&color%5BB%5D=150'
    ]
  ])(
    'query style %s (explode=%s) serializes defined values and rejects undefined ones with zero requests',
    async (style, explode, empty, primitive, array, object) => {
      const { mcp, requests, lastRequest, clear } = await openApi(styleDoc('query', style, explode))
      for (const [value, expected] of [
        [null, empty],
        [[], empty],
        [{}, empty],
        ['blue', primitive],
        [COLOR_ARRAY, array],
        [COLOR_OBJECT, object]
      ] as const) {
        clear()
        const result = await mcp.call('echo', { query: { color: value } })
        const invalidArgs = expect.stringMatching(INVALID_TOOL_ARGS)
        expect(
          result.isError
            ? { error: errorOf(result), requests: requests.length }
            : { query: lastRequest().query, requests: requests.length },
          JSON.stringify(value)
        ).toEqual(
          expected === undefined
            ? { error: invalidArgs, requests: 0 }
            : { query: expected, requests: 1 }
        )
      }
    }
  )

  it('query allowReserved keeps RFC 3986 reserved characters except query delimiters', async () => {
    const { mcp, lastRequest } = await openApi(
      styleDoc('query', 'form', true, { allowReserved: true })
    )
    // WHATWG URL encodes `'` in http(s) queries.
    await mcp.send('echo', { query: { color: [":/?@!$'()*,;", 'a&b=c+d#e[f]%20%'] } })
    expect(lastRequest().query).toBe('color=:/?@!$%27()*,;&color=a%26b%3Dc%2Bd%23e%5Bf%5D%20%25')
  })

  it('header simple (explode false and true) serializes primitives, null, arrays and objects', async () => {
    const { mcp: plain, lastRequest: lastPlain } = await openApi(
      styleDoc('header', 'simple', false)
    )
    for (const [value, expected] of [
      ['blue', 'blue'],
      [42, '42'],
      [null, ''],
      [COLOR_ARRAY, 'blue,black,brown'],
      [COLOR_OBJECT, 'R,100,G,200,B,150']
    ] as const) {
      await plain.send('echo', { headers: { color: value } })
      expect(lastPlain().headers.get('color'), JSON.stringify(value)).toBe(expected)
    }

    const { mcp: exploded, lastRequest: lastExploded } = await openApi(
      styleDoc('header', 'simple', true)
    )
    await exploded.send('echo', { headers: { color: COLOR_ARRAY } })
    expect(lastExploded().headers.get('color')).toBe('blue,black,brown')
    await exploded.send('echo', { headers: { color: COLOR_OBJECT } })
    expect(lastExploded().headers.get('color')).toBe('R=100,G=200,B=150')
  })

  it('cookie form serializes primitives/null, allows array/object when explode=false, and rejects them when explode=true', async () => {
    const {
      mcp: exploded,
      requests,
      lastRequest,
      clear
    } = await openApi(styleDoc('cookie', 'form', true))
    await exploded.send('echo', { cookies: { color: 'a b;c' } })
    expect(lastRequest().headers.get('cookie')).toBe('color=a%20b%3Bc')
    await exploded.send('echo', { cookies: { color: null } })
    expect(lastRequest().headers.get('cookie')).toBe('color=')
    clear()
    for (const compound of [COLOR_ARRAY, COLOR_OBJECT, [], {}]) {
      expect(errorOf(await exploded.call('echo', { cookies: { color: compound } }))).toMatch(
        INVALID_TOOL_ARGS
      )
    }
    expect(requests).toHaveLength(0)

    const { mcp: compact, lastRequest: lastCompact } = await openApi(
      styleDoc('cookie', 'form', false)
    )
    await compact.send('echo', { cookies: { color: COLOR_ARRAY } })
    expect(lastCompact().headers.get('cookie')).toBe('color=blue%2Cblack%2Cbrown')
    await compact.send('echo', { cookies: { color: COLOR_OBJECT } })
    expect(lastCompact().headers.get('cookie')).toBe('color=R%2C100%2CG%2C200%2CB%2C150')
  })

  it('keeps inputSchema and request serializer consistent across every style and value shape', async () => {
    const styles: ReadonlyArray<
      readonly ['path' | 'query' | 'header' | 'cookie', string, boolean]
    > = [
      ['path', 'simple', false],
      ['path', 'simple', true],
      ['path', 'label', false],
      ['path', 'label', true],
      ['path', 'matrix', false],
      ['path', 'matrix', true],
      ['query', 'form', false],
      ['query', 'form', true],
      ['query', 'spaceDelimited', false],
      ['query', 'pipeDelimited', false],
      ['query', 'deepObject', true],
      ['header', 'simple', false],
      ['header', 'simple', true],
      ['cookie', 'form', false],
      ['cookie', 'form', true]
    ]
    const groupOf = { path: 'path', query: 'query', header: 'headers', cookie: 'cookies' } as const
    const samples: ReadonlyArray<JsonValue> = [
      null,
      'blue',
      42,
      true,
      [],
      ['a', 'b'],
      [['a']],
      [null],
      {},
      { a: 1 },
      { a: { b: 1 } }
    ]

    for (const [location, style, explode] of styles) {
      const { mcp, requests, clear } = await openApi(styleDoc(location, style, explode))
      const group = groupOf[location]
      for (const sample of samples) {
        clear()
        const result = await mcp.call('echo', { [group]: { color: sample } })
        // Every rejected sample in this set must be caught by inputSchema validation before any request.
        const invalidArgs = expect.stringMatching(INVALID_TOOL_ARGS)
        expect(
          result.isError
            ? { requests: requests.length, error: errorOf(result) }
            : { requests: requests.length },
          `${location}/${style}/${explode} ${JSON.stringify(sample)}`
        ).toEqual(result.isError ? { requests: 0, error: invalidArgs } : { requests: 1 })
      }
    }
  })
})

describe('path parameters', () => {
  it('percent-encodes values, preserves slashes inside one segment, and supports partial segments', async () => {
    const spec = doc({
      '/workspaces/{workspace}/projects/{project}': {
        parameters: [
          { name: 'workspace', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'project', in: 'path', required: true, schema: { type: 'string' } }
        ],
        get: { operationId: 'getProject' }
      },
      '/senders/{SenderId}.json': {
        post: {
          operationId: 'sendSms',
          parameters: [
            {
              name: 'SenderId',
              in: 'path',
              required: true,
              schema: { type: 'string', pattern: '^SN[0-9a-f]{8}$' }
            }
          ]
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    await mcp.send('getProject', { path: { workspace: 'a b/c', project: 'café?#%' } })
    expect(lastRequest().path).toBe('/workspaces/a%20b%2Fc/projects/caf%C3%A9%3F%23%25')

    await mcp.send('sendSms', { path: { SenderId: 'SN0123abcd' } })
    expect(lastRequest().path).toBe('/senders/SN0123abcd.json')

    clear()
    expect(errorOf(await mcp.call('sendSms', { path: { SenderId: 'BAD' } }))).toMatch(
      INVALID_TOOL_ARGS
    )
    expect(requests).toHaveLength(0)
  })

  it('rejects missing, empty, or dot-segment path parameters without sending a request', async () => {
    const spec = doc({
      '/projects/{project}': {
        get: {
          operationId: 'getProject',
          parameters: [{ name: 'project', in: 'path', required: true, schema: { type: 'string' } }]
        }
      },
      '/simple/{color}': {
        get: {
          operationId: 'simplePath',
          parameters: [{ name: 'color', in: 'path', required: true, style: 'simple', schema: {} }]
        }
      },
      '/label/{color}': {
        get: {
          operationId: 'labelPath',
          parameters: [
            { name: 'color', in: 'path', required: true, style: 'label', explode: true, schema: {} }
          ]
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    expect(errorOf(await mcp.call('getProject', {}))).toMatch(INVALID_TOOL_ARGS)
    expect(errorOf(await mcp.call('getProject', { path: { project: '' } }))).toBe(
      'Missing path parameter project: pass it as path.project'
    )
    expect(errorOf(await mcp.call('simplePath', { path: { color: [''] } }))).toBe(
      'Missing path parameter color: pass it as path.color'
    )
    for (const seg of ['.', '..']) {
      expect(errorOf(await mcp.call('getProject', { path: { project: seg } }))).toBe(
        `The path parameters make the segment {project} ${seg}, which URLs resolve to another path`
      )
    }
    expect(errorOf(await mcp.call('labelPath', { path: { color: ['', ''] } }))).toMatch(
      /resolve to another path/
    )
    expect(requests).toHaveLength(0)

    // Percent-encoded dots are double-encoded so they stay literal; `...` is not a dot segment.
    clear()
    await mcp.send('simplePath', { path: { color: '%2e%2E' } })
    expect(lastRequest().path).toBe('/simple/%252e%252E')
    await mcp.send('simplePath', { path: { color: '...' } })
    expect(lastRequest().path).toBe('/simple/...')
  })
})

describe('query, header, cookie, and content-described parameters', () => {
  it('omits absent query params, percent-encodes names, keeps dots, and supports open-schema params', async () => {
    const spec = doc({
      '/search': {
        get: {
          operationId: 'search',
          parameters: [
            { name: 'filter[author]', in: 'query', schema: { type: 'string' } },
            { name: 'owner.id', in: 'query', schema: { type: 'string' } },
            { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
            { name: 'trace', in: 'query', schema: {} }
          ]
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)

    await mcp.send('search')
    expect(lastRequest().query).toBe('')

    await mcp.send('search', {
      query: { 'filter[author]': 'ada', 'owner.id': 'o2', trace: ['a', 'b'] }
    })
    expect(lastRequest().query).toBe('filter%5Bauthor%5D=ada&owner.id=o2&trace=a&trace=b')

    clear()
    for (const bad of [{ page: 0 }, { page: 101 }, { page: 1.5 }, { page: '2' }, { unknown: 1 }]) {
      expect(errorOf(await mcp.call('search', { query: bad })), JSON.stringify(bad)).toMatch(
        INVALID_TOOL_ARGS
      )
    }
    expect(requests).toHaveLength(0)
  })

  it('ignores Authorization, Accept and Content-Type header parameters and rejects invalid header values without a request', async () => {
    const spec = doc({
      '/items': {
        get: {
          operationId: 'listItems',
          parameters: [
            { name: 'Authorization', in: 'header', schema: { type: 'string' } },
            { name: 'Accept', in: 'header', schema: { type: 'string' } },
            { name: 'Content-Type', in: 'header', schema: { type: 'string' } },
            { name: 'X-Custom', in: 'header', schema: { type: 'string' } }
          ]
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)
    const headersSchema = objectOf((await mcp.tool('listItems')).inputSchema.properties?.headers)
    expect(Object.keys(objectOf(headersSchema.properties))).toEqual(['X-Custom'])

    await mcp.send('listItems', { headers: { 'X-Custom': 'ok' } })
    expect(lastRequest().headers.get('x-custom')).toBe('ok')

    clear()
    for (const bad of ['café ☕', 'line\nbreak']) {
      expect(errorOf(await mcp.call('listItems', { headers: { 'X-Custom': bad } }))).toBe(
        'headers.X-Custom is not a valid HTTP header value'
      )
    }
    expect(requests).toHaveLength(0)
  })

  it('joins multiple cookie parameters into one Cookie header', async () => {
    const spec = doc({
      '/session': {
        get: {
          operationId: 'getSession',
          parameters: [
            { name: 'sid', in: 'cookie', required: true, schema: { type: 'string' } },
            { name: 'theme', in: 'cookie', schema: { type: 'string' } }
          ]
        }
      }
    })
    const { mcp, requests, lastRequest, clear } = await openApi(spec)
    await mcp.send('getSession', { cookies: { sid: 's:1', theme: 'dark' } })
    expect(lastRequest().headers.get('cookie')).toBe('sid=s%3A1; theme=dark')

    clear()
    expect(errorOf(await mcp.call('getSession', {}))).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)
  })

  it('serializes content-described parameters as JSON in path, query, header and cookie locations', async () => {
    const spec = doc({
      '/events/{scope}': {
        get: {
          operationId: 'listEvents',
          parameters: [
            {
              name: 'scope',
              in: 'path',
              required: true,
              content: { 'application/json': { schema: { type: 'object' } } }
            },
            {
              name: 'filter',
              in: 'query',
              content: { 'application/json': { schema: { type: 'object' } } }
            },
            {
              name: 'X-Context',
              in: 'header',
              content: { 'application/json': { schema: { type: 'object' } } }
            },
            {
              name: 'prefs',
              in: 'cookie',
              content: { 'application/json': { schema: { type: 'object' } } }
            }
          ]
        }
      }
    })
    const { mcp, lastRequest } = await openApi(spec)
    await mcp.send('listEvents', {
      path: { scope: { org: 'acme', nested: [1, 2] } },
      query: { filter: { type: 'push', tags: ['a'] } },
      headers: { 'X-Context': { user: { id: 1 } } },
      cookies: { prefs: { tz: 'UTC' } }
    })
    const req = lastRequest()
    expect(req.path).toBe(
      `/events/${encodeURIComponent(JSON.stringify({ org: 'acme', nested: [1, 2] }))}`
    )
    expect(req.query).toBe(
      `filter=${encodeURIComponent(JSON.stringify({ type: 'push', tags: ['a'] }))}`
    )
    expect(req.headers.get('x-context')).toBe(JSON.stringify({ user: { id: 1 } }))
    expect(req.headers.get('cookie')).toBe(
      `prefs=${encodeURIComponent(JSON.stringify({ tz: 'UTC' }))}`
    )
  })

  it('serializes text/plain and form content parameters by media type and allows empty string on matrix and JSON content paths', async () => {
    const spec = doc({
      '/matrix/{tag}': {
        get: {
          operationId: 'matrixEmpty',
          parameters: [
            { name: 'tag', in: 'path', required: true, style: 'matrix', schema: { type: 'string' } }
          ]
        }
      },
      '/json-path/{tag}': {
        get: {
          operationId: 'jsonPathEmpty',
          parameters: [
            {
              name: 'tag',
              in: 'path',
              required: true,
              content: { 'application/json': { schema: { type: 'string' } } }
            }
          ]
        }
      },
      '/typed': {
        get: {
          operationId: 'typedContent',
          parameters: [
            {
              name: 'note',
              in: 'query',
              content: { 'text/plain': { schema: { type: 'string' } } }
            },
            {
              name: 'X-Note',
              in: 'header',
              content: { 'text/plain': { schema: { type: 'string' } } }
            },
            {
              name: 'filters',
              in: 'query',
              content: { 'application/x-www-form-urlencoded': { schema: { type: 'object' } } }
            }
          ]
        }
      }
    })
    const { mcp, lastRequest } = await openApi(spec)

    await mcp.send('matrixEmpty', { path: { tag: '' } })
    expect(lastRequest().path).toBe('/matrix/;tag')

    await mcp.send('jsonPathEmpty', { path: { tag: '' } })
    expect(lastRequest().path).toBe('/json-path/%22%22')

    await mcp.send('typedContent', {
      query: { note: 'hello world', filters: { a: '1', b: 'two words' } },
      headers: { 'X-Note': 'raw text' }
    })
    const req = lastRequest()
    expect(req.query).toBe('note=hello%20world&filters=a%3D1%26b%3Dtwo%2Bwords')
    expect(req.headers.get('x-note')).toBe('raw text')
  })

  it('merges path-level and operation-level header parameters case-insensitively', async () => {
    const spec = doc({
      '/items': {
        parameters: [{ name: 'X-Tenant', in: 'header', schema: { type: 'string' } }],
        get: {
          operationId: 'listItems',
          parameters: [
            {
              name: 'x-tenant',
              in: 'header',
              description: 'Operation override.',
              schema: { type: 'string' }
            }
          ]
        }
      }
    })
    const { mcp } = await openApi(spec)
    const headersSchema = objectOf((await mcp.tool('listItems')).inputSchema.properties?.headers)
    expect(Object.keys(objectOf(headersSchema.properties))).toEqual(['x-tenant'])
  })

  it('supports opt-in serialization overrides (deepObject brackets, literal delimiters, serialize)', async () => {
    const spec = doc({
      '/search': {
        get: {
          operationId: 'search',
          parameters: [
            {
              name: 'filter',
              in: 'query',
              style: 'deepObject',
              explode: true,
              schema: { type: 'object' }
            },
            {
              name: 'pipes',
              in: 'query',
              style: 'pipeDelimited',
              explode: false,
              schema: { type: 'array', items: { type: 'string' } }
            },
            {
              name: 'prefs',
              in: 'cookie',
              style: 'form',
              explode: false,
              schema: { type: 'array', items: { type: 'string' } }
            }
          ]
        }
      }
    })

    // Opt-in brackets + literal delimiters.
    const { mcp, lastRequest } = await openApi(spec, {
      serialization: { deepObject: 'brackets', encodeDelimiters: false }
    })
    await mcp.send('search', {
      query: {
        filter: { created: { gte: '2026-01-01' }, tags: ['a', 'b'] },
        pipes: ['one', 'two']
      },
      cookies: { prefs: ['dark', 'compact'] }
    })
    const req = lastRequest()
    expect(req.query).toBe(
      'filter[created][gte]=2026-01-01&filter[tags][0]=a&filter[tags][1]=b&pipes=one|two'
    )
    expect(req.headers.get('cookie')).toBe('prefs=dark,compact')

    // Custom serialize override with standard() fallback.
    const { mcp: custom, lastRequest: lastCustom } = await openApi(spec, {
      serialization: {
        serialize: ({ location, name, value }, standard) =>
          location === 'query' && name === 'pipes' && Array.isArray(value)
            ? [`pipes=${value.join(';')}`]
            : standard()
      }
    })
    await custom.send('search', {
      query: { filter: { status: 'open' }, pipes: ['x', 'y'] }
    })
    expect(lastCustom().query).toBe('filter%5Bstatus%5D=open&pipes=x;y')
  })

  it('percent-encodes parameter names in matrix path serialization', async () => {
    const spec = doc({
      '/items/{my key}': {
        get: {
          operationId: 'getByKey',
          parameters: [
            {
              name: 'my key',
              in: 'path',
              required: true,
              style: 'matrix',
              explode: true,
              schema: { type: 'array', items: { type: 'string' } }
            }
          ]
        }
      }
    })
    const { mcp, lastRequest } = await openApi(spec)
    await mcp.send('getByKey', { path: { 'my key': ['a', 'b'] } })
    expect(lastRequest().path).toBe('/items/;my%20key=a;my%20key=b')
  })
})
