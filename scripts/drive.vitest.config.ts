import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import base from '../vitest.config'

// The repo's test pool (real worker, MSW), running only the one CLI call
// `scripts/drive.ts` passes in DRIVE_INPUT.
export default defineConfig({
  ...base,
  root: resolve(import.meta.dirname, '..'),
  test: {
    ...base.test,
    include: ['tests/drive/call.drive.ts'],
    provide: { drive: process.env.DRIVE_INPUT ?? '{}' }
  }
})
