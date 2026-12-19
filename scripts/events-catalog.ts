import { z } from 'zod'
import { AvailableAlert, CatalogPayloadSchema, isOfferedAlertType } from '../src/events/ans-bridge'
import { compilePolicyFilters } from '../src/events/filters'

const Products = z.record(z.string(), z.array(z.unknown()))
const Catalog = z.union([
  z.object({ success: z.literal(true), result: Products }).transform(({ result }) => result),
  Products
])

function filterReport(alert: z.infer<typeof AvailableAlert>) {
  if (alert.filters_schema === undefined || alert.filters_schema === null) {
    return { filters: 'missing' } as const
  }
  const compiled = compilePolicyFilters(alert.type, alert.filters_schema)
  if (!compiled) {
    return { filters: 'unsupported' } as const
  }

  const { keys, required } = compiled
  const legacy = new Set(alert.filter_options.map(({ Key }) => Key))
  return {
    filters: keys.length === 0 ? 'none' : required.length ? 'required' : 'optional',
    keys,
    required,
    zoneFilter: keys.includes('zones'),
    legacyKeysDiffer: legacy.size !== keys.length || keys.some((key) => !legacy.has(key))
  } as const
}

const ProducerAlert = z.object({
  type: AvailableAlert.shape.type,
  production_ready: z.boolean().default(false),
  internal_only: z.boolean().default(false),
  handlers: z.object({ webhook: z.object({}).nullish() }).optional(),
  switchboard: z.union([z.literal('none'), z.object({ monitor: z.string().optional() })]).optional()
})
const RegistryFile = z.object({
  producers: z.array(z.object({ alerts: z.array(ProducerAlert) }))
})

function producerReview(alert: z.infer<typeof ProducerAlert>) {
  if (alert.internal_only) {
    return 'internal_only'
  }
  if (!alert.production_ready) {
    return 'not_production_ready'
  }
  if (!alert.handlers?.webhook) {
    return 'no_webhook'
  }
  if (alert.switchboard && alert.switchboard !== 'none' && alert.switchboard.monitor) {
    return 'monitor_review'
  }
  return 'review'
}

type ProducerReview = ReturnType<typeof producerReview>

export function producerRegistry(documents: Iterable<unknown>) {
  const registry = new Map<string, ProducerReview>()
  for (const document of documents) {
    const file = RegistryFile.safeParse(document)
    if (!file.success) {
      throw new Error('Invalid producer registry file')
    }
    for (const { alerts } of file.data.producers) {
      for (const alert of alerts) {
        if (registry.has(alert.type)) {
          throw new Error(`Duplicate producer definition for ${alert.type}`)
        }
        registry.set(alert.type, producerReview(alert))
      }
    }
  }
  if (!registry.size) {
    throw new Error('Producer registry is empty')
  }
  return registry
}

export function catalogReport(input: unknown, registry?: ReadonlyMap<string, ProducerReview>) {
  const producers: Partial<Record<ProducerReview | 'missing', number>> = {}
  const counts = { none: 0, optional: 0, required: 0, missing: 0, unsupported: 0 }
  const catalog = Catalog.safeParse(input)
  if (!catalog.success) {
    throw new Error('Expected a generic ANS catalog or a successful available_alerts response')
  }
  const entries = Object.values(catalog.data).flat()
  const types = entries
    .flatMap((entry) => {
      const parsed = AvailableAlert.safeParse(entry)
      if (!parsed.success) {
        return []
      }
      const alert = parsed.data
      const filters = filterReport(alert)
      counts[filters.filters]++
      const producer = registry ? (registry.get(alert.type) ?? 'missing') : undefined
      if (producer) {
        producers[producer] = (producers[producer] ?? 0) + 1
      }
      return [
        {
          type: alert.type,
          producer,
          offered: isOfferedAlertType(alert.type),
          usableCatalogPayload: CatalogPayloadSchema.safeParse(alert.payload_schema).success,
          ...filters
        }
      ]
    })
    .sort((a, b) => a.type.localeCompare(b.type))
  const report = { malformed: entries.length - types.length, counts, types }
  if (!registry) {
    return report
  }
  const offeredMonitors = types
    .filter(({ offered, producer }) => offered && producer === 'monitor_review')
    .map(({ type }) => type)
  return { ...report, producers, offeredMonitors }
}
