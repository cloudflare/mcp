import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectFile } from './project.js'

/** Files a directory may hold and still count as empty. */
const IGNORABLE = new Set(['.DS_Store', '.git', '.jj', 'Thumbs.db'])

/** Whether `directory` is missing, or holds nothing but files like `.git`. */
export async function isEmptyDirectory(directory: string): Promise<boolean> {
  try {
    const entries = await readdir(directory)
    return entries.every((entry) => IGNORABLE.has(entry))
  } catch (error) {
    if (isCode(error, 'ENOENT')) {
      return true
    }
    if (isCode(error, 'ENOTDIR')) {
      return false
    }
    throw error
  }
}

/** Writes `files` under `root`, creating directories, and replacing files that exist. */
export async function writeProject(root: string, files: ReadonlyArray<ProjectFile>): Promise<void> {
  for (const file of files) {
    const path = join(root, ...file.path.split('/'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, file.contents)
  }
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}
