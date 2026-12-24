import { describe, expect, it } from 'vitest'
import { catalogReport, producerRegistry } from '../scripts/events-catalog'

const strings = { type: 'array', items: { type: 'string' } }
const alert = {
  type: 'tunnel_health_event',
  display_name: 'Tunnel health',
  description: 'Connection status',
  filters_schema: {
    type: 'object',
    properties: { tunnel_id: strings },
    additionalProperties: false
  },
  filter_options: [{ Key: 'tunnel_id' }],
  payload_schema: { type: 'object' }
}

describe('ANS catalog compatibility report', () => {
  it('separates withheld types from schema support and flags zone and legacy filter differences', () => {
    const zoned = {
      ...alert,
      type: 'traffic_anomalies_alert',
      filters_schema: {
        ...alert.filters_schema,
        properties: { zones: strings },
        required: ['zones']
      }
    }
    const catalog = { Tunnel: [alert], Traffic: [zoned] }
    const report = catalogReport(catalog)
    expect(catalogReport({ success: true, result: catalog })).toEqual(report)
    expect(report.types).toEqual([
      expect.objectContaining({
        type: zoned.type,
        offered: false,
        filters: 'required',
        keys: ['zones'],
        required: ['zones'],
        zoneFilter: true,
        legacyKeysDiffer: true
      }),
      expect.objectContaining({
        type: alert.type,
        offered: true,
        filters: 'optional',
        zoneFilter: false,
        legacyKeysDiffer: false
      })
    ])
  })

  it('distinguishes no filters from missing or unsupported schemas and counts malformed entries', () => {
    const report = catalogReport({
      Test: [
        null,
        {
          ...alert,
          type: 'tunnel_update_event',
          filters_schema: { ...alert.filters_schema, properties: {} },
          filter_options: []
        },
        { ...alert, type: 'missing', filters_schema: undefined, payload_schema: { oneOf: [] } },
        { ...alert, filters_schema: { ...alert.filters_schema, required: ['unknown'] } }
      ]
    })
    expect(report).toMatchObject({
      malformed: 1,
      counts: { none: 1, optional: 0, required: 0, missing: 1, unsupported: 1 }
    })
    expect(report.types).toContainEqual(
      expect.objectContaining({ type: alert.type, offered: true, filters: 'unsupported' })
    )
    expect(report.types).toContainEqual(
      expect.objectContaining({ type: 'missing', usableCatalogPayload: false })
    )
    expect(JSON.stringify(report)).not.toContain(alert.description)
  })

  it('uses a registry snapshot for review without granting or removing MCP support', () => {
    const ready = { production_ready: true, handlers: { webhook: { template: 'private' } } }
    const registry = producerRegistry([
      {
        producers: [
          {
            alerts: [
              { ...ready, type: alert.type, internal_only: true },
              { ...ready, type: 'pending', production_ready: false },
              { type: 'unmarked', handlers: ready.handlers },
              { type: 'mail_only', production_ready: true, handlers: { email: {} } },
              { ...ready, type: 'threshold', switchboard: { monitor: 'count' } },
              { ...ready, type: 'new_event' }
            ]
          }
        ]
      }
    ])
    const input = {
      Events: [
        alert,
        ...['missing', 'pending', 'unmarked', 'mail_only', 'threshold', 'new_event'].map(
          (type) => ({
            ...alert,
            type
          })
        )
      ]
    }
    const report = catalogReport(input, registry)
    expect(report).toHaveProperty('producers', {
      internal_only: 1,
      not_production_ready: 2,
      no_webhook: 1,
      missing: 1,
      monitor_review: 1,
      review: 1
    })
    expect(report.types).toContainEqual(
      expect.objectContaining({ type: alert.type, offered: true, producer: 'internal_only' })
    )
    expect(report.types).toContainEqual(
      expect.objectContaining({ type: 'new_event', offered: true, producer: 'review' })
    )
    expect(report).toHaveProperty('offeredMonitors', ['threshold'])
    expect(JSON.stringify(report)).not.toContain('private')
    expect(catalogReport(input)).not.toHaveProperty('producers')
  })

  it('rejects duplicate registry definitions rather than silently changing readiness', () => {
    const file = {
      producers: [
        { alerts: [{ type: alert.type, production_ready: true, handlers: { webhook: {} } }] }
      ]
    }
    expect(() => producerRegistry([file, file])).toThrow('Duplicate')
    expect(() => producerRegistry([])).toThrow('empty')
    expect(() =>
      producerRegistry([
        { producers: [{ alerts: [{ type: 'broken', production_ready: 'false' }] }] }
      ])
    ).toThrow('Invalid')
  })

  it('does not mistake a failed API request for a catalog', () => {
    expect(() => catalogReport({ success: false, result: {} })).toThrow(
      'Expected a generic ANS catalog'
    )
  })
})
