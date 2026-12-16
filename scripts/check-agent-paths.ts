/**
 * Fails when agent-facing docs or skills name a repo path that doesn't exist.
 *
 *   npx tsx scripts/check-agent-paths.ts
 *
 * Scans AGENTS.md, CLAUDE.md, README.md, TELEMETRY.md, docs/*.md and every
 * text file under .agents/. A path is a token that starts with a top-level
 * repo folder (src/, tests/, scripts/, docs/, packages/, bench/, .agents/,
 * .github/), optionally after ../ segments, and ends before whitespace, a
 * backtick, #, ?, : or a bracket, so `a.ts`/`b.ts`, x.md#anchor and
 * src/a.ts:42 name a.ts, b.ts, x.md and src/a.ts. Paths inside URLs, globs and
 * <placeholders> are skipped whole, and so are extensionless tokens that name no
 * file, such as the prose "tests/local dev". Relative paths resolve from the
 * file that names them; an import without its extension matches .ts, .tsx,
 * .json, .mjs or /index.ts.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const ROOTS = ['src', 'tests', 'scripts', 'docs', 'packages', 'bench', '.agents', '.github']
const TOP_LEVEL_DOCS = ['AGENTS.md', 'CLAUDE.md', 'README.md', 'TELEMETRY.md']
const TEXT = /\.(md|ts|tsx|mjs|js|sh|tla|cfg|json|txt)$|(^|\/)(expected|mutants)$/
const PATH = new RegExp(
  '(?<![\\w./:@-])((?:\\.\\./)*(?:' +
    ROOTS.map((r) => r.replace('.', '\\.')).join('|') +
    ')/[^\\s\'"`#?:()\\[\\]{},;|>]*)',
  'g'
)

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const files = [
  ...TOP_LEVEL_DOCS.map((f) => join(root, f)).filter(existsSync),
  ...walk(join(root, 'docs')).filter((f) => f.endsWith('.md')),
  ...walk(join(root, '.agents')).filter((f) => TEXT.test(f))
]

function resolves(base: string): boolean {
  return ['', '.ts', '.tsx', '.json', '.mjs', '/index.ts'].some((ext) => existsSync(base + ext))
}

let missing = 0
for (const file of files) {
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      for (const match of line.matchAll(PATH)) {
        // A glob or a <placeholder> names no one file.
        if (/[*<]/.test(match[1])) continue
        const token = match[1].replace(/\.+$/, '')
        const base = token.startsWith('../') ? dirname(file) : root
        if (resolves(normalize(join(base, token)))) continue
        // "tests/local dev": prose, not a path, unless it has an extension, ends in /,
        // or is a relative import (an import may leave the extension off).
        if (!token.startsWith('../') && !/\.[a-z]+$|\/$/.test(token)) continue
        missing++
        console.log(relative(root, file) + ':' + (i + 1) + ': ' + token + ' does not exist')
      }
    })
}

if (missing) {
  console.log('\n' + missing + ' missing path(s). Fix the reference, or restore the file.')
  process.exit(1)
}
console.log('check-agent-paths: ' + files.length + ' files, every referenced path exists')
