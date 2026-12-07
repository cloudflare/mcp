import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyAllRows } from '../src/d1-studio/app/copy'
import { quoteIdentifier } from '../src/d1-studio/statement'

describe('copyAllRows', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stops reading once D1 runs out of rows: the table shrank since the count (#444)', async () => {
    // Arrange: 200 rows held of 1,000 counted, but only 250 left in D1.
    const copied: Array<string> = []
    vi.stubGlobal('navigator', {
      clipboard: {
        write: () => Promise.reject(new Error('no ClipboardItem here')),
        writeText: (text: string) => {
          copied.push(text)
          return Promise.resolve()
        }
      }
    })
    const asked: Array<number> = []
    const held = Array.from({ length: 200 }, (_, i) => [i])
    const readRest = (offset: number, limit: number) => {
      asked.push(offset)
      return Promise.resolve(
        Array.from({ length: Math.max(0, Math.min(limit, 250 - offset)) }, (_, i) => [offset + i])
      )
    }

    // Act
    const done = await copyAllRows({
      format: 'csv',
      columns: ['n'],
      rows: held,
      total: 1000,
      readRest
    })

    // Assert
    expect(asked).toEqual([200])
    expect(done).toEqual({ status: 'copied', rows: 250 })
    expect(copied[0]!.split('\n').filter(Boolean)).toHaveLength(251)
  })

  it('stops reading and writes nothing once Studio unmounts (a new result, or the view torn down)', async () => {
    // Arrange: 200 held of 1,000; Studio goes away while the first block is read.
    const copied: Array<string> = []
    vi.stubGlobal('navigator', {
      clipboard: {
        write: () => Promise.reject(new Error('no ClipboardItem here')),
        writeText: (text: string) => {
          copied.push(text)
          return Promise.resolve()
        }
      }
    })
    const lifetime = new AbortController()
    const asked: Array<number> = []
    const readRest = (offset: number, limit: number) => {
      asked.push(offset)
      lifetime.abort()
      return Promise.resolve(Array.from({ length: limit }, (_, i) => [offset + i]))
    }

    // Act
    const done = await copyAllRows({
      format: 'csv',
      columns: ['n'],
      rows: Array.from({ length: 200 }, (_, i) => [i]),
      total: 1000,
      readRest,
      signal: lifetime.signal
    })

    // Assert: one block, not four; nothing on the clipboard, no outcome to show.
    expect(asked).toEqual([200])
    expect(done).toBeUndefined()
    expect(copied).toEqual([])
  })

  it('copies only the rows held when no more can be read (a PRAGMA or EXPLAIN, #444)', async () => {
    vi.stubGlobal('navigator', {
      clipboard: {
        write: () => Promise.reject(new Error('no')),
        writeText: () => Promise.resolve()
      }
    })
    const held = Array.from({ length: 200 }, (_, i) => [i])
    const done = await copyAllRows({ format: 'json', columns: ['n'], rows: held, total: 900 })
    expect(done).toEqual({ status: 'copied', rows: 200 })
  })
})

describe('quoteIdentifier', () => {
  it('quotes a name as SQLite does, doubling a double quote (#444)', () => {
    expect(quoteIdentifier('a"b')).toBe('"a""b"')
  })
})
