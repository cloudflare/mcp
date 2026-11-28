import type { JSONObject } from '@modelcontextprotocol/server'
import { Validator, type Schema } from '@cfworker/json-schema'
import { describe, expect, it } from 'vitest'
import { operation, tools } from '../src/generated/forge-mcp'
import { OPERATION, type Tool } from '../src/generated/forge-mcp/_/tool'
import { cloudflareTool, permissionsOf } from '../src/forge-tools/cloudflare'
import {
  ACCOUNT_OR_ZONE_ID_DESCRIPTION,
  FORGE_ACCOUNT_ID_DESCRIPTION
} from '../src/forge-tools/policy'

/** A generated tool for `path`, with every path parameter required. */
function generated(path: string, extensions?: JSONObject): Tool {
  const keys = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!)
  return {
    name: 'example',
    description: 'Example.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'object',
          properties: Object.fromEntries(keys.map((key) => [key, { type: 'string' }])),
          required: keys
        }
      },
      required: ['path']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    [OPERATION]: {
      method: 'GET',
      path,
      pathOf: (values) =>
        path.replace(/\{([^}]+)\}/g, (_, key: string) => encodeURIComponent(String(values[key]))),
      ...(extensions && { extensions })
    }
  }
}

/** The `path` argument of `tool`'s input schema. */
function pathOf(tool: Tool): {
  properties: Record<string, unknown>
  required?: string[]
} {
  return tool.inputSchema.properties?.path as {
    properties: Record<string, unknown>
    required?: string[]
  }
}

describe('the Cloudflare policy for generated tools', () => {
  it('makes path.account_id optional with one description', () => {
    const tool = cloudflareTool(generated('/accounts/{account_id}/workers/scripts/{script_name}'))

    expect(tool.inputSchema.properties?.path).toEqual({
      type: 'object',
      properties: {
        account_id: { type: 'string', description: FORGE_ACCOUNT_ID_DESCRIPTION },
        script_name: { type: 'string' }
      },
      required: ['script_name']
    })
    expect(tool.inputSchema.required).toEqual(['path'])
  })

  it('makes path optional when the account was its only required parameter', () => {
    const tool = cloudflareTool(generated('/accounts/{account_id}/d1/database'))

    expect(tool.inputSchema.properties?.path).not.toHaveProperty('required')
    expect(tool.inputSchema).not.toHaveProperty('required')
  })

  it('keeps a merged path’s account_or_zone and makes its account_or_zone_id optional', () => {
    const merged = generated('/{account_or_zone}/{account_or_zone_id}/access/apps')
    const path = pathOf(cloudflareTool(merged))

    expect(path.properties.account_or_zone).toBe(pathOf(merged).properties.account_or_zone)
    expect(path.properties.account_or_zone_id).toEqual({
      type: 'string',
      description: ACCOUNT_OR_ZONE_ID_DESCRIPTION
    })
    expect(path.required).toEqual(['account_or_zone'])
  })

  it('gets the two values of account_or_zone from the document (cloudflare/forge#59)', () => {
    const merged = tools.filter((tool) => operation(tool).path.startsWith('/{account_or_zone}/'))

    expect(merged.length).toBeGreaterThan(0)
    for (const tool of merged) {
      expect(pathOf(tool).properties.account_or_zone).toMatchObject({
        type: 'string',
        enum: ['accounts', 'zones']
      })
    }
  })

  it('leaves other tools alone and keeps their operation', () => {
    const zone = generated('/zones/{zone_id}/dns_records')
    const account = generated('/accounts/{account_id}/d1/database')

    expect(cloudflareTool(zone)).toBe(zone)
    expect(operation(cloudflareTool(account))).toBe(operation(account))
  })

  it('reads the permissions a method accepts', () => {
    expect(permissionsOf(generated('/a', { 'x-api-token-group': ['DNS Read'] }))).toEqual([
      'DNS Read'
    ])
    expect(permissionsOf(generated('/a', { 'x-api-token-group': 'DNS Read' }))).toBeUndefined()
    expect(permissionsOf(generated('/a'))).toBeUndefined()
  })

  it('leaves no generated tool requiring an account', () => {
    const requiring = tools
      .map(cloudflareTool)
      .filter((tool) =>
        (tool.inputSchema.properties?.path ? (pathOf(tool).required ?? []) : []).some(
          (key) => key === 'account_id' || key === 'account_or_zone_id'
        )
      )

    expect(requiring.map((tool) => tool.name)).toEqual([])
  })

  describe('oneOf branches that only differ in their annotations', () => {
    /** A tool whose `path.app_id` is the union the spec gives an Access application. */
    function withAppId(appId: JSONObject): Tool {
      const tool = generated('/zones/{zone_id}/access/apps/{app_id}')
      const path = pathOf(tool)
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: { path: { ...path, properties: { ...path.properties, app_id: appId } } }
        }
      }
    }

    const duplicated: JSONObject = {
      oneOf: [
        { description: 'Identifier.', type: 'string' },
        { description: 'UUID.', type: 'string' }
      ]
    }

    it('collapses them into one branch that accepts a string', () => {
      const tool = cloudflareTool(withAppId(duplicated))

      expect(pathOf(tool).properties.app_id).toEqual({
        description: 'Identifier. / UUID.',
        type: 'string'
      })
      const validator = new Validator(tool.inputSchema as Schema)
      expect(
        validator.validate({ path: { zone_id: 'z', app_id: '023e105f4ecef8ad9ca31a8372d0c353' } })
          .valid
      ).toBe(true)
      expect(validator.validate({ path: { zone_id: 'z', app_id: 1 } }).valid).toBe(false)
    })

    it('did not accept any string before', () => {
      const validator = new Validator(withAppId(duplicated).inputSchema as Schema)

      expect(validator.validate({ path: { zone_id: 'z', app_id: 'abc' } }).valid).toBe(false)
    })

    it('keeps the branches that differ and the union around them', () => {
      const tool = cloudflareTool(
        withAppId({
          oneOf: [
            { description: 'A.', type: 'string' },
            { type: 'integer' },
            { description: 'B.', type: 'string' }
          ]
        })
      )

      expect(pathOf(tool).properties.app_id).toEqual({
        oneOf: [{ description: 'A. / B.', type: 'string' }, { type: 'integer' }]
      })
    })

    it('treats a different format or enum as a different branch', () => {
      const appId: JSONObject = {
        oneOf: [{ type: 'string', format: 'uuid' }, { type: 'string' }]
      }
      const tool = withAppId(appId)

      expect(cloudflareTool(tool)).toBe(tool)
    })

    it('leaves a tool without such a oneOf as is', () => {
      const tool = withAppId({ oneOf: [{ type: 'string' }, { type: 'null' }] })

      expect(cloudflareTool(tool)).toBe(tool)
    })

    it('leaves no generated tool with identical oneOf branches', () => {
      const duplicates: Array<string> = []
      const visit = (value: unknown, name: string): void => {
        if (Array.isArray(value)) {
          value.forEach((item) => visit(item, name))
        } else if (value && typeof value === 'object') {
          const { oneOf } = value as { oneOf?: unknown }
          if (Array.isArray(oneOf)) {
            const keys = oneOf.map((branch) => {
              const { description: _d, title: _t, ...rest } = branch as JSONObject
              return JSON.stringify(rest)
            })
            if (new Set(keys).size < keys.length) {
              duplicates.push(name)
            }
          }
          Object.values(value).forEach((child) => visit(child, name))
        }
      }
      tools.map(cloudflareTool).forEach((tool) => visit(tool.inputSchema, tool.name))

      expect(duplicates).toEqual([])
    })

    it('accepts an Access application id in the real tools', () => {
      const tool = cloudflareTool(
        tools.find((item) => item.name === 'zeroTrust_access_applications_get')!
      )
      const validator = new Validator(tool.inputSchema as Schema)

      expect(
        validator.validate({
          path: {
            account_or_zone: 'accounts',
            account_or_zone_id: 'a'.repeat(32),
            app_id: '023e105f-4ecef8ad9ca31a8372d0c353'
          }
        }).valid
      ).toBe(true)
    })
  })
})
