import { z } from 'zod'
import type { WorkerDiagram } from './contract'
import type { Settings } from './data'
import { Label } from './data'
import { otherBindingIdField, VALUE_BINDING_TYPES } from './binding-types'

type Relationship = WorkerDiagram['relationships'][number]
type Reason = Extract<
  WorkerDiagram['coverage']['resourceBindings'],
  { state: 'partial' }
>['reasons'][number]
export type DeployedVersion = { id: string; percentage: number }
export type QueueProducer = { name: string; queue_name: string; deployedVersion?: DeployedVersion }

/** Projects only allowlisted configuration fields; secret values and email addresses stay upstream. */
// oxlint-disable-next-line @nkzw/no-instanceof -- zod reports a payload that doesn't parse through its error class.
const isZodError = (error: unknown): error is z.ZodError => error instanceof z.ZodError

export function projectConfiguration(
  settings: z.infer<typeof Settings>,
  {
    source,
    target,
    partial,
    add,
    producer,
    deployedVersion
  }: {
    source: string
    target: string
    partial: (reason: Reason) => void
    add: (edge: Relationship) => void
    producer: (binding: QueueProducer) => void
    deployedVersion?: DeployedVersion
  }
) {
  const attribution = deployedVersion ? { deployedVersion } : {}
  for (const item of settings.bindings) {
    try {
      const binding = z.record(z.string(), z.unknown()).parse(item)
      if (binding.type === 'service') {
        const b = z
          .object({
            name: Label,
            service: Label,
            environment: Label.optional(),
            entrypoint: Label.optional()
          })
          .parse(binding)
        if (source === target || b.service === target) {
          add({
            kind: 'serviceBinding',
            direction: source === target ? 'outgoing' : 'incoming',
            endpoint: { kind: 'worker', name: source === target ? b.service : source },
            bindingName: b.name,
            ...(b.environment && { environment: b.environment }),
            ...(b.entrypoint && { entrypoint: b.entrypoint }),
            ...attribution
          })
        }
      } else if (source === target && binding.type === 'queue') {
        const b = z.object({ name: Label, queue_name: Label }).parse(binding)
        producer({ ...b, ...attribution })
      } else if (source === target && binding.type === 'durable_object_namespace') {
        const b = z
          .object({
            name: Label,
            namespace_id: Label.optional(),
            class_name: Label.optional(),
            script_name: Label.optional(),
            environment: Label.optional()
          })
          .parse(binding)
        add({
          kind: 'resourceBinding',
          bindingName: b.name,
          endpoint: {
            kind: 'resource',
            resourceType: 'durableObject',
            ...(b.namespace_id && { id: b.namespace_id }),
            ...(b.class_name && { className: b.class_name }),
            ...(b.script_name && { scriptName: b.script_name }),
            ...(b.environment && { environment: b.environment })
          },
          ...attribution
        })
      } else if (source === target) {
        const resourceTypes = {
          d1: ['d1', 'database_id'],
          kv_namespace: ['kv', 'namespace_id'],
          r2_bucket: ['r2', 'bucket_name'],
          workflow: ['workflow', 'workflow_name'],
          vectorize: ['vectorize', 'index_name'],
          analytics_engine: ['analyticsEngine', 'dataset'],
          hyperdrive: ['hyperdrive', 'id'],
          assets: ['assets', undefined],
          ai: ['ai', undefined],
          browser: ['browser', undefined],
          send_email: ['email', undefined]
        } as const
        const type = typeof binding.type === 'string' ? binding.type : ''
        if (Object.hasOwn(resourceTypes, type)) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.hasOwn just proved type is one of resourceTypes' keys.
          const [resourceType, field] = resourceTypes[type as keyof typeof resourceTypes]
          const name = Label.parse(binding.name)
          const id = field ? Label.parse(binding[field]) : undefined
          add({
            kind: 'resourceBinding',
            endpoint: { kind: 'resource', resourceType, ...(id && { id }) },
            bindingName: name,
            ...attribution
          })
        } else if (!VALUE_BINDING_TYPES.includes(type)) {
          // A type the diagram has no category for is still a binding with a name: show it as
          // `other` with its raw type, so the list stays complete. Only an unparseable binding
          // (no type or name) makes it partial, through the catch below.
          const bindingType = Label.parse(binding.type)
          const name = Label.parse(binding.name)
          const field = otherBindingIdField(bindingType)
          const id = field ? Label.safeParse(binding[field]).data : undefined
          add({
            kind: 'resourceBinding',
            endpoint: { kind: 'resource', resourceType: 'other', bindingType, ...(id && { id }) },
            bindingName: name,
            ...attribution
          })
        }
      }
    } catch (error) {
      if (!isZodError(error)) {
        throw error
      }
      partial('readFailure')
    }
  }
  if (!settings.tail_consumers) {
    partial('unprovenEnumeration')
  }
  for (const item of settings.tail_consumers ?? []) {
    try {
      const tail = z.object({ service: Label, environment: Label.optional() }).parse(item)
      if (source === target || tail.service === target) {
        add({
          kind: 'tail',
          direction: source === target ? 'outgoing' : 'incoming',
          endpoint: { kind: 'worker', name: source === target ? tail.service : source },
          ...(tail.environment && { environment: tail.environment })
        })
      }
    } catch (error) {
      if (!isZodError(error)) {
        throw error
      }
      partial('readFailure')
    }
  }
}
