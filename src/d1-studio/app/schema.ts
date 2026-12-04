import { z } from 'zod'
import type { D1Cell } from '../contract'

/** A table in the console's schema list, with its columns. */
export interface SchemaTable {
  readonly name: string
  readonly cols: ReadonlyArray<{
    readonly name: string
    readonly type: string
    readonly pk: boolean
  }>
}

/**
 * Every table and its columns, in one read: one row per table, its columns as
 * JSON `[name, type, pk]`, so a read's 200 rows are 200 tables, not 200
 * columns (#444). Past those, the list says how many more there are. Tables
 * and views, as `TABLES_SQL` lists them: not SQLite's own (`sqlite_sequence`,
 * `sqlite_stat1`) or D1's (`_cf_…`).
 */
export const SCHEMA_SQL = `SELECT m.name AS tbl,
  (SELECT json_group_array(json_array(p.name, p.type, p.pk)) FROM (SELECT * FROM pragma_table_info(m.name) ORDER BY cid) p) AS cols
FROM sqlite_master m
WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND m.name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
ORDER BY m.name;`

/** A table's columns as the schema read sends them: `[name, type, pk]` each. */
const ColumnsSchema = z.array(z.tuple([z.string(), z.string().nullable(), z.number()]))

/** The schema read's tables, and how many it holds past those. */
export interface Schema {
  readonly tables: ReadonlyArray<SchemaTable>
  readonly more: number
}

const columnsOf = (cols: D1Cell) => {
  try {
    const parsed = ColumnsSchema.safeParse(JSON.parse(typeof cols === 'string' ? cols : '[]'))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

/** The schema read's rows as tables, and how many tables it holds past those (`rowCount` counts them all). */
export function schemaOf(o: {
  readonly rows: ReadonlyArray<ReadonlyArray<D1Cell>>
  readonly rowCount: number
}): Schema {
  const tables = o.rows.map(([tbl, cols]) => ({
    name: String(tbl),
    cols: columnsOf(cols ?? null).map(([name, type, pk]) => ({
      name,
      type: type ?? '',
      pk: pk > 0
    }))
  }))
  return { tables, more: Math.max(0, o.rowCount - o.rows.length) }
}
