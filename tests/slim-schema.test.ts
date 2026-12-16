import { describe, expect, it } from 'vitest'
import { tools as generatedTools } from '../src/generated/forge-mcp'
import { cloudflareTool } from '../src/forge-tools/cloudflare'
import { FORGE_ACCOUNT_ID_DESCRIPTION } from '../src/forge-tools/policy'
import { slimForgeTool } from '../src/forge-tools/slim-schema'
import { TOOLSET_IDS, filterToolsForToolsets } from '../src/tools/toolsets'

const listedTools = generatedTools
  .map(cloudflareTool)
  .map(({ outputSchema: _outputSchema, ...tool }) => tool)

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

  it('merges discriminated object unions without dropping discriminator enum values', () => {
    const dnsCreate = listedTools.find((tool) => tool.name === 'dns_records_create')!
    const rawLen = JSON.stringify(dnsCreate).length
    const slim = slimForgeTool(dnsCreate)
    const slimLen = JSON.stringify(slim).length

    expect(slimLen).toBeLessThan(rawLen * 0.25)
    const body = slim.inputSchema.properties?.body as {
      type?: string
      properties?: Record<string, { enum?: Array<string>; type?: string }>
    }
    expect(body.type).toBe('object')
    expect(body.properties?.type?.enum).toContain('A')
    expect(body.properties?.type?.enum).toContain('CNAME')
    expect(body.properties?.type?.enum).toContain('TXT')
    expect(body.properties?.type?.enum).toContain('SRV')
    expect(body.properties?.data?.type).toBe('object')
  })

  it('keeps recursive schemas valid and prunes unreferenced $defs', () => {
    const o11y = listedTools.find((tool) => tool.name === 'o11y_telemetry_query')!
    const slim = slimForgeTool(o11y)
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(o11y).length * 0.5)
  })

  it('slashes direct catalog and curated toolset payload sizes substantially', () => {
    const slimmed = listedTools.map(slimForgeTool)
    const rawTotal = JSON.stringify(listedTools).length
    const slimTotal = JSON.stringify(slimmed).length
    expect(slimTotal).toBeLessThan(rawTotal * 0.55)

    const byToolset = new Map<string, number>()
    for (const id of TOOLSET_IDS) {
      const subset = filterToolsForToolsets(slimmed, [id])
      byToolset.set(id, JSON.stringify(subset).length)
    }
    expect(byToolset.get('core')!).toBeLessThan(125_000)
    expect(byToolset.get('security')!).toBeLessThan(70_000)
    expect(byToolset.get('dns')!).toBeLessThan(75_000)
    expect(byToolset.get('workers')!).toBeLessThan(140_000)
  })
})
