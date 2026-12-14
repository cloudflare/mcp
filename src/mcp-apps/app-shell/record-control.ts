import { createContext, useContext } from 'react'

/**
 * Record that the user used one of the App's own controls, as an anonymous
 * usage event (`control`, `./usage-event-fields.ts`). Recording never throws,
 * waits or redraws, and does nothing until usage events are on.
 */
export type RecordControl<Control extends string> = (control: Control) => void

/** Off outside `mountMcpApp` (a component rendered alone, in a test). */
const recordNothing: RecordControl<string> = () => undefined

/** What `mountMcpApp` (or an App that mounts itself) gives every view it draws. */
export const RecordControlContext = createContext<RecordControl<string>>(recordNothing)

/**
 * The view's recorder for its own controls. `Control` is the App's fixed list
 * (`McpAppDefinition.controls`), so a control the Worker would drop doesn't
 * type-check. Record the user's act (Run, Sort, Copy as CSV), where the user
 * does it, never on what the view does by itself; record which control,
 * never what it showed or what was typed.
 */
export function useRecordControl<Control extends string>(): RecordControl<Control> {
  return useContext(RecordControlContext)
}
