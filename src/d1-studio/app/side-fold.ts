import { count } from './format'

/**
 * The console's side on a phone (fullscreen under 640 px): the queries and the
 * tables fold into one row of two buttons above the editor, and at most one of
 * them is open, so the editor and the result keep the screen. Wider, both
 * lists are always shown and the fold isn't drawn. Pure, so tests import it.
 */
export type SideFold = 'closed' | 'queries' | 'tables'

/** A fold's button pressed: it opens its list, closing the other, or closes it again. */
export const toggleFold = (open: SideFold, list: Exclude<SideFold, 'closed'>): SideFold =>
  open === list ? 'closed' : list

/** The queries button's words: which query is open, of all the history's (the agent's and the ones run here). */
export function queriesFoldLabel(active: number, entries: number, pending: number): string {
  const at = `Query ${count(active + 1)} of ${count(entries)}`
  return pending > 0 ? `${at} · ${count(pending)} reading` : at
}
