import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { main } from '../src/main.js'
import type { Io, JsonResult } from '../src/main.js'

const FIXTURE = fileURLToPath(new URL('fixtures/tickets.openapi.yaml', import.meta.url))

let cwd: string

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'create-mcp-test-'))
})

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true })
})

async function run(
  argv: ReadonlyArray<string>,
  io: Partial<Io> = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const chunks = { stdout: '', stderr: '' }
  stdout.on('data', (chunk: Buffer) => (chunks.stdout += chunk.toString()))
  stderr.on('data', (chunk: Buffer) => (chunks.stderr += chunk.toString()))
  const code = await main(argv, {
    cwd,
    env: {},
    stdinIsTTY: false,
    stdout,
    stderr,
    ...io
  })
  return { code, ...chunks }
}

function json(stdout: string): JsonResult {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- What main() printed with --json.
  return JSON.parse(stdout) as JsonResult
}

describe('agent mode', () => {
  it('scaffolds a project from flags', async () => {
    const { code, stdout } = await run([
      'acme',
      '--agent',
      '--openapi',
      FIXTURE,
      '--auth',
      'bearer',
      '--no-install'
    ])
    expect(code).toBe(0)
    expect(stdout).toContain(`Created acme in ${join(cwd, 'acme')}`)
    expect(stdout).toContain('Ask your coding agent to follow SETUP.md')
    expect(readFileSync(join(cwd, 'acme/src/openapi.yaml'), 'utf8')).toBe(
      readFileSync(FIXTURE, 'utf8')
    )
    expect(readFileSync(join(cwd, 'acme/cloudflare.config.ts'), 'utf8')).toContain(
      "API_BASE_URL: bindings.text('https://api.tickets.example/v1')"
    )
    expect(existsSync(join(cwd, 'acme/SETUP.md'))).toBe(true)
  })

  it('prints the result as JSON', async () => {
    const { code, stdout } = await run([
      'acme',
      '--agent',
      '--json',
      '--openapi',
      'none',
      '--auth',
      'oauth',
      '--oauth-scopes',
      'read',
      '--no-install'
    ])
    expect(code).toBe(0)
    const result = json(stdout)
    expect(result).toMatchObject({
      ok: true,
      directory: join(cwd, 'acme'),
      name: 'acme',
      installed: null,
      next: ['cd acme', 'pnpm install', expect.stringContaining('pnpm run dev'), expect.any(String)]
    })
    expect(result.ok && result.files).toContain('.dev.vars.example')
    expect(result.ok && result.openItems).toHaveLength(2)
  })

  it('downloads an OpenAPI document', async () => {
    const { code } = await run(
      [
        'acme',
        '--agent',
        '--openapi',
        'https://api.acme.com/openapi.json',
        '--auth',
        'none',
        '--no-install'
      ],
      {
        fetch: async () =>
          Response.json({ openapi: '3.1.0', servers: [{ url: 'https://api.acme.com' }], paths: {} })
      }
    )
    expect(code).toBe(0)
    expect(existsSync(join(cwd, 'acme/src/openapi.json'))).toBe(true)
  })

  it('names every missing choice', async () => {
    const { code, stderr } = await run(['--agent'])
    expect(code).toBe(1)
    expect(stderr).toContain('error: Pass the directory to create')
    expect(stderr).toContain('error: --openapi is required')
    expect(stderr).toContain('error: --auth is required')
  })

  it('reports problems as JSON with --json', async () => {
    const { code, stdout } = await run(['acme', '--agent', '--json', '--openapi', 'none'])
    expect(code).toBe(1)
    expect(json(stdout)).toEqual({
      ok: false,
      problems: ['--auth is required: one of none, oauth, bearer']
    })
  })

  it('runs when stdin is not a terminal, and says why it asks nothing', async () => {
    const { code, stderr } = await run(['acme'])
    expect(code).toBe(1)
    expect(stderr).toContain('stdin is not a terminal')
  })

  it("doesn't write into a directory that isn't empty without --force", async () => {
    const argv = ['acme', '--agent', '--openapi', 'none', '--auth', 'none', '--no-install']
    await run(argv)
    writeFileSync(join(cwd, 'acme/notes.txt'), 'mine')
    const refused = await run(argv)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("acme isn't empty: pass --force")
    expect((await run([...argv, '--force'])).code).toBe(0)
    expect(readFileSync(join(cwd, 'acme/notes.txt'), 'utf8')).toBe('mine')
  })

  it('writes nothing when the document is unusable', async () => {
    writeFileSync(join(cwd, 'notes.yaml'), 'name: not a spec\n')
    const { code, stderr } = await run([
      'acme',
      '--agent',
      '--openapi',
      'notes.yaml',
      '--auth',
      'none',
      '--no-install'
    ])
    expect(code).toBe(1)
    expect(stderr).toContain('--openapi: notes.yaml is not an OpenAPI document')
    expect(existsSync(join(cwd, 'acme'))).toBe(false)
  })
})

describe('flags', () => {
  it('prints help and the version', async () => {
    expect((await run(['--help'])).stdout).toContain('Usage')
    expect((await run(['-v'])).stdout).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('refuses an unknown flag', async () => {
    const { code, stderr } = await run(['--openapi-url', 'x'])
    expect(code).toBe(1)
    expect(stderr).toContain("Unknown option '--openapi-url'")
  })
})
