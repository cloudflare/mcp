import { useRecordControl } from '../../mcp-apps/app-shell/record-control'
import type { RecordControl } from '../../mcp-apps/app-shell/record-control'
import type { WorkerDiagramControl } from '../usage-controls'

/** The Worker diagram's recorder for its own controls (`../usage-controls.ts`). */
export function useDiagramControl(): RecordControl<WorkerDiagramControl> {
  return useRecordControl<WorkerDiagramControl>()
}

/** A disclosure's `data-disclosure` id, and the control it records on opening. */
const EXPAND_CONTROLS = new Map<string, WorkerDiagramControl>([
  ['urls', 'expand_urls'],
  ['triggers', 'expand_triggers'],
  ['bindings', 'expand_bindings'],
  ['coverage', 'expand_coverage'],
  ['traffic', 'expand_traffic']
])

/** The control a disclosure records on opening, if it is one of the listed. */
export function expandControl(id: string): WorkerDiagramControl | undefined {
  return EXPAND_CONTROLS.get(id)
}
