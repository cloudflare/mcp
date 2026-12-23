import { Validator } from '@cfworker/json-schema'
import type { Schema } from '@cfworker/json-schema'
import type { JSONValue } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { tools as generatedTools } from '../src/generated/forge-mcp'
import type { Tool } from '../src/generated/forge-mcp/_/tool'
import { cloudflareTool } from '../src/forge-tools/cloudflare'
import { FORGE_ACCOUNT_ID_DESCRIPTION } from '../src/forge-tools/policy'
import { slimForgeTool } from '../src/forge-tools/slim-schema'
import { TOOLSET_IDS, filterToolsForToolsets } from '../src/tools/toolsets'

const listedTools = generatedTools
  .map(cloudflareTool)
  .map(({ outputSchema: _outputSchema, ...tool }) => tool)

function collectDefRefs(node: unknown, refs: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectDefRefs(item, refs)
    }
    return
  }
  if (!node || typeof node !== 'object') {
    return
  }
  const record = node as Record<string, unknown>
  if (typeof record.$ref === 'string' && record.$ref.startsWith('#/$defs/')) {
    refs.add(record.$ref.slice('#/$defs/'.length))
  }
  for (const val of Object.values(record)) {
    collectDefRefs(val, refs)
  }
}

function assertDefsIntegrity(schema: Record<string, unknown>): {
  refs: Set<string>
  defs: Record<string, unknown>
} {
  const defs =
    schema.$defs && typeof schema.$defs === 'object' && !Array.isArray(schema.$defs)
      ? (schema.$defs as Record<string, unknown>)
      : {}
  const { $defs: _defs, ...body } = schema
  const refs = new Set<string>()
  collectDefRefs(body, refs)
  for (const defVal of Object.values(defs)) {
    collectDefRefs(defVal, refs)
  }
  for (const ref of refs) {
    expect(ref in defs, `dangling $ref #/$defs/${ref}`).toBe(true)
  }
  for (const defName of Object.keys(defs)) {
    expect(refs.has(defName), `unreferenced $defs entry ${defName}`).toBe(true)
  }
  return { refs, defs }
}

function syntheticTool(inputSchema: Tool['inputSchema']): Omit<Tool, 'outputSchema'> {
  return {
    ...listedTools[0],
    name: 'synthetic_tool',
    title: 'Synthetic',
    description: 'Synthetic tool.\n\nPOST /accounts/{account_id}/synthetic',
    inputSchema
  }
}

describe('slimForgeTool', () => {
  it('preserves annotations, account_id guidance, and HTTP method while shrinking schemas', () => {
    const d1 = listedTools.find((tool) => tool.name === 'd1_list')!
    const slim = slimForgeTool(d1)

    expect(slim.name).toBe('d1_list')
    expect(slim.title).toBe(d1.title)
    expect(slim.annotations).toEqual(d1.annotations)
    expect(slim.description).toContain('GET /accounts/{account_id}/d1/database')

    const pathProps = (
      slim.inputSchema.properties?.path as { properties?: Record<string, { description?: string }> }
    )?.properties
    expect(pathProps?.account_id?.description).toBe(FORGE_ACCOUNT_ID_DESCRIPTION)
  })

  it('unwraps hard-wrapped first paragraphs before truncating descriptions', () => {
    const shortWrapped = slimForgeTool({
      ...syntheticTool({ type: 'object', properties: {} }),
      description: 'Lists all zones\nin your account.\n\nSecond paragraph.\n\nGET /zones'
    })
    expect(shortWrapped.description).toBe('Lists all zones in your account. (GET /zones)')

    const longWrapped = slimForgeTool({
      ...syntheticTool({ type: 'object', properties: {} }),
      description:
        'Lists, searches, sorts, and filters your zones. Listing zones across more than 500 accounts\nis currently not allowed.\n\nGET /zones'
    })
    expect(longWrapped.description).toContain('500 accounts is ')
    expect(longWrapped.description).toMatch(/… \(GET \/zones\)$/)

    const zonesList = listedTools.find((tool) => tool.name === 'zones_list')!
    const slimZones = slimForgeTool(zonesList)
    expect(slimZones.description).toContain('500 accounts is ')
    expect(slimZones.description).toMatch(/… \(GET \/zones\)$/)

    const legacyUpdate = listedTools.find((tool) => tool.name === 'workers_legacy_scripts_update')!
    const slimLegacy = slimForgeTool(legacyUpdate)
    expect(slimLegacy.description).toContain('module-based Workers, use')
    expect(slimLegacy.description).toContain('This method is deprecated.')
    expect(slimLegacy.description).toMatch(
      /\(PUT \/accounts\/\{account_id\}\/workers\/scripts\/\{script_name\}\)$/
    )
  })

  it('preserves user confirmation and deprecation notices on every generated tool', () => {
    let confirmChecked = 0
    let deprecatedChecked = 0
    for (const tool of listedTools) {
      const rawDescription = String(tool.description ?? '')
      const slim = slimForgeTool(tool)
      const slimDescription = String(slim.description ?? '')
      if (rawDescription.includes('Confirm with the user')) {
        confirmChecked++
        expect(slimDescription, `${tool.name}: dropped "Confirm with the user" notice`).toContain(
          'Confirm with the user'
        )
      }
      if (rawDescription.includes('This method is deprecated')) {
        deprecatedChecked++
        expect(
          slimDescription,
          `${tool.name}: dropped "This method is deprecated" notice`
        ).toContain('This method is deprecated')
      }
      expect(
        slimDescription,
        `${tool.name}: duplicate spaces or periods in "${slimDescription}"`
      ).not.toMatch(/\s{2,}|\.\.(?!\.)/)
    }
    expect(confirmChecked).toBeGreaterThan(200)
    expect(deprecatedChecked).toBeGreaterThan(30)

    const d1Delete = slimForgeTool(listedTools.find((tool) => tool.name === 'd1_delete')!)
    expect(d1Delete.description).toContain('Confirm with the user before calling this tool.')
    expect(d1Delete.description).toContain('permanently deletes the D1 database')

    const syntheticNoPeriod = slimForgeTool({
      ...syntheticTool({ type: 'object', properties: {} }),
      description:
        'Delete a test resource\n\nConfirm with the user before calling this tool. Cannot be undone.\n\nThis method is deprecated.\n\nDELETE /accounts/{account_id}/test'
    })
    expect(syntheticNoPeriod.description).toBe(
      'Delete a test resource. Confirm with the user before calling this tool. Cannot be undone. This method is deprecated. (DELETE /accounts/{account_id}/test)'
    )
  })

  it('merges discriminated object unions without dropping discriminator enum values', () => {
    const dnsCreate = listedTools.find((tool) => tool.name === 'dns_records_create')!
    const rawLen = JSON.stringify(dnsCreate).length
    const slim = slimForgeTool(dnsCreate)
    const slimLen = JSON.stringify(slim).length

    expect(slimLen).toBeLessThan(rawLen * 0.25)
    const body = slim.inputSchema.properties?.body as {
      type?: string
      properties?: Record<
        string,
        {
          enum?: Array<string>
          type?: string
          properties?: Record<string, { anyOf?: Array<{ type?: string }>; type?: string }>
        }
      >
    }
    expect(body.type).toBe('object')
    expect(body.properties?.type?.enum).toContain('A')
    expect(body.properties?.type?.enum).toContain('CNAME')
    expect(body.properties?.type?.enum).toContain('TXT')
    expect(body.properties?.type?.enum).toContain('SRV')
    expect(body.properties?.data?.type).toBe('object')
    expect(body.properties?.data?.properties?.priority?.type).toBe('number')
    expect(body.properties?.data?.properties?.target?.type).toBe('string')
    expect(body.properties?.data?.properties?.flags?.anyOf).toEqual(
      expect.arrayContaining([{ type: 'number' }, { type: 'string' }])
    )
  })

  it('keeps recursive schemas valid and prunes unreferenced $defs', () => {
    const o11y = listedTools.find((tool) => tool.name === 'o11y_telemetry_query')!
    const slim = slimForgeTool(o11y)
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(o11y).length * 0.5)

    const { refs, defs } = assertDefsIntegrity(slim.inputSchema as Record<string, unknown>)
    expect(Object.keys(defs)).toContain('workers-observability_filter_node')
    expect(refs.has('workers-observability_filter_node')).toBe(true)

    const synthetic = syntheticTool({
      type: 'object',
      properties: {
        body: {
          type: 'object',
          properties: {
            root: { $ref: '#/$defs/Node' },
            meta: { $ref: '#/$defs/SingleUse' }
          }
        }
      },
      $defs: {
        Node: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            children: { type: 'array', items: { $ref: '#/$defs/Node' } }
          }
        },
        SingleUse: {
          type: 'object',
          properties: { tag: { type: 'string' } }
        },
        Unused: {
          type: 'object',
          properties: { dead: { type: 'boolean' } }
        }
      }
    })
    const slimSynthetic = slimForgeTool(synthetic)
    const syntheticIntegrity = assertDefsIntegrity(
      slimSynthetic.inputSchema as Record<string, unknown>
    )
    expect(Object.keys(syntheticIntegrity.defs)).toEqual(['Node'])
    expect('Unused' in syntheticIntegrity.defs).toBe(false)
    expect('SingleUse' in syntheticIntegrity.defs).toBe(false)
    const bodyProps = (
      slimSynthetic.inputSchema.properties?.body as {
        properties?: Record<string, Record<string, unknown>>
      }
    )?.properties
    expect(bodyProps?.meta).toEqual({ type: 'object', properties: { tag: { type: 'string' } } })
  })

  it('does not stack-overflow on self-referential or mutually recursive unions', () => {
    const selfRecursive = syntheticTool({
      type: 'object',
      properties: {
        body: { $ref: '#/$defs/Cycle' }
      },
      $defs: {
        Cycle: {
          anyOf: [
            { $ref: '#/$defs/Cycle' },
            { type: 'object', properties: { value: { type: 'string' } } }
          ]
        }
      }
    })
    const slimSelf = slimForgeTool(selfRecursive)
    const selfIntegrity = assertDefsIntegrity(slimSelf.inputSchema as Record<string, unknown>)
    expect(Object.keys(selfIntegrity.defs)).toEqual(['Cycle'])

    const mutualRecursive = syntheticTool({
      type: 'object',
      properties: {
        body: {
          oneOf: [{ $ref: '#/$defs/NodeA' }, { $ref: '#/$defs/NodeB' }]
        }
      },
      $defs: {
        NodeA: {
          oneOf: [
            { $ref: '#/$defs/NodeB' },
            { type: 'object', properties: { a: { type: 'string' } } }
          ]
        },
        NodeB: {
          oneOf: [
            { $ref: '#/$defs/NodeA' },
            { type: 'object', properties: { b: { type: 'number' } } }
          ]
        }
      }
    })
    const slimMutual = slimForgeTool(mutualRecursive)
    const mutualIntegrity = assertDefsIntegrity(slimMutual.inputSchema as Record<string, unknown>)
    expect(Object.keys(mutualIntegrity.defs).sort()).toEqual(['NodeA', 'NodeB'])
  })

  it('preserves sibling properties and required fields when merging unions', () => {
    const unionBranches: Array<JSONValue> = [
      {
        type: 'object',
        properties: {
          kind: { const: 'alpha', type: 'string' },
          alphaValue: { type: 'string' }
        },
        required: ['kind', 'alphaValue']
      },
      {
        type: 'object',
        properties: {
          kind: { const: 'beta', type: 'string' },
          betaValue: { type: 'number' }
        },
        required: ['kind', 'betaValue']
      }
    ]

    const propsFirst = slimForgeTool(
      syntheticTool({
        type: 'object',
        properties: {
          body: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string' }
            },
            required: ['id'],
            oneOf: unionBranches
          }
        }
      })
    )

    const unionFirst = slimForgeTool(
      syntheticTool({
        type: 'object',
        properties: {
          body: {
            oneOf: unionBranches,
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string' }
            },
            required: ['id']
          }
        }
      })
    )

    for (const slim of [propsFirst, unionFirst]) {
      const body = slim.inputSchema.properties?.body as {
        type?: string
        properties?: Record<string, Record<string, unknown>>
        required?: Array<string>
      }
      expect(body.type).toBe('object')
      expect(body.properties?.id).toEqual({ type: 'string' })
      expect(body.properties?.kind).toEqual({ type: 'string', enum: ['alpha', 'beta'] })
      expect(body.properties?.alphaValue).toEqual({ type: 'string' })
      expect(body.properties?.betaValue).toEqual({ type: 'number' })
      expect(body.required).toEqual(expect.arrayContaining(['id', 'kind']))
    }
  })

  it('emits anyOf for differing union property variants and preserves nested object properties', () => {
    const tool = syntheticTool({
      type: 'object',
      properties: {
        body: {
          oneOf: [
            {
              type: 'object',
              properties: {
                kind: { const: 'a', type: 'string' },
                target: { type: 'string' },
                config: {
                  type: 'object',
                  properties: {
                    host: { type: 'string' },
                    port: { type: 'integer' }
                  }
                },
                payload: {
                  type: 'object',
                  properties: {
                    code: { type: 'integer' }
                  }
                }
              },
              required: ['kind', 'target']
            },
            {
              type: 'object',
              properties: {
                kind: { const: 'b', type: 'string' },
                target: { type: 'number' },
                config: {
                  type: 'object',
                  properties: {
                    url: { type: 'string' }
                  }
                },
                payload: { type: 'object' }
              },
              required: ['kind', 'target']
            },
            {
              type: 'object',
              properties: {
                kind: { const: 'c', type: 'string' },
                target: { type: 'string' },
                config: {
                  type: 'object',
                  properties: {
                    host: { type: 'string' },
                    port: { type: 'integer' }
                  }
                },
                payload: { type: 'string' }
              },
              required: ['kind', 'target']
            }
          ]
        }
      }
    })

    const slim = slimForgeTool(tool)
    const body = slim.inputSchema.properties?.body as {
      properties?: Record<string, Record<string, unknown>>
    }

    expect(body.properties?.target).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }]
    })
    expect(body.properties?.config).toEqual({
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer' },
        url: { type: 'string' }
      }
    })
    expect(body.properties?.payload).toEqual({
      anyOf: [
        { type: 'object', properties: { code: { type: 'integer' } } },
        { type: 'object' },
        { type: 'string' }
      ]
    })

    const validator = new Validator(slim.inputSchema as Schema, '2020-12')
    expect(
      validator.validate({
        body: {
          kind: 'a',
          target: 'example.com',
          config: { host: 'a', port: 443 },
          payload: { code: 200 }
        }
      }).valid
    ).toBe(true)
    expect(
      validator.validate({
        body: { kind: 'b', target: 42, config: { url: 'https://example.com' }, payload: {} }
      }).valid
    ).toBe(true)
    expect(
      validator.validate({
        body: { kind: 'c', target: 'ok', payload: 'raw-text' }
      }).valid
    ).toBe(true)
    expect(
      validator.validate({
        body: { kind: 'a', target: true }
      }).valid
    ).toBe(false)
  })

  it('slashes direct catalog and curated toolset payload sizes substantially', () => {
    const slimmed = listedTools.map(slimForgeTool)
    for (const tool of slimmed) {
      assertDefsIntegrity(tool.inputSchema as Record<string, unknown>)
    }
    const rawTotal = JSON.stringify(listedTools).length
    const slimTotal = JSON.stringify(slimmed).length
    const fullBudget = Math.floor(rawTotal * 0.55)
    expect(
      slimTotal,
      `full catalog slim payload is ${slimTotal} bytes (+${slimTotal - fullBudget} over ${fullBudget}-byte budget / 55% of ${rawTotal} raw bytes)`
    ).toBeLessThan(fullBudget)

    const byToolset = new Map<string, number>()
    for (const id of TOOLSET_IDS) {
      const subset = filterToolsForToolsets(slimmed, [id])
      byToolset.set(id, JSON.stringify(subset).length)
    }
    const packBudgets: ReadonlyArray<readonly [string, number]> = [
      ['core', 105_000],
      ['security', 140_000],
      ['dns', 75_000],
      ['workers', 140_000]
    ]
    for (const [id, budget] of packBudgets) {
      const actual = byToolset.get(id)!
      expect(
        actual,
        `toolset "${id}" slim payload is ${actual} bytes (+${actual - budget} bytes over ${budget}-byte budget)`
      ).toBeLessThan(budget)
    }
  })
})
