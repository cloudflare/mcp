import { blankLiterals, classifyStatement, closest, WRITE_KEYWORDS } from '../statement'

export { closest }

/**
 * What an edited draft is, in words the view can say where the SQL is. It
 * reads `classifyStatement`, the guarantee, unchanged, and only splits its "not one read" answers finer: a read with text after its
 * `;`, several statements, a first word that is no statement (a typo the
 * classifier calls a write), and a real write. Nothing here lets anything run
 * that `classifyStatement` refuses.
 */

/** Statement words SQLite knows. A first word outside these is a typo, not a write. */
const READ_WORDS = ['SELECT', 'WITH', 'VALUES', 'EXPLAIN', 'PRAGMA']
// The gate's own write keywords, so one added there is a write here too, not a typo; plus the statements the gate
// refuses by their first word (a setting pragma, END [TRANSACTION]).
const WRITE_WORDS = new Set<string>([...WRITE_KEYWORDS, 'PRAGMA', 'END'])

/** A span of the draft, `[start, end)`. */
export type Span = readonly [number, number]

export type Verdict =
  | { readonly kind: 'read' }
  | { readonly kind: 'empty' }
  /** One read, then text after its `;` that isn't a statement. `keep` is the read; `mark` the rest. */
  | { readonly kind: 'tail'; readonly keep: string; readonly mark: Span }
  /** Several statements. `keep` is the first; `mark` covers the others. */
  | {
      readonly kind: 'multiple'
      readonly count: number
      readonly keep: string
      readonly mark: Span
    }
  /** The first word is no SQL statement. */
  | { readonly kind: 'typo'; readonly word: string; readonly suggest?: string; readonly mark: Span }
  /** A statement that changes the database. */
  | { readonly kind: 'write'; readonly keyword: string; readonly mark: Span }

export function verdictOf(sql: string): Verdict {
  const c = classifyStatement(sql)
  if (c.kind === 'read') {
    return { kind: 'read' }
  }
  if (c.kind === 'empty') {
    return { kind: 'empty' }
  }
  const code = blankLiterals(sql)
  if (c.kind === 'multiple') {
    // The `;` ending the first non-empty statement (literals are blanked, so a `;` in a string doesn't count).
    let semi = -1
    let pos = 0
    while (pos <= code.length) {
      const next = code.indexOf(';', pos)
      const end = next === -1 ? code.length : next
      if (code.slice(pos, end).trim()) {
        semi = next
        break
      }
      if (next === -1) {
        break
      }
      pos = next + 1
    }
    const keep = sql.slice(0, semi + 1)
    const rest = sql.slice(semi + 1)
    const restStart = semi + 1 + (rest.length - rest.trimStart().length)
    const pieces = code
      .slice(semi + 1)
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
    const looksLikeStatement = (p: string) => {
      const w = p.match(/^[A-Za-z]+/)?.[0]?.toUpperCase()
      return !!w && (READ_WORDS.includes(w) || WRITE_WORDS.has(w))
    }
    const mark: Span = [restStart, sql.trimEnd().length]
    if (classifyStatement(keep).kind === 'read' && !pieces.some(looksLikeStatement)) {
      return { kind: 'tail', keep, mark }
    }
    return { kind: 'multiple', count: pieces.length + 1, keep, mark }
  }
  const lead = sql.length - sql.trimStart().length
  if (WRITE_WORDS.has(c.keyword)) {
    const at = code.toUpperCase().search(new RegExp(`\\b${c.keyword}\\b`))
    return { kind: 'write', keyword: c.keyword, mark: [at, at + c.keyword.length] }
  }
  const word = sql.slice(lead).match(/^\S+/)?.[0] ?? c.keyword
  const suggest = closest(word, READ_WORDS)
  const mark: Span = [lead, lead + word.length]
  return suggest ? { kind: 'typo', word, suggest, mark } : { kind: 'typo', word, mark }
}

/** What the reason line says, in one short sentence. Empty for a read or an empty draft. */
export function reasonOf(v: Verdict): string {
  switch (v.kind) {
    case 'tail':
      return 'Text after the ; isn’t SQL. Run takes one statement.'
    case 'multiple':
      return `${v.count === 2 ? 'Two' : v.count} statements. Run takes one at a time.`
    case 'typo':
      return `${v.word} isn’t a SQL statement.`
    case 'write':
      return `${v.keyword} changes data. The view only reads; the agent runs it once you approve.`
    default:
      return ''
  }
}

/** The fix the reason line offers, as the draft it would leave. */
export function fixOf(v: Verdict, draft: string): { label: string; sql: string } | undefined {
  if (v.kind === 'tail') {
    return { label: 'Remove it', sql: v.keep }
  }
  if (v.kind === 'multiple') {
    return { label: 'Keep the first', sql: v.keep }
  }
  if (v.kind === 'typo' && v.suggest) {
    return {
      label: `Use ${v.suggest}`,
      sql: draft.slice(0, v.mark[0]) + v.suggest + draft.slice(v.mark[1])
    }
  }
  return undefined
}

/** The span the editor marks with a wavy underline. */
export function markOf(v: Verdict): Span | undefined {
  return v.kind === 'tail' || v.kind === 'multiple' || v.kind === 'typo' ? v.mark : undefined
}
