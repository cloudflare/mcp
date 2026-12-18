/**
 * Drive the MCP tools in `src/tools` through the real worker, with outbound
 * HTTP served from fixtures by the repo's MSW setup.
 *
 *   npx tsx scripts/drive.ts <tool> [args]          call a tool, print its JSON-RPC result and requests
 *       args                                         inline JSON or a .json file (default {})
 *       --endpoint                                   endpoint mode (/mcp?codemode=false), not Code Mode
 *       --oauth [scopes]                             connect with OAuth (comma-separated scopes, default baseline)
 *       --client <chatgpt|claude|codex|other>        simulate a client for --oauth (keeps tool result text)
 *       --http <file>                                JSON array of {method, url, status?, body} to serve
 *       --record <name>                              save as tests/golden/<name>.json
 *   npx tsx scripts/drive.ts record <name>          re-run a golden file and overwrite its expected output
 *   npx tsx scripts/drive.ts check [name]           replay golden files; fails when a tool's output drifts
 *   npx tsx scripts/drive.ts list                   tool -> modes -> golden files -> test files (generated)
 *
 * A call runs in the vitest workerd pool (scripts/drive.vitest.config.ts), so
 * auth, KV, the MCP transport and Worker Loader are real; only fetch() is mocked.
 * A request no fixture answers fails like a dropped connection and shows up
 * with "handled": false.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DriveFixture, DriveOutput } from '../tests/helpers/drive'

const ROOT = resolve(import.meta.dirname, '..')
const GOLDEN = join(ROOT, 'tests/golden')
const VITEST = join(ROOT, 'node_modules/.bin/vitest')

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function readJson<T>(arg: string): T {
  const text = existsSync(arg) ? readFileSync(arg, 'utf8') : arg
  try {
    return JSON.parse(text) as T
  } catch {
    return fail(`not JSON or a JSON file: ${arg}`)
  }
}

/** Run one input in the workerd pool and return what the test put in its task metadata. */
function runInPool(input: unknown): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'drive-'))
  let meta: unknown
  let failure: string | undefined
  try {
    const report = join(dir, 'report.json')
    const run = spawnSync(
      VITEST,
      [
        'run',
        '--config',
        'scripts/drive.vitest.config.ts',
        '--reporter=json',
        `--outputFile=${report}`
      ],
      { cwd: ROOT, env: { ...process.env, DRIVE_INPUT: JSON.stringify(input) }, encoding: 'utf8' }
    )
    meta = existsSync(report)
      ? (
          JSON.parse(readFileSync(report, 'utf8')) as {
            testResults: { assertionResults: { meta?: { drive?: unknown } }[] }[]
          }
        ).testResults[0]?.assertionResults[0]?.meta?.drive
      : undefined
    if (meta === undefined) failure = `vitest run failed:\n${run.stdout}\n${run.stderr}`
  } finally {
    // Before fail(): process.exit skips finally blocks.
    rmSync(dir, { recursive: true, force: true })
  }
  return failure === undefined ? meta : fail(failure)
}

function writeGolden(name: string, fixture: DriveFixture): string {
  const path = join(GOLDEN, `${name}.json`)
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`)
  return path
}

function goldenNames(): string[] {
  return readdirSync(GOLDEN)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
}

function oauthPreset(
  client: string | undefined,
  scopes: string[] | undefined
): DriveFixture['oauth'] {
  const presets: Record<string, { redirectUri?: string; clientName: string }> = {
    chatgpt: {
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      clientName: 'openai-mcp'
    },
    claude: { clientName: 'claude-code' },
    codex: { clientName: 'codex-mcp-client' },
    other: { clientName: 'other-client' }
  }
  const preset = client ? presets[client] : undefined
  if (client && !preset)
    fail(`unknown --client ${client} (expected: ${Object.keys(presets).join(', ')})`)
  return {
    ...(scopes && { scopes }),
    ...preset,
    scopeChallenge: 'tool'
  }
}

function call(args: string[]): void {
  const [tool, ...rest] = args
  if (!tool || tool.startsWith('--'))
    fail(
      'usage: drive.ts <tool> [args] [--endpoint] [--oauth [scopes]] [--client <name>] [--http <file>] [--record <name>]'
    )
  const positional: string[] = []
  let endpoint = false
  let useOauth = false
  let oauthScopes: string[] | undefined
  let oauthClient: string | undefined
  let httpFile: string | undefined
  let record: string | undefined
  /** The value after a flag; a missing one, or another flag, is an error rather than undefined. */
  const value = (i: number): string => {
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) fail(`${rest[i]} needs a value`)
    return next
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? ''
    if (arg === '--endpoint') endpoint = true
    else if (arg === '--oauth') {
      useOauth = true
      const next = rest[i + 1]
      if (
        next !== undefined &&
        !next.startsWith('--') &&
        !next.startsWith('{') &&
        !existsSync(next)
      ) {
        oauthScopes = next.split(',').filter(Boolean)
        i++
      }
    } else if (arg === '--client') {
      useOauth = true
      oauthClient = value(i++)
    } else if (arg === '--http') httpFile = value(i++)
    else if (arg === '--record') record = value(i++)
    else if (arg.startsWith('--')) fail(`unknown flag ${arg}`)
    else positional.push(arg)
  }
  if (positional.length > 1) fail(`expected one arguments value, got: ${positional.join(' ')}`)
  const fixture: DriveFixture = {
    tool,
    arguments: positional[0] ? readJson(positional[0]) : {},
    ...(endpoint && { mode: 'endpoint' as const }),
    ...(useOauth && { oauth: oauthPreset(oauthClient, oauthScopes) }),
    ...(httpFile && { http: readJson(httpFile) })
  }
  // Same token the replay uses, so a recording replays byte for byte.
  const output = runInPool({ ...fixture, token: record && `cfat_drive_${record}` }) as DriveOutput
  console.log(JSON.stringify(output, null, 2))
  if (record) console.error(`recorded ${writeGolden(record, { ...fixture, expected: output })}`)
}

function rerecord(name: string | undefined): void {
  if (!name) fail('usage: drive.ts record <name>')
  const path = join(GOLDEN, `${name}.json`)
  if (!existsSync(path)) fail(`no golden file ${path}`)
  const { expected: _old, ...fixture } = readJson<DriveFixture>(path)
  const output = runInPool({ ...fixture, token: `cfat_drive_${name}` }) as DriveOutput
  console.log(JSON.stringify(output, null, 2))
  console.error(`recorded ${writeGolden(name, { ...fixture, expected: output })}`)
}

/** `text` as a regular expression that matches only itself. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function check(name: string | undefined): void {
  // A typo would match no test, and vitest exits 0 when a filter matches nothing.
  if (name && !existsSync(join(GOLDEN, `${name}.json`))) {
    fail(`no golden file ${join(GOLDEN, `${name}.json`)} (have: ${goldenNames().join(', ')})`)
  }
  const filter = name ? ['-t', `golden tool calls ${escapeRegExp(name)}$`] : []
  const run = spawnSync(VITEST, ['run', 'tests/golden.test.ts', ...filter], {
    cwd: ROOT,
    stdio: 'inherit'
  })
  process.exit(run.status ?? 1)
}

/**
 * The hand-written tools (the ones Code Mode lists, from src/tools) with their
 * golden files and the test files that name them. Endpoint mode's generated
 * API operation tools are summed up in one line.
 */
function list(): void {
  const modes = runInPool({ list: true }) as { codemode: string[]; endpoint: string[] }
  const tests = readdirSync(join(ROOT, 'tests'))
    .filter((file) => file.endsWith('.test.ts'))
    .map((file) => [file, readFileSync(join(ROOT, 'tests', file), 'utf8')] as const)
  const goldens = goldenNames().map((name) => ({
    name,
    fixture: readJson<DriveFixture>(join(GOLDEN, `${name}.json`))
  }))
  const goldenFor = (match: (fixture: DriveFixture) => boolean) =>
    goldens
      .filter(({ fixture }) => match(fixture))
      .map(({ name }) => name)
      .join(', ') || '-'
  for (const tool of [...modes.codemode].sort()) {
    const inModes = (['codemode', 'endpoint'] as const).filter((mode) => modes[mode].includes(tool))
    const quoted = new RegExp(`['"]${tool}['"]`)
    const files = tests.filter(([, text]) => quoted.test(text)).map(([file]) => file)
    console.log(tool)
    console.log(`  modes:  ${inModes.join(', ')}`)
    console.log(`  golden: ${goldenFor((f) => f.tool === tool)}`)
    console.log(`  tests:  ${files.join(', ') || '-'}`)
  }
  const generated = modes.endpoint.filter((tool) => !modes.codemode.includes(tool))
  console.log(`endpoint mode: ${generated.length} generated API operation tools (src/generated)`)
  console.log(`  golden: ${goldenFor((f) => f.mode === 'endpoint' && generated.includes(f.tool))}`)
}

const [command, ...args] = process.argv.slice(2)
if (!command || command === '--help' || command === '-h') {
  const header = readFileSync(import.meta.filename, 'utf8').split('*/')[0]
  console.log(
    header
      .split('\n')
      .slice(1)
      .map((line) => line.replace(/^ \* ?/, ''))
      .join('\n')
  )
} else if (command === 'check') check(args[0])
else if (command === 'record') rerecord(args[0])
else if (command === 'list') list()
else call([command, ...args])
