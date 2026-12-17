/**
 * Fails when the repo's oxlint rules (scripts/oxlint-plugin-repo.ts) stop
 * matching what they should, or start matching what they shouldn't.
 *
 *   npx tsx scripts/check-lint-rules.ts
 *
 * Runs oxlint with both rules on scripts/lint-rules-fixtures/*.mjs. A line
 * ending in `// expect: <rule>` must be reported by that rule; every other
 * line must not be. oxlint exits 0 when a rule matches nothing, so without
 * this a regression in the plugin would quietly turn a rule off.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = join(root, 'scripts/lint-rules-fixtures')
const fixtures = readdirSync(dir)
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => join(dir, name))

const expected = new Set<string>()
for (const file of fixtures) {
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const rule = line.match(/\/\/ expect: ([a-z-]+)\s*$/)?.[1]
      if (rule) expected.add(`${relative(root, file)}:${i + 1} ${rule}`)
    })
}

const run = spawnSync(
  join(root, 'node_modules/.bin/oxlint'),
  ['-c', join(dir, 'oxlint.config.ts'), '--format', 'json', ...fixtures],
  { cwd: root, encoding: 'utf8' }
)
let report: {
  diagnostics: Array<{ code: string; filename: string; labels: Array<{ span: { line: number } }> }>
}
try {
  report = JSON.parse(run.stdout)
} catch {
  console.error(`oxlint gave no JSON report:\n${run.stdout}\n${run.stderr}`)
  process.exit(1)
}

const actual = new Set(
  report.diagnostics.map((d) => {
    const rule = d.code.replace(/^repo\((.*)\)$/, '$1')
    return `${relative(root, join(root, d.filename))}:${d.labels[0]?.span.line} ${rule}`
  })
)
const missed = [...expected].filter((key) => !actual.has(key))
const extra = [...actual].filter((key) => !expected.has(key))
for (const key of missed) console.log(`not reported: ${key}`)
for (const key of extra) console.log(`reported but not expected: ${key}`)
if (missed.length || extra.length) process.exit(1)
console.log(`check-lint-rules: ${expected.size} expected findings, all reported, nothing else`)
