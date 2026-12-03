import { describe, expect, it } from 'vitest'
import { readBlocks } from '../src/d1-studio/app/blocks'

describe('readBlocks', () => {
  it('stops at a short block: the table shrank since the count was read', async () => {
    // Arrange
    const asked: Array<[number, number]> = []
    const read = (offset: number, limit: number) => {
      asked.push([offset, limit])
      return Promise.resolve(
        Array.from({ length: offset < 400 ? limit : 50 }, (_, i) => [offset + i])
      )
    }

    // Act
    const rows = await readBlocks(1, 1000, 200, read)

    // Assert
    expect(asked).toEqual([
      [1, 200],
      [201, 200],
      [401, 200]
    ])
    expect(rows).toHaveLength(450)
  })

  it('reads to the end in blocks, the last one only what is left, each after `before`', async () => {
    // Arrange
    const seen: Array<number> = []

    // Act
    const rows = await readBlocks(
      0,
      450,
      200,
      (offset, limit) => Promise.resolve(Array.from({ length: limit }, (_, i) => [offset + i])),
      (offset) => seen.push(offset)
    )

    // Assert
    expect(seen).toEqual([0, 200, 400])
    expect(rows.map(([n]) => n)).toEqual(Array.from({ length: 450 }, (_, i) => i))
  })
})
