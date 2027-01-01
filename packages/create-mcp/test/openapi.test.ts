import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadOpenApi, parseOpenApi } from '../src/openapi.js'

const FIXTURES = fileURLToPath(new URL('fixtures/', import.meta.url))

describe('parseOpenApi', () => {
  it("reads a JSON document's first server", () => {
    const document = parseOpenApi(
      'spec.json',
      JSON.stringify({ openapi: '3.1.0', servers: [{ url: 'https://api.acme.com/v1/' }] })
    )
    expect(document).toMatchObject({ fileName: 'openapi.json', baseUrl: 'https://api.acme.com/v1' })
  })

  it("reads a Swagger document's host and base path", () => {
    const json = parseOpenApi(
      'spec.json',
      JSON.stringify({ swagger: '2.0', host: 'api.acme.com', basePath: '/v2', schemes: ['http'] })
    )
    expect(json.baseUrl).toBe('http://api.acme.com/v2')
    const yaml = parseOpenApi('spec.yaml', 'swagger: "2.0"\nhost: api.acme.com\nbasePath: /v2\n')
    expect(yaml).toMatchObject({ fileName: 'openapi.yaml', baseUrl: 'https://api.acme.com/v2' })
  })

  it("reads a YAML document's first server", () => {
    const document = parseOpenApi(
      'spec.yaml',
      'openapi: 3.1.0\nservers:\n  # production\n  - url: "https://api.acme.com"\n'
    )
    expect(document.baseUrl).toBe('https://api.acme.com')
    const flow = parseOpenApi(
      'spec.yaml',
      'openapi: 3.1.0\nservers: [{ url: https://api.acme.com }]\n'
    )
    expect(flow.baseUrl).toBe('https://api.acme.com')
  })

  it('takes a relative or missing server from where the document was downloaded', () => {
    const relative = '{"openapi":"3.1.0","servers":[{"url":"/v1"}]}'
    const downloaded = { baseUrlInferred: true }
    expect(parseOpenApi('https://api.acme.com/docs/openapi.json', relative)).toMatchObject({
      ...downloaded,
      baseUrl: 'https://api.acme.com/v1'
    })
    expect(parseOpenApi('https://api.acme.com/openapi.json', '{"openapi":"3.1.0"}')).toMatchObject({
      ...downloaded,
      baseUrl: 'https://api.acme.com'
    })
    expect(
      parseOpenApi('https://api.acme.com/swagger.yaml', 'swagger: "2.0"\nbasePath: /v2\n')
    ).toMatchObject({ ...downloaded, baseUrl: 'https://api.acme.com/v2' })
    expect(parseOpenApi('./openapi.json', relative).baseUrl).toBeUndefined()
  })

  it('lists its operations, without the deprecated ones', () => {
    const { operations } = parseOpenApi(
      'spec.yaml',
      [
        'openapi: 3.1.0',
        'paths:',
        '  /tickets:',
        '    parameters: []',
        '    get: { operationId: listTickets }',
        '    post: {}',
        '    delete: { deprecated: true }',
        ''
      ].join('\n')
    )
    expect(operations).toEqual([
      { method: 'get', path: '/tickets', operationId: 'listTickets' },
      { method: 'post', path: '/tickets', operationId: undefined }
    ])
  })

  it('lists the files its references name', () => {
    const { externalRefs } = parseOpenApi(
      'spec.yaml',
      [
        'openapi: 3.1.0',
        'components:',
        '  schemas:',
        "    A: { $ref: './schemas.yaml#/A' }",
        "    B: { $ref: './schemas.yaml#/B' }",
        "    C: { $ref: '#/components/schemas/A' }",
        ''
      ].join('\n')
    )
    expect(externalRefs).toEqual(['./schemas.yaml'])
  })

  it('leaves out a server URL that is relative or has variables', () => {
    expect(parseOpenApi('a', 'openapi: 3.1.0\nservers:\n  - url: /v1\n').baseUrl).toBeUndefined()
    expect(
      parseOpenApi('b', '{"openapi":"3.1.0","servers":[{"url":"https://{region}.acme.com"}]}')
        .baseUrl
    ).toBeUndefined()
  })

  it('refuses what is not an OpenAPI document', () => {
    expect(() => parseOpenApi('a.json', '{"name":"x"}')).toThrow('is not an OpenAPI document')
    expect(() => parseOpenApi('a.json', '{"openapi":')).toThrow('is not valid JSON')
    expect(() => parseOpenApi('a.yaml', 'name: x\n')).toThrow('is not an OpenAPI document')
    expect(() => parseOpenApi('a.yaml', 'openapi: [\n')).toThrow('is not valid YAML')
  })
})

describe('loadOpenApi', () => {
  it('reads a file relative to the working directory', async () => {
    const document = await loadOpenApi('tickets.openapi.yaml', FIXTURES)
    expect(document).toMatchObject({
      source: 'tickets.openapi.yaml',
      fileName: 'openapi.yaml',
      baseUrl: 'https://api.tickets.example/v1'
    })
  })

  it('downloads a URL', async () => {
    const requested: Array<string> = []
    const document = await loadOpenApi('https://api.acme.com/openapi.json', '/', async (input) => {
      requested.push(typeof input === 'string' ? input : 'not a string')
      return Response.json({ openapi: '3.1.0', servers: [{ url: 'https://api.acme.com' }] })
    })
    expect(requested).toEqual(['https://api.acme.com/openapi.json'])
    expect(document).toMatchObject({ fileName: 'openapi.json', baseUrl: 'https://api.acme.com' })
  })

  it('names what failed', async () => {
    await expect(
      loadOpenApi(
        'https://api.acme.com/openapi.json',
        '/',
        async () => new Response('gone', { status: 404, statusText: 'Not Found' })
      )
    ).rejects.toThrow("Couldn't download https://api.acme.com/openapi.json: 404 Not Found")
    await expect(loadOpenApi('missing.yaml', '/nowhere')).rejects.toThrow(
      "Couldn't read missing.yaml"
    )
  })
})
