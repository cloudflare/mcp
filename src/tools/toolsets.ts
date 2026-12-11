import type { Tool } from '@modelcontextprotocol/server'

export const TOOLSET_IDS = [
  'core',
  'workers',
  'storage',
  'pages',
  'workflows',
  'dns',
  'security',
  'zero-trust',
  'observability',
  'ai'
] as const

export type ToolsetId = (typeof TOOLSET_IDS)[number]

export interface ToolsetDefinition {
  readonly description: string
  readonly exact?: ReadonlyArray<string>
  readonly prefixes?: ReadonlyArray<string>
  readonly apps?: ReadonlyArray<string>
}

const VALID_TOOLSET_IDS: ReadonlySet<string> = new Set(TOOLSET_IDS)

const ACCOUNT_DISCOVERY = ['accounts_list'] as const
const ZONE_DISCOVERY = ['accounts_list', 'zones_list', 'zones_get'] as const

export const TOOLSETS: Readonly<Record<ToolsetId, ToolsetDefinition>> = {
  core: {
    description:
      'Everyday Cloudflare operations across Workers, storage, DNS, Pages, observability, WAF reads, and Zero Trust.',
    apps: ['d1_studio', 'usage_alert'],
    exact: [
      'accounts_list',
      'accounts_subscriptions_get',
      'accounts_logs_audit_list',
      'zones_list',
      'zones_get',
      'zones_settings_get',
      'zones_settings_edit',
      'dns_records_list',
      'dns_records_get',
      'dns_records_create',
      'dns_records_edit',
      'dns_records_delete',
      'cache_purge',
      'ssl_certificatePacks_list',
      'ssl_universal_settings_get',
      'emailRouting_settings_get',
      'emailRouting_rules_listAccount',
      'workers_list',
      'workers_legacy_scripts_list',
      'workers_legacy_scripts_get',
      'workers_legacy_scripts_content_get',
      'workers_legacy_scripts_scriptAndVersionSettings_get',
      'workers_legacy_scripts_settings_get',
      'workers_legacy_scripts_update',
      'workers_legacy_scripts_subdomain_get',
      'workers_legacy_scripts_versions_list',
      'workers_legacy_scripts_versions_get',
      'workers_deployments_list',
      'workers_deployments_create',
      'workers_versions_list',
      'workers_versions_get',
      'workers_domains_list',
      'workers_routes_list',
      'workers_secrets_list',
      'workers_scripts_schedules_get',
      'workers_scripts_search',
      'workers_subdomains_get',
      'durableObjects_namespaces_list',
      'durableObjects_namespaces_query',
      'builds_list',
      'builds_get',
      'builds_logs',
      'builds_triggers_list',
      'workflows_list',
      'workflows_instances_list',
      'workflows_instances_get',
      'queues_list',
      'd1_list',
      'd1_get',
      'd1_create',
      'd1_query',
      'd1_raw',
      'kv_namespaces_list',
      'kv_keys_list',
      'kv_keys_get',
      'kv_keys_put',
      'kv_keys_delete',
      'r2_buckets_list',
      'r2_buckets_get',
      'r2_buckets_create',
      'r2_objects_list',
      'r2_objects_get',
      'r2_objects_put',
      'pages_list',
      'pages_get',
      'pages_deployments_list',
      'pages_deployments_get',
      'pages_deployments_create',
      'pages_deployments_delete',
      'pages_domains_list',
      'o11y_telemetry_query',
      'o11y_telemetry_keys',
      'o11y_telemetry_values',
      'sql_datasets',
      'sql_query',
      'analytics_sql_accounts_post',
      'analytics_sql_accounts_introspection_get',
      'analytics_sql_get',
      'alerting_policies_create',
      'alerting_policies_update',
      'alerting_policies_delete',
      'rulesets_list',
      'rulesets_get',
      'rulesets_entrypoint_get',
      'botManagement_get',
      'tunnel_list',
      'tunnels_list',
      'tunnels_get',
      'tunnels_config_get',
      'tunnels_config_update',
      'tunnels_connections_list',
      'zeroTrust_access_applications_list',
      'zeroTrust_access_applications_get',
      'zeroTrust_access_applications_policies_list',
      'zeroTrust_identityProviders_list',
      'zeroTrust_organization_get'
    ]
  },
  workers: {
    description:
      'Workers scripts, deployments, versions, routes, domains, secrets, Durable Objects, and Workers Builds.',
    apps: ['usage_alert'],
    exact: [
      ...ZONE_DISCOVERY,
      'alerting_policies_create',
      'alerting_policies_update',
      'alerting_policies_delete',
      'workers_list',
      'workers_get',
      'workers_create',
      'workers_edit',
      'workers_update',
      'workers_delete',
      'builds_list',
      'builds_get',
      'builds_logs',
      'builds_cancel'
    ],
    prefixes: [
      'workers_legacy_scripts_',
      'workers_deployments_',
      'workers_versions_',
      'workers_domains_',
      'workers_routes_',
      'workers_secrets_',
      'workers_scripts_',
      'workers_subdomains_',
      'workers_tail_',
      'durableObjects_',
      'builds_triggers_',
      'builds_workers_'
    ]
  },
  storage: {
    description: 'D1 SQLite databases, Workers KV, R2 object storage, and Hyperdrive.',
    apps: ['d1_studio'],
    exact: ACCOUNT_DISCOVERY,
    prefixes: [
      'd1_',
      'kv_',
      'r2_buckets_',
      'r2_objects_',
      'r2_temporaryCredentials_',
      'hyperdrive_'
    ]
  },
  pages: {
    description: 'Cloudflare Pages projects, deployments, build logs, and custom domains.',
    exact: ZONE_DISCOVERY,
    prefixes: ['pages_']
  },
  workflows: {
    description: 'Cloudflare Workflows and Queues.',
    exact: ACCOUNT_DISCOVERY,
    prefixes: ['workflows_', 'queues_']
  },
  dns: {
    description:
      'Domains, DNS records, DNSSEC, zone settings, cache purge, SSL/TLS, and Email Routing.',
    exact: [
      ...ZONE_DISCOVERY,
      'zones_create',
      'zones_edit',
      'zones_delete',
      'zones_settings_get',
      'zones_settings_edit',
      'zones_activationCheck_activate',
      'cache_purge',
      'cache_settings_smartTieredCache_get',
      'cache_settings_smartTieredCache_edit',
      'cache_settings_reserve_get',
      'cache_settings_reserve_edit'
    ],
    prefixes: [
      'dns_records_',
      'dns_dnssec_',
      'ssl_certificatePacks_',
      'ssl_universal_',
      'ssl_originCaCertificates_',
      'emailRouting_',
      'registrar_registrations_'
    ]
  },
  security: {
    description: 'WAF rulesets, rules lists, firewall rules, Bot Management, and Page Rules.',
    exact: [...ZONE_DISCOVERY, 'zones_settings_get', 'zones_settings_edit'],
    prefixes: ['rulesets_', 'rules_', 'firewall_', 'botManagement_', 'pageRules_']
  },
  'zero-trust': {
    description:
      'Cloudflare Access applications, policies, identity providers, service tokens, and Tunnels.',
    exact: ZONE_DISCOVERY,
    prefixes: [
      'tunnel_',
      'tunnels_',
      'zeroTrust_access_applications_',
      'zeroTrust_access_policies_',
      'zeroTrust_access_serviceTokens_',
      'zeroTrust_access_ruleGroups_',
      'zeroTrust_access_logs_',
      'zeroTrust_identityProviders_',
      'zeroTrust_organization_'
    ]
  },
  observability: {
    description:
      'Workers Observability telemetry, Analytics Engine SQL, Logs, Audit Logs, and Alerting.',
    apps: ['usage_alert'],
    exact: [
      ...ZONE_DISCOVERY,
      'accounts_logs_audit_list',
      'accounts_logs_audit_history',
      'auditLogs_list',
      'o11y_telemetry_query',
      'o11y_telemetry_keys',
      'o11y_telemetry_values'
    ],
    prefixes: [
      'o11y_issues_',
      'o11y_destinations_',
      'sql_',
      'analytics_',
      'logs_',
      'alerting_policies_',
      'alerting_destinations_',
      'alerting_history_',
      'requestTracers_'
    ]
  },
  ai: {
    description: 'Workers AI, AI Gateway, Vectorize, AI Search, and Browser Rendering.',
    exact: [
      ...ACCOUNT_DISCOVERY,
      'aiSearch_list',
      'aiSearch_get',
      'aiSearch_search',
      'aiSearch_chatCompletions',
      'aiSearch_create',
      'aiSearch_update',
      'aiSearch_delete',
      'aiSearch_stats'
    ],
    prefixes: [
      'ai_',
      'aiGateway_gateways_',
      'aiGateway_logs_',
      'vectorize_',
      'browserRun_quickAction_',
      'browserRun_script_'
    ]
  }
}

interface CompiledToolset {
  readonly exact: ReadonlySet<string>
  readonly prefixes: ReadonlyArray<string>
  readonly apps: ReadonlySet<string>
}

const COMPILED: ReadonlyMap<ToolsetId, CompiledToolset> = new Map(
  TOOLSET_IDS.map((id) => {
    const def = TOOLSETS[id]
    return [
      id,
      {
        exact: new Set(def.exact ?? []),
        prefixes: def.prefixes ?? [],
        apps: new Set(def.apps ?? [])
      }
    ]
  })
)

function isToolsetId(value: string): value is ToolsetId {
  return VALID_TOOLSET_IDS.has(value)
}

export type ToolsetParamResult =
  | { readonly ok: true; readonly toolsets: ReadonlyArray<ToolsetId> | undefined }
  | { readonly ok: false; readonly invalid: ReadonlyArray<string> }

export function parseToolsetParam(url: string): ToolsetParamResult {
  const params = new URL(url).searchParams
  const rawValues = params.getAll('toolset')
  if (rawValues.length === 0) {
    return { ok: true, toolsets: undefined }
  }

  const tokens = rawValues.flatMap((value) =>
    value.split(',').map((part) => part.trim().toLowerCase())
  )
  if (tokens.some((token) => token.length === 0)) {
    return { ok: false, invalid: [''] }
  }

  const valid: Array<ToolsetId> = []
  const invalid: Array<string> = []
  for (const token of tokens) {
    if (isToolsetId(token)) {
      valid.push(token)
    } else {
      invalid.push(token)
    }
  }
  if (invalid.length > 0) {
    return { ok: false, invalid: [...new Set(invalid)] }
  }

  const unique = [...new Set(valid)].sort()
  return { ok: true, toolsets: unique }
}

export function toolsetCacheKey(toolsets: ReadonlyArray<ToolsetId>): string {
  return toolsets.join(',')
}

export function toolsetIncludesTool(toolsets: ReadonlyArray<ToolsetId>, name: string): boolean {
  return toolsets.some((id) => {
    const compiled = COMPILED.get(id)
    return (
      compiled !== undefined &&
      (compiled.exact.has(name) || compiled.prefixes.some((prefix) => name.startsWith(prefix)))
    )
  })
}

export function toolsetIncludesApp(toolsets: ReadonlyArray<ToolsetId>, appName: string): boolean {
  return toolsets.some((id) => COMPILED.get(id)?.apps.has(appName) === true)
}

export function filterToolsForToolsets<T extends Pick<Tool, 'name'>>(
  tools: ReadonlyArray<T>,
  toolsets: ReadonlyArray<ToolsetId>
): Array<T> {
  return tools.filter((tool) => toolsetIncludesTool(toolsets, tool.name))
}
