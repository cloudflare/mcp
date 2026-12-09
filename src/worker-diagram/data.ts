import { z } from 'zod'

export const Label = z.string().min(1).max(256).regex(/\S/)
export const Settings = z.object({
  bindings: z.array(z.unknown()),
  tail_consumers: z.array(z.unknown()).optional(),
  observability: z.unknown().optional()
})
export const Deployment = z
  .object({
    id: z.uuid(),
    created_on: z.iso.datetime(),
    strategy: z.literal('percentage'),
    versions: z
      .array(z.object({ version_id: z.uuid(), percentage: z.number().min(0).max(100) }))
      .min(1)
      .max(100)
  })
  .superRefine((value, ctx) => {
    if (
      new Set(value.versions.map((version) => version.version_id)).size !== value.versions.length ||
      Math.abs(value.versions.reduce((sum, version) => sum + version.percentage, 0) - 100) >
        0.000001
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid deployment allocation' })
    }
  })
export const DeploymentPage = z.object({
  page: z.literal(1),
  per_page: z.number().optional(),
  count: z.number().optional(),
  total_count: z.number().optional(),
  total_pages: z.number().optional()
})
export const Deployments = z.object({ deployments: z.array(z.unknown()) })
export const Version = z.object({
  id: z.uuid(),
  created_on: z.iso.datetime(),
  // A version with no bindings has no `bindings` field (the spec marks it optional): none, not unread.
  bindings: z.array(z.unknown()).default([]),
  urls: z.array(z.string().url().max(2048)).max(100)
})
export const ACTIVE_VERSION_LIMIT = 2

/**
 * Whether Workers Logs or Traces are on, from a script's `observability` settings.
 *
 * `logs.enabled` and `traces.enabled` decide when present. The top-level `enabled` is shorthand
 * for `logs.enabled` only, so it decides logs when `logs.enabled` is absent and never decides
 * traces: Wrangler writes `{ enabled: false, logs: { enabled: true } }` for a config that turns
 * on only `logs`, and those Workers do log.
 *
 * Settings leave `observability` out for a Worker that never configured it (when present, the
 * spec requires its `enabled`), so both are off. `null` is read the same way. Traces are opt-in:
 * with no `traces` object (or `null`) they are off, as the dashboard reads them
 * (`observabilitySettings?.traces?.enabled ?? false`). A `traces` object that doesn't say is
 * unknown.
 */
export function observabilityState(value: unknown, field: 'logs' | 'traces') {
  if (value === undefined || value === null) {
    return 'disabled' as const
  }
  const parsed = z.object({ enabled: z.boolean().optional() }).safeParse(value)
  if (!parsed.success) {
    return 'unknown' as const
  }
  if (field === 'traces' && z.object({ traces: z.null().optional() }).safeParse(value).success) {
    return 'disabled' as const
  }
  const detail = z.object({ [field]: z.object({ enabled: z.boolean() }) }).safeParse(value)
  const enabled =
    (detail.success ? detail.data[field]?.enabled : undefined) ??
    (field === 'logs' ? parsed.data.enabled : undefined)
  return enabled === undefined
    ? ('unknown' as const)
    : enabled
      ? ('enabled' as const)
      : ('disabled' as const)
}

export const NamePage = z.object({
  page: z.literal(1),
  total_count: z.number().int().nonnegative(),
  total_pages: z.number().int().nonnegative().optional(),
  count: z.number().int().nonnegative().optional()
})

export const nameLists = {
  d1Names: {
    operation: 'd1',
    type: 'd1',
    query: undefined,
    rows: z.array(
      z.object({ uuid: Label, name: Label }).transform((row) => ({ id: row.uuid, name: row.name }))
    )
  },
  kvNames: {
    operation: 'kv',
    type: 'kv',
    // The default page is 20. Both lists take 1,000 a page, as D1's default does.
    query: { per_page: 1000 },
    rows: z.array(
      z.object({ id: Label, title: Label }).transform((row) => ({ id: row.id, name: row.title }))
    )
  },
  durableObjectNames: {
    operation: 'namespaces',
    type: 'durableObject',
    query: { per_page: 1000 },
    rows: z.array(z.object({ id: Label, name: Label }))
  }
} as const
