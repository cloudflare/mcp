/** A line, nothing (left out), or a group of them. */
export type Lines = string | false | undefined | ReadonlyArray<Lines>

/** Joins lines, leaving out `false` and `undefined`, with a final newline. */
export function lines(...parts: ReadonlyArray<Lines>): string {
  return `${flatten(parts).join('\n')}\n`
}

function flatten(parts: ReadonlyArray<Lines>): Array<string> {
  return parts.flatMap((part) =>
    part === false || part === undefined ? [] : typeof part === 'string' ? [part] : flatten(part)
  )
}

/** A single-quoted TypeScript string literal. */
export function quote(value: string): string {
  const escaped = value
    .replaceAll('\\', String.raw`\\`)
    .replaceAll("'", String.raw`\'`)
    .replaceAll('\n', String.raw`\n`)
  return `'${escaped}'`
}

/**
 * The command that runs a package.json script. Always `run`: `pnpm deploy`
 * and `bun test` are built-in commands of their own.
 *
 * npm takes `options` as its own unless they follow `--`. pnpm passes a `--`
 * on to the script, and `cf` ignores every option after one.
 */
export function runScript(packageManager: string, script: string, options?: string): string {
  const separator = packageManager === 'npm' ? ' --' : ''
  return `${packageManager} run ${script}${options === undefined ? '' : `${separator} ${options}`}`
}
