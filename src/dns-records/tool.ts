import { autoResolvedAccountId } from '../auth/account-access'
import { tools as dnsRecordsTools } from '../generated/forge-mcp/dns/records/tools'
import { ApiReadError, apiReader, isUnsupportedRead } from '../mcp-apps/api-read'
import { defineMcpApp } from '../mcp-apps/define'
import type { AppOutcome } from '../mcp-apps/define'
import { appHtml } from './app-html.generated'
import {
  DNS_RECORDS_DESCRIPTION_WITHOUT_VIEW,
  DNS_RECORDS_EXPORT_TOOL,
  DNS_RECORDS_LIST_TOOL,
  DNS_RECORDS_RESOURCE_URI,
  DNS_RECORDS_TOOL,
  DNS_RECORDS_TOOL_CONFIG,
  DnsRecordsInputSchema,
  DnsRecordsResultSchema,
  MAX_RECORDS
} from './contract'
import type { DnsRecordsResult } from './contract'
import { viewReadRefusal } from './guard'
import { countsOf, fullRecordName, lookupZone, readMail, readRecords, readZoneCounts } from './read'
import { modelText, textResult } from './text'
import { DNS_RECORDS_CONTROLS } from './usage-controls'

/** A read error as the call's tool error: Cloudflare's explained refusal with its step-up, or why it can't be read. */
function readFailure(error: unknown, signal: AbortSignal): AppOutcome<DnsRecordsResult> {
  if (signal.aborted) {
    throw error
  }
  if (error instanceof ApiReadError) {
    return { ok: false, text: error.text, meta: error.result._meta }
  }
  if (isUnsupportedRead(error)) {
    return {
      ok: false,
      text: 'Cloudflare returned DNS records this tool cannot read: over the 1 MB an App reads at once, or not a records list. Narrow the read with type, name or search.'
    }
  }
  throw error
}

export const dnsRecordsApp = defineMcpApp({
  name: DNS_RECORDS_TOOL,
  ...DNS_RECORDS_TOOL_CONFIG,
  descriptionWithoutView: DNS_RECORDS_DESCRIPTION_WITHOUT_VIEW,
  input: DnsRecordsInputSchema,
  output: DnsRecordsResultSchema,
  resource: { uri: DNS_RECORDS_RESOURCE_URI, name: 'DNS records', html: appHtml },
  appTools: dnsRecordsTools.filter(
    (tool) => tool.name === DNS_RECORDS_LIST_TOOL || tool.name === DNS_RECORDS_EXPORT_TOOL
  ),
  appToolCallRefusal: viewReadRefusal,
  scopeRequests: [
    { method: 'GET', template: '/zones' },
    { method: 'GET', template: '/zones/{zone_id}' },
    { method: 'GET', template: '/zones/{zone_id}/dns_records' }
  ],
  controls: DNS_RECORDS_CONTROLS,
  modelText,
  textResult,
  async run(input, context, signal) {
    const filtered =
      input.type !== undefined ||
      input.name !== undefined ||
      input.search !== undefined ||
      input.proxied !== undefined
    if (input.mail && filtered) {
      return {
        ok: false,
        text: 'mail reads the zone’s MX, SPF, DMARC and DKIM records, so it isn’t combined with type, name, search or proxied. Call without mail to filter, or with only zone (and account_id) for the mail records.'
      }
    }
    const reader = apiReader(context, signal, DNS_RECORDS_TOOL)
    const accountId = input.account_id ?? autoResolvedAccountId(context.props)
    let lookup: Awaited<ReturnType<typeof lookupZone>>
    try {
      lookup = await lookupZone(reader, input.zone, accountId, input.account_id !== undefined)
    } catch (error) {
      return readFailure(error, signal)
    }
    if (!lookup.ok) {
      return { ok: false, text: lookup.text }
    }
    const zone = { id: lookup.zone.id, name: lookup.zone.name.toLowerCase() }

    if (input.mail) {
      const mail = await readMail(reader, zone, signal)
      if (!mail.ok) {
        return readFailure(mail.error, signal)
      }
      return {
        ok: true,
        value: {
          kind: 'dns_records' as const,
          zone: { id: lookup.zone.id, name: lookup.zone.name },
          filter: { mail: true },
          records: mail.records,
          totalCount: mail.totalCount,
          complete: mail.complete,
          ...(mail.stopped && { stopped: mail.stopped }),
          mail: mail.mail,
          readAt: new Date().toISOString(),
          limitations: mail.limitations
        }
      }
    }

    const name = input.name === undefined ? undefined : fullRecordName(input.name, zone.name)
    if (input.name !== undefined && !name) {
      return {
        ok: false,
        text: `"${input.name}" is not a record name. Pass a label such as shop, @ for the apex, or the full name such as shop.${zone.name}.`
      }
    }
    const filter = {
      ...(input.type && { type: input.type }),
      ...(name && { name }),
      ...(input.search && { search: input.search }),
      ...(input.proxied !== undefined && { proxied: input.proxied })
    }
    let page: Awaited<ReturnType<typeof readRecords>>
    try {
      page = await readRecords(reader, zone.id, filter)
    } catch (error) {
      return readFailure(error, signal)
    }
    // Sliced before anything is worked out from it, so `complete` and the limitation describe what the result holds.
    const records = page.records.slice(0, MAX_RECORDS)
    const complete = records.length >= page.totalCount
    const limitations: Array<string> = []
    if (!complete) {
      limitations.push(
        `Holds the first ${records.length} of ${page.totalCount} matching records, in Cloudflare's order; the rest aren't in this result.`
      )
    }
    let counts: DnsRecordsResult['counts']
    if (!filtered) {
      if (complete) {
        counts = countsOf(records)
      } else {
        const read = await readZoneCounts(reader, zone.id, records, page.totalCount, signal)
        if ('counts' in read) {
          counts = read.counts
        } else {
          limitations.push(read.limitation)
        }
      }
    }
    return {
      ok: true,
      value: {
        kind: 'dns_records' as const,
        zone: { id: lookup.zone.id, name: lookup.zone.name },
        filter,
        records,
        totalCount: page.totalCount,
        complete,
        ...(counts && { counts }),
        readAt: new Date().toISOString(),
        limitations
      }
    }
  }
})
