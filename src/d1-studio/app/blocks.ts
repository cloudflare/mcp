import type { D1Cell } from '../contract'

type Rows = ReadonlyArray<ReadonlyArray<D1Cell>>

/**
 * Rows `from` to `to` (exclusive), read `block` at a time with `read`, in
 * order. A block shorter than asked is the end: the table shrank since the
 * count was read, so no more OFFSETs are sent. `before` runs before each block
 * with its offset (progress, or a throw that stops a superseded copy).
 */
export async function readBlocks(
  from: number,
  to: number,
  block: number,
  read: (offset: number, limit: number) => Promise<Rows>,
  before?: (offset: number) => void
): Promise<Rows> {
  const out: Array<ReadonlyArray<D1Cell>> = []
  for (let off = from; off < to; off += block) {
    before?.(off)
    const asked = Math.min(block, to - off)
    const rows = await read(off, asked)
    out.push(...rows)
    if (rows.length < asked) {
      break
    }
  }
  return out
}
