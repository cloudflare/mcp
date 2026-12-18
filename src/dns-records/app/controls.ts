import { useRecordControl } from '../../mcp-apps/app-shell/record-control'
import type { RecordControl } from '../../mcp-apps/app-shell/record-control'
import type { DnsRecordsControl } from '../usage-controls'

/** The DNS records view's recorder for its own controls (`../usage-controls.ts`). */
export type RecordDnsControl = RecordControl<DnsRecordsControl>

export function useDnsControl(): RecordDnsControl {
  return useRecordControl<DnsRecordsControl>()
}
