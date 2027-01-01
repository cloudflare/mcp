import { spawn } from 'node:child_process'
import type { StdioOptions } from 'node:child_process'
import type { PackageManager } from './options.js'

/**
 * Runs `<packageManager> install` in `directory`. Resolves with whether it
 * succeeded; a failed install leaves the project for the user to install.
 */
export function install(
  packageManager: PackageManager,
  directory: string,
  stdio: StdioOptions
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(packageManager, ['install'], {
      cwd: directory,
      stdio,
      // Windows runs package managers through their .cmd shims.
      shell: process.platform === 'win32'
    })
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
}
