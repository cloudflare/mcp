import { describe, expect, it } from 'vitest'
import { drive, type DriveFixture } from './helpers/drive'

declare global {
  // Vite's, narrowed to the one call below (vite/client types would also retype `?raw` imports).
  interface ImportMeta {
    glob<T>(pattern: string, options: { eager: true; import: 'default' }): Record<string, T>
  }
}

/**
 * Replays every recorded tool call in `tests/golden/` through the real worker
 * and fails when a tool's output or outbound requests drift from the recording.
 * Record one with `npx tsx scripts/drive.ts <tool> <args> --record <name>`.
 */
const fixtures = import.meta.glob<DriveFixture>('./golden/*.json', {
  eager: true,
  import: 'default'
})

const cases = Object.entries(fixtures).map(
  ([path, fixture]) => [path.slice('./golden/'.length, -'.json'.length), fixture] as const
)

describe('golden tool calls', () => {
  it('has recordings', () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it.each(cases)('%s', async (name, fixture) => {
    const rerecord = `if the change is intended: npx tsx scripts/drive.ts record ${name}`
    expect(fixture.expected, rerecord).toBeDefined()
    expect(await drive(fixture, `cfat_drive_${name}`), rerecord).toEqual(fixture.expected)
  })
})
