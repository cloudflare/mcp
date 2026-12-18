import { expect, inject, it } from 'vitest'
import { drive, listTools, type DriveFixture, type DriveOutput } from '../helpers/drive'

/**
 * One CLI call from `scripts/drive.ts`, run in the workerd pool by
 * `scripts/drive.vitest.config.ts`. Not a `*.test.ts`, so `npm test` skips it.
 * The output goes back to the CLI as task metadata in the JSON report.
 */

declare module 'vitest' {
  export interface ProvidedContext {
    drive: string
  }
  export interface TaskMeta {
    drive?: DriveOutput | Record<string, string[]>
  }
}

it('drive', async ({ task }) => {
  const input = JSON.parse(inject('drive')) as { list: true } | (DriveFixture & { token?: string })
  task.meta.drive = 'list' in input ? await listTools() : await drive(input, input.token)
  expect(task.meta.drive).toBeDefined()
})
