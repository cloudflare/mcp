import { useRecordControl } from '../../mcp-apps/app-shell/record-control'
import type { RecordControl } from '../../mcp-apps/app-shell/record-control'
import type { D1StudioControl } from '../usage-controls'
import { isBusy, submitAction } from './machines'
import type { CardState } from './machines'

/** D1 Studio's recorder for its own controls (`../usage-controls.ts`). */
export type RecordD1Control = RecordControl<D1StudioControl>

export function useD1Control(): RecordD1Control {
  return useRecordControl<D1StudioControl>()
}

/**
 * Whether submitting the draft now runs it, as `cardReducer`'s `submit` does:
 * what the `run` control counts. A write handed to the chat is `send_message`,
 * and a submit Run can't take (busy, a typo) is nothing.
 */
export function submitRuns(state: CardState): boolean {
  return (
    state.editable &&
    state.can.run &&
    !isBusy(state.run) &&
    submitAction(state.draft).kind === 'run'
  )
}
