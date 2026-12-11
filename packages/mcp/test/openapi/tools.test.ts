import { describe, expect, it } from 'vitest'
import { byOperationId } from '../../src/openapi/index.js'
import { INVALID_TOOL_ARGS, doc, errorOf, objectOf, openApi } from './harness.js'

describe('tool naming', () => {
  it('escapes operationIds with . by default and supports _ and - escapes', async () => {
    const spec = doc({
      '/a': { get: { operationId: 'projects/get' } },
      '/b': { get: { operationId: 'CreateAccount' } },
      '/c': { get: { operationId: 'notes.create' } },
      '/d': { get: { operationId: 'domains-list' } },
      '/e': { get: { operationId: 'list_join_requests' } },
      '/f': { get: { operationId: 'generated:get:/ping' } }
    })
    expect((await (await openApi(spec)).mcp.tools()).map((t) => t.name)).toEqual([
      'projects.2Fget',
      'CreateAccount',
      'notes..create',
      'domains-list',
      'list_join_requests',
      'generated.3Aget.3A.2Fping'
    ])
    expect(
      (await (await openApi(spec, { toolName: byOperationId('_') })).mcp.tools()).map((t) => t.name)
    ).toEqual([
      'projects_2Fget',
      'CreateAccount',
      'notes.create',
      'domains-list',
      'list__join__requests',
      'generated_3Aget_3A_2Fping'
    ])
    expect(
      (await (await openApi(spec, { toolName: byOperationId('-') })).mcp.tools()).map((t) => t.name)
    ).toEqual([
      'projects-2Fget',
      'CreateAccount',
      'notes.create',
      'domains--list',
      'list_join_requests',
      'generated-3Aget-3A-2Fping'
    ])
  })

  it.each(['.', '_', '-'] as const)(
    'maps distinct operationIds injectively without collisions (escape %s)',
    async (escape) => {
      const ids = [
        'a/b',
        'a.2Fb',
        'a_2Fb',
        'a-2Fb',
        'a.b',
        'a..b',
        'a_b',
        'a__b',
        'a-b',
        'a--b',
        'café',
        'cafe',
        'a b',
        'a.20b',
        'a_20b',
        'a-20b'
      ]
      const paths = Object.fromEntries(
        ids.map((id, i) => [`/op/${i}`, { get: { operationId: id } }])
      )
      const { mcp } = await openApi(doc(paths), { toolName: byOperationId(escape) })
      const names = (await mcp.tools()).map((t) => t.name)
      expect(new Set(names).size).toBe(ids.length)
      for (const name of names) {
        expect(name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/)
      }
    }
  )

  it('uses custom toolName(operation, endpoint) and routes calls to that operation', async () => {
    const named = byOperationId('_')
    const spec = doc({
      '/projects/{id}': {
        get: {
          operationId: 'projects/get',
          tags: ['projects'],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]
        }
      },
      '/status': {
        get: { operationId: 'getStatus' }
      }
    })
    const { mcp, lastRequest } = await openApi(spec, {
      toolName: (operation, { method, path }) =>
        operation.tags?.includes('projects')
          ? `acme_${named(operation)}`
          : `${method}${path.replaceAll(/[^A-Za-z0-9]+/g, '_')}`.replace(/_$/, '')
    })
    expect((await mcp.tools()).map((t) => t.name)).toEqual(['acme_projects_2Fget', 'get_status'])
    await mcp.send('acme_projects_2Fget', { path: { id: 'p1' } })
    expect(lastRequest().path).toBe('/projects/p1')
    await mcp.send('get_status')
    expect(lastRequest().path).toBe('/status')
  })
})

describe('tool listings, metadata and annotations', () => {
  it('lists operations in document and OpenAPI method order, resolves pathItem refs, and ignores webhooks', async () => {
    const spec = doc(
      {
        '/locks/{id}': {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          trace: { operationId: 'traceLock' },
          patch: { operationId: 'renewLock' },
          head: { operationId: 'headLock' },
          options: { operationId: 'lockOptions' },
          delete: { operationId: 'releaseLock' },
          post: { operationId: 'breakLock' },
          put: { operationId: 'acquireLock', summary: 'Acquire a lock' },
          get: { operationId: 'getLock' }
        },
        '/status': { $ref: '#/components/pathItems/Status' }
      },
      {
        webhooks: {
          ticketOpened: { post: { operationId: 'onTicketOpened' } }
        },
        components: {
          pathItems: {
            Status: { get: { operationId: 'getStatus' } }
          }
        }
      }
    )
    const { mcp } = await openApi(spec)
    const tools = await mcp.tools()
    expect(tools.map((t) => t.name)).toEqual([
      'getLock',
      'acquireLock',
      'breakLock',
      'releaseLock',
      'lockOptions',
      'headLock',
      'renewLock',
      'traceLock',
      'getStatus'
    ])

    const read = { readOnlyHint: true, openWorldHint: true }
    const replace = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true
    }
    const write = {
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
    const annotations = Object.fromEntries(tools.map((t) => [t.name, t.annotations]))
    expect(annotations).toEqual({
      getLock: read,
      acquireLock: { title: 'Acquire a lock', ...replace },
      breakLock: write,
      releaseLock: replace,
      lockOptions: read,
      headLock: read,
      renewLock: write,
      traceLock: read,
      getStatus: read
    })

    // Custom annotations override.
    const { mcp: customMcp } = await openApi(spec, {
      annotations: (_op, { method }, defaults) =>
        method === 'post' ? { ...defaults, readOnlyHint: true } : defaults
    })
    expect((await customMcp.tool('breakLock')).annotations).toEqual({
      ...write,
      readOnlyHint: true
    })
  })

  it('builds descriptions from deprecated, summary, description, method and path', async () => {
    const spec = doc({
      '/a': {
        get: {
          operationId: 'full',
          summary: 'Get item',
          description: 'Returns one item.'
        }
      },
      '/b': {
        get: {
          operationId: 'old',
          deprecated: true,
          summary: 'Old endpoint',
          description: 'Use /a instead.'
        }
      },
      '/c': { get: { operationId: 'bare' } }
    })
    const { mcp } = await openApi(spec)
    expect((await mcp.tool('full')).description).toBe('Get item\n\nReturns one item.\n\nGET /a')
    expect((await mcp.tool('old')).description).toBe(
      'Deprecated.\n\nOld endpoint\n\nUse /a instead.\n\nGET /b'
    )
    expect((await mcp.tool('bare')).description).toBe('GET /c')
  })

  it('groups parameters by location, merges path-level parameters with operation overrides, and marks deprecated ones', async () => {
    const spec = doc(
      {
        '/workspaces/{workspace}/tickets': {
          parameters: [
            { $ref: '#/components/parameters/workspace' },
            {
              name: 'state',
              in: 'query',
              description: 'Path default.',
              schema: { type: 'string', enum: ['open', 'closed'] }
            }
          ],
          get: {
            operationId: 'listTickets',
            parameters: [
              // Overrides the path-level query parameter with the same name.
              {
                name: 'state',
                in: 'query',
                description: 'Operation override.',
                schema: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' }
              },
              {
                name: 'sort',
                in: 'query',
                deprecated: true,
                description: 'Sort field.',
                schema: { type: 'string' }
              }
            ]
          }
        }
      },
      {
        components: {
          parameters: {
            workspace: {
              name: 'workspace',
              in: 'path',
              required: true,
              description: 'Workspace slug.',
              schema: { type: 'string' }
            }
          }
        }
      }
    )
    const { mcp } = await openApi(spec)
    expect((await mcp.tool('listTickets')).inputSchema).toEqual({
      type: 'object',
      properties: {
        path: {
          type: 'object',
          properties: {
            workspace: { type: 'string', description: 'Workspace slug.' }
          },
          required: ['workspace'],
          additionalProperties: false
        },
        query: {
          type: 'object',
          properties: {
            state: {
              type: 'string',
              enum: ['open', 'closed', 'all'],
              default: 'open',
              description: 'Operation override.'
            },
            sort: { type: 'string', deprecated: true, description: 'Sort field.' }
          },
          additionalProperties: false
        }
      },
      required: ['path'],
      additionalProperties: false
    })
  })

  it('refuses unexpected arguments on parameterless operations without sending a request', async () => {
    const { mcp, requests } = await openApi(doc({ '/status': { get: { operationId: 'status' } } }))
    expect((await mcp.tool('status')).inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false
    })
    expect(errorOf(await mcp.call('status', { verbose: true }))).toMatch(INVALID_TOOL_ARGS)
    expect(requests).toHaveLength(0)
  })

  it('gives misplaced-argument hints when arguments are passed at the top level', async () => {
    const spec = doc({
      '/projects/{project}': {
        get: {
          operationId: 'getProject',
          parameters: [
            { name: 'project', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'Acme-Version', in: 'header', schema: { type: 'string' } }
          ]
        }
      }
    })
    const { mcp, requests } = await openApi(spec)
    const text = errorOf(
      await mcp.call('getProject', { project: 'rocket', 'Acme-Version': '2026-12-01' })
    )
    expect(text).toContain('project goes in path: { "path": { "project": … } }.')
    expect(text).toContain('Acme-Version goes in headers: { "headers": { "Acme-Version": … } }.')
    expect(requests).toHaveLength(0)
  })

  it('lists TRACE operations and returns an error without sending a request', async () => {
    const { mcp, requests } = await openApi(
      doc({ '/lock': { trace: { operationId: 'traceLock' } } })
    )
    expect(errorOf(await mcp.call('traceLock'))).toMatch(/TRACE/)
    expect(requests).toHaveLength(0)
  })
})

describe('schema conversion', () => {
  it('builds $defs closure for components, dotted names, recursive refs, chained refs, collisions and JSON Pointer escapes', async () => {
    const spec = doc(
      {
        '/items': {
          post: {
            operationId: 'createItem',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      node: { $ref: '#/components/schemas/com.acme.v1.Node' },
                      alias: {
                        $ref: '#/components/schemas/NodeAlias',
                        description: 'Aliased node'
                      },
                      escaped: { $ref: '#/components/schemas/a~1b~0c' },
                      colliding: { $ref: '#/components/schemas/a_b_c' },
                      indexed: { $ref: '#/components/schemas/Tuple/prefixItems/0' }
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
            'com.acme.v1.Node': {
              type: 'object',
              properties: {
                name: { type: 'string' },
                parent: { $ref: '#/components/schemas/com.acme.v1.Node' }
              }
            },
            NodeAlias: { $ref: '#/components/schemas/com.acme.v1.Node' },
            'a/b~c': { type: 'string' },
            a_b_c: { type: 'integer' },
            Tuple: { type: 'array', prefixItems: [{ type: 'boolean' }] }
          }
        }
      }
    )
    const { mcp, lastRequest } = await openApi(spec)
    const { inputSchema } = await mcp.tool('createItem')
    const defs = objectOf(inputSchema.$defs)
    expect(Object.keys(defs).sort()).toEqual([
      'NodeAlias',
      'a_b_c',
      'a_b_c_2',
      'com.acme.v1.Node',
      'components_schemas_Tuple_prefixItems_0'
    ])
    expect(defs['com.acme.v1.Node']).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
        parent: { $ref: '#/$defs/com.acme.v1.Node' }
      }
    })
    const bodyProps = objectOf(objectOf(inputSchema.properties?.body).properties)
    expect(bodyProps.alias).toEqual({
      $ref: '#/$defs/NodeAlias',
      description: 'Aliased node'
    })
    await mcp.send('createItem', {
      body: {
        node: { name: 'child', parent: { name: 'root' } },
        alias: { name: 'via-alias' },
        escaped: 'ok',
        colliding: 42,
        indexed: true
      }
    })
    expect(lastRequest().json()).toEqual({
      node: { name: 'child', parent: { name: 'root' } },
      alias: { name: 'via-alias' },
      escaped: 'ok',
      colliding: 42,
      indexed: true
    })
  })

  it('strips readOnly properties (direct and via $ref) from inputs and preserves allOf required fields', async () => {
    const spec = doc(
      {
        '/users': {
          post: {
            operationId: 'createUser',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    allOf: [
                      { $ref: '#/components/schemas/Base' },
                      {
                        type: 'object',
                        required: ['id', 'login', 'password', 'inherited'],
                        properties: {
                          id: { type: 'integer', readOnly: true },
                          created_at: { $ref: '#/components/schemas/Timestamp' },
                          login: { type: 'string' },
                          password: { type: 'string', writeOnly: true }
                        }
                      }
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
            Base: {
              type: 'object',
              properties: { inherited: { type: 'string' } }
            },
            Timestamp: { type: 'string', format: 'date-time', readOnly: true }
          }
        }
      }
    )
    const { mcp, lastRequest } = await openApi(spec)
    const body = objectOf((await mcp.tool('createUser')).inputSchema.properties?.body)
    const branches = Array.isArray(body.allOf) ? body.allOf : []
    const userBranch = objectOf(branches[1])
    expect(userBranch.required).toEqual(['login', 'password', 'inherited'])
    expect(Object.keys(objectOf(userBranch.properties))).toEqual(['login', 'password'])
    await mcp.send('createUser', {
      body: { login: 'ada', password: 'secret', inherited: 'yes' }
    })
    expect(lastRequest().json()).toEqual({ login: 'ada', password: 'secret', inherited: 'yes' })
  })

  it('drops OpenAPI-only keywords and extensions while preserving valid patterns and enums', async () => {
    const spec = doc(
      {
        '/labels': {
          post: {
            operationId: 'createLabel',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    discriminator: { propertyName: 'kind' },
                    xml: { name: 'label' },
                    externalDocs: { url: 'https://docs.example.test' },
                    'x-custom': true,
                    required: ['name'],
                    properties: {
                      name: {
                        type: 'string',
                        pattern: String.raw`^[a-zA-Z0-9_\-:]+$`,
                        maxLength: 50
                      },
                      code: { type: 'string', pattern: String.raw`^\p{Lu}+$` },
                      status: {
                        allOf: [{ type: 'string' }, { enum: ['ACTIVE', 'ARCHIVED'] }]
                      },
                      fallback: {
                        anyOf: [{ $ref: '#/components/schemas/Fallback' }, { type: 'null' }]
                      }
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
            Fallback: {
              type: 'object',
              required: ['mode'],
              properties: { mode: { type: 'string', enum: ['auto', 'last'] } }
            }
          }
        }
      }
    )
    const { mcp, requests, lastRequest, clear } = await openApi(spec)
    const listed = JSON.stringify(await mcp.tools())
    for (const dropped of ['"x-custom"', '"discriminator"', '"xml"', '"externalDocs"']) {
      expect(listed).not.toContain(dropped)
    }
    const bodyProps = objectOf(
      objectOf((await mcp.tool('createLabel')).inputSchema.properties?.body).properties
    )
    expect(bodyProps.name).toEqual({
      type: 'string',
      pattern: String.raw`^[a-zA-Z0-9_\-:]+$`,
      maxLength: 50
    })
    expect(bodyProps.code).toEqual({ type: 'string', pattern: String.raw`^\p{Lu}+$` })

    await mcp.send('createLabel', {
      body: { name: 'env:prod', code: 'ÉA', status: 'ACTIVE', fallback: null }
    })
    expect(lastRequest().json()).toEqual({
      name: 'env:prod',
      code: 'ÉA',
      status: 'ACTIVE',
      fallback: null
    })

    // Valid pattern, enum, and anyOf constraints validate and send no request on failure.
    clear()
    for (const invalid of [
      { name: 'bad space' },
      { name: 'ok', code: 'lower' },
      { name: 'ok', status: 'UNKNOWN' },
      { name: 'ok', fallback: { mode: 'first' } }
    ]) {
      expect(errorOf(await mcp.call('createLabel', { body: invalid }))).toMatch(INVALID_TOOL_ARGS)
    }
    expect(requests).toHaveLength(0)
  })

  it('respects explicit readOnly: false overrides, prunes outer allOf required, and supports schemaDirection: keep', async () => {
    const spec = doc(
      {
        '/records': {
          post: {
            operationId: 'createRecord',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    allOf: [{ $ref: '#/components/schemas/Base' }],
                    required: ['id', 'custom_ts', 'name'],
                    properties: {
                      custom_ts: { $ref: '#/components/schemas/Timestamp', readOnly: false },
                      name: { type: 'string' }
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
            Base: {
              type: 'object',
              properties: { id: { type: 'integer', readOnly: true } }
            },
            Timestamp: { type: 'string', format: 'date-time', readOnly: true }
          }
        }
      }
    )

    // Default 'strip': id pruned from outer required, custom_ts kept via readOnly: false override.
    const { mcp } = await openApi(spec)
    const strippedBody = objectOf((await mcp.tool('createRecord')).inputSchema.properties?.body)
    expect(strippedBody.required).toEqual(['custom_ts', 'name'])
    expect(Object.keys(objectOf(strippedBody.properties))).toEqual(['custom_ts', 'name'])

    // Opt-in 'keep': readOnly properties and required entries stay intact.
    const { mcp: keptMcp } = await openApi(spec, { schemaDirection: 'keep' })
    const keptBody = objectOf((await keptMcp.tool('createRecord')).inputSchema.properties?.body)
    expect(keptBody.required).toEqual(['id', 'custom_ts', 'name'])
  })

  it('prunes sibling required on $ref and strips allOf-wrapped readOnly properties', async () => {
    const spec = doc(
      {
        '/items': {
          post: {
            operationId: 'createItem',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    $ref: '#/components/schemas/ItemBase',
                    required: ['id', 'created_at', 'title']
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
            ReadOnlyTimestamp: { type: 'string', readOnly: true },
            ItemBase: {
              type: 'object',
              properties: {
                id: { type: 'integer', readOnly: true },
                created_at: {
                  allOf: [{ $ref: '#/components/schemas/ReadOnlyTimestamp' }],
                  description: 'Creation timestamp'
                },
                title: { type: 'string' }
              }
            }
          }
        }
      }
    )
    const { mcp } = await openApi(spec)
    const tool = await mcp.tool('createItem')
    const body = objectOf(tool.inputSchema.properties?.body)
    const baseDef = objectOf(objectOf(tool.inputSchema.$defs).ItemBase)
    expect(body.required).toEqual(['title'])
    expect(Object.keys(objectOf(baseDef.properties))).toEqual(['title'])
  })
})
