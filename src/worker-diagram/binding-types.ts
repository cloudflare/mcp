/**
 * Binding types the diagram shows as `other` resources: the collector keeps their raw `type` in
 * `bindingType`, and the view names them from this table. Types missing here still appear, under
 * their raw type, so a new binding type never hides a binding or makes the list partial.
 *
 * `idField` names the setting that identifies the binding's target, when it has one. Labels follow
 * the dashboard's binding sections (Stratus `ServiceArchitecture`).
 */
interface OtherBindingType {
  readonly short: string
  readonly label: string
  readonly idField?: string
}
const OTHER_BINDING_TYPES = new Map<string, OtherBindingType>([
  ['worker_loader', { short: 'Loader', label: 'Worker Loader' }],
  ['ratelimit', { short: 'Rate limit', label: 'Rate limiting', idField: 'namespace_id' }],
  ['version_metadata', { short: 'Version', label: 'Version metadata' }],
  ['dispatch_namespace', { short: 'Dispatch', label: 'Dispatch namespace', idField: 'namespace' }],
  ['mtls_certificate', { short: 'mTLS', label: 'mTLS certificate', idField: 'certificate_id' }],
  ['pipelines', { short: 'Pipeline', label: 'Pipeline', idField: 'pipeline' }],
  ['images', { short: 'Images', label: 'Images' }],
  ['ai_search', { short: 'AI Search', label: 'AI Search' }],
  ['flagship', { short: 'Flagship', label: 'Flagship' }],
  ['vpc_service', { short: 'VPC', label: 'VPC service', idField: 'service_id' }]
])

/** The setting that identifies an `other` binding's target, when its type has one. */
export function otherBindingIdField(bindingType: string) {
  return OTHER_BINDING_TYPES.get(bindingType)?.idField
}

/** Binding types that carry configuration values, not a relationship, and are never projected. */
export const VALUE_BINDING_TYPES: ReadonlyArray<string> = [
  'plain_text',
  'secret_text',
  'secret_key',
  'json',
  'secrets_store_secret',
  'text_blob',
  'data_blob',
  'wasm_module'
]

/** The short badge and label for an `other` binding: its known name, or its raw type. */
export function otherBindingLabel(bindingType: string | undefined) {
  const known = bindingType !== undefined ? OTHER_BINDING_TYPES.get(bindingType) : undefined
  return known
    ? { short: known.short, label: known.label }
    : { short: 'Other', label: bindingType ?? 'Other binding' }
}
