/**
 * The console's side on a phone (fullscreen under 640 px): the tables fold
 * into one button above the editor, so the editor and the result keep the
 * screen. The query history isn't shown on a phone at all (design review,
 * December 2026: scrolling back through queries isn't worth the room there);
 * the open query's title is in the head, and a failed step still links to the
 * step that fixed it. Wider, the history and the tables are always shown and
 * the fold isn't drawn. Pure, so tests import it.
 */
export type SideFold = 'closed' | 'tables'

/** The fold's button pressed: it opens the tables, or closes them again. */
export const toggleFold = (open: SideFold, list: Exclude<SideFold, 'closed'>): SideFold =>
  open === list ? 'closed' : list
