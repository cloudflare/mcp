/**
 * Scaffolds a project for every OpenAPI and authentication choice, installs it
 * against this repository's @cloudflare/mcp, or with --pinned the build new
 * projects get, and runs its type check, tests and `cf build`. Needs pnpm and
 * network access, so it isn't part of `check`.
 *
 *   npm run smoke -w @cloudflare/create-mcp [-- --pinned --keep]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const mcpDir = fileURLToPath(new URL('../../mcp', import.meta.url))
const fixture = fileURLToPath(new URL('../test/fixtures/tickets.openapi.yaml', import.meta.url))
const keep = process.argv.includes('--keep')
const pinned = process.argv.includes('--pinned')

function run(command: string, args: ReadonlyArray<string>, cwd: string): void {
  console.log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

const root = mkdtempSync(join(tmpdir(), 'create-mcp-smoke-'))
console.log(`Working in ${root}`)

run('npm', ['run', 'build'], packageDir)
const tarball = pinned ? undefined : packLocal()

/** Packs this repository's @cloudflare/mcp into `root`. Returns the tarball's path. */
function packLocal(): string {
  run('npm', ['run', 'build'], mcpDir)
  run('npm', ['pack', '--pack-destination', root], mcpDir)
  const file = readdirSync(root).find((name) => name.endsWith('.tgz'))
  if (file === undefined) {
    throw new Error('npm pack wrote no tarball')
  }
  return join(root, file)
}

/** Makes the project install the tarball in place of the pinned build. */
function installFrom(path: string, project: string): void {
  const manifestPath = join(project, 'package.json')
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The package.json the scaffold just wrote.
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dependencies: Record<string, string>
  }
  manifest.dependencies['@cloudflare/mcp'] = `file:${path}`
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** Fails if the installed @cloudflare/mcp lacks the skill SETUP.md sends agents to. */
function checkSkill(project: string): void {
  const setup = readFileSync(join(project, 'SETUP.md'), 'utf8')
  const skill = /node_modules\/@cloudflare\/mcp\/\S+\/SKILL\.md/.exec(setup)?.[0]
  if (skill === undefined || !existsSync(join(project, skill))) {
    throw new Error(`SETUP.md names ${skill ?? 'no skill'}, which isn't installed`)
  }
}

const failures: Array<string> = []
for (const openapi of [fixture, 'none']) {
  for (const auth of ['none', 'oauth', 'bearer']) {
    const name = `${openapi === 'none' ? 'tools' : 'openapi'}-${auth}`
    const project = join(root, name)
    try {
      run(
        'node',
        [
          join(packageDir, 'dist/cli.js'),
          project,
          '--agent',
          '--openapi',
          openapi,
          '--auth',
          auth,
          '--base-url',
          'https://api.example.com/v1',
          '--package-manager',
          'pnpm',
          '--no-install'
        ],
        root
      )
      if (tarball !== undefined) {
        installFrom(tarball, project)
      }
      run('pnpm', ['install'], project)
      checkSkill(project)
      run('pnpm', ['run', 'typecheck'], project)
      run('pnpm', ['run', 'test'], project)
      run('pnpm', ['exec', 'cf', 'build'], project)
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

if (!keep) {
  rmSync(root, { recursive: true, force: true })
}
if (failures.length > 0) {
  console.error(`\nFailed:\n${failures.join('\n')}`)
  process.exitCode = 1
} else {
  console.log('\nEvery project type checked, passed its tests and built.')
}
