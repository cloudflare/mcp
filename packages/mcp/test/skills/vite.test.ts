/// <reference types="node" />
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import ts from 'typescript'
import { build, createServer as createViteServer } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from '../../src/index.js'
import type { SkillFiles } from '../../src/beta/skills/index.js'
import { mcp } from '../../src/vite.js'
import type { McpViteOptions } from '../../src/vite.js'
import { connect } from '../helpers.js'

const tempDirs: Array<string> = []

interface BuiltSkillsModule {
  readonly all?: SkillFiles
  readonly one?: SkillFiles
  readonly entryFile?: SkillFiles
  readonly withExtra?: SkillFiles
  readonly default?: SkillFiles
}

function isSkillFiles(value: unknown): value is SkillFiles {
  return (
    typeof value === 'object' &&
    value !== null &&
    'list' in value &&
    typeof value.list === 'function' &&
    'read' in value &&
    typeof value.read === 'function'
  )
}

function asBuiltSkillsModule(value: unknown): BuiltSkillsModule {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Expected ES module namespace object')
  }
  return value
}

function makeProject(files: Readonly<Record<string, string | Uint8Array>>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cloudflare-mcp-vite-skills-')))
  tempDirs.push(dir)
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(dir, relativePath)
    mkdirSync(dirname(fullPath), { recursive: true })
    if (typeof content === 'string') {
      writeFileSync(fullPath, content, 'utf8')
    } else {
      writeFileSync(fullPath, content)
    }
  }
  return dir
}

async function buildEntry(
  root: string,
  entry: string,
  options?: McpViteOptions
): Promise<{ readonly code: string; readonly exports: BuiltSkillsModule }> {
  const outDir = join(root, 'dist')
  await build({
    root,
    logLevel: 'silent',
    plugins: [mcp(options)],
    build: {
      outDir,
      minify: false,
      target: 'es2023',
      lib: {
        entry: join(root, entry),
        formats: ['es'],
        fileName: () => 'out.js'
      }
    }
  })
  const outFile = join(outDir, 'out.js')
  const code = await readFile(outFile, 'utf8')
  const mod: unknown = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
  return { code, exports: asBuiltSkillsModule(mod) }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

const RELEASE_SKILL = [
  '---',
  'name: release-notes',
  'description: Draft release notes',
  '---',
  '# Release Notes',
  ''
].join('\n')

const TRIAGE_SKILL = [
  '---',
  'name: triage',
  'description: Triage issues',
  '---',
  '# Triage',
  ''
].join('\n')

const BINARY_BYTES = new Uint8Array([0, 1, 2, 128, 255])

describe('mcp Vite plugin (?source=skills and ?source=skill)', () => {
  it('bundles ?source=skills directories and ?source=skill single entries with UTF-8 strings and binary base64', async () => {
    const root = makeProject({
      'skills/.DS_Store': 'hidden',
      'skills/release-notes/SKILL.md': RELEASE_SKILL,
      'skills/release-notes/references/style.md': '# Style\n',
      'skills/release-notes/sample.bin': BINARY_BYTES,
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': [
        "import all from './skills?source=skills'",
        "import one from './skills/release-notes?source=skill'",
        "import entryFile from './skills/triage/SKILL.md?source=skill'",
        "import withExtra from './skills?foo=1&source=skills'",
        'export { all, one, entryFile, withExtra }'
      ].join('\n')
    })

    const { code, exports: mod } = await buildEntry(root, 'entry.ts')
    // UTF-8 markdown is emitted directly as plain strings, while binary files use base64.
    expect(code).toContain('# Release Notes')
    expect(code).toContain('atob(')

    expect(isSkillFiles(mod.all)).toBe(true)
    expect(isSkillFiles(mod.one)).toBe(true)
    expect(isSkillFiles(mod.entryFile)).toBe(true)
    expect(isSkillFiles(mod.withExtra)).toBe(true)
    if (!isSkillFiles(mod.all) || !isSkillFiles(mod.one) || !isSkillFiles(mod.entryFile)) {
      throw new Error('Expected SkillFiles exports')
    }

    // Verify full collection via createServer + SkillsClient.
    const allServer = createServer({
      name: 'vite-all',
      version: '1.0.0',
      skills: mod.all
    })
    const allClient = await connect(allServer, { protocolVersion: '2026-07-28' })
    const allSkills = new SkillsClient(allClient)
    const listed = await allSkills.list()
    expect(listed.skills.map((s) => s.uri)).toEqual([
      'skill://release-notes/SKILL.md',
      'skill://triage/SKILL.md'
    ])
    const release = listed.skills[0]
    if (!release) {
      throw new Error('Expected release-notes skill')
    }
    expect((await allSkills.read(release, 'sample.bin')).bytes).toEqual(BINARY_BYTES)

    // Verify single-skill directory import lists only release-notes.
    const oneServer = createServer({
      name: 'vite-one',
      version: '1.0.0',
      skills: mod.one
    })
    const oneClient = await connect(oneServer, { protocolVersion: '2026-07-28' })
    expect((await new SkillsClient(oneClient).list()).skills.map((s) => s.uri)).toEqual([
      'skill://release-notes/SKILL.md'
    ])

    // Verify SKILL.md?source=skill entry import lists only triage.
    const entryServer = createServer({
      name: 'vite-entry',
      version: '1.0.0',
      skills: mod.entryFile
    })
    const entryClient = await connect(entryServer, { protocolVersion: '2026-07-28' })
    expect((await new SkillsClient(entryClient).list()).skills.map((s) => s.uri)).toEqual([
      'skill://triage/SKILL.md'
    ])
  })

  it('fails at build time for invalid SKILL.md, empty dirs, missing SKILL.md, limits, symlinks, and paths outside root', async () => {
    const invalidRoot = makeProject({
      'skills/broken/SKILL.md': '---\nname: broken\n---\nMissing description\n',
      'entry.ts': "export { default } from './skills?source=skills'\n"
    })
    await expect(buildEntry(invalidRoot, 'entry.ts')).rejects.toThrow(/description|broken/i)

    const emptyRoot = makeProject({
      'skills/.gitkeep': '',
      'entry.ts': "export { default } from './skills?source=skills'\n"
    })
    await expect(buildEntry(emptyRoot, 'entry.ts')).rejects.toThrow(/Unexpected skill count/)

    const missingSingleRoot = makeProject({
      'skills/triage/notes.md': '# Not a SKILL.md\n',
      'entry.ts': "export { default } from './skills/triage?source=skill'\n"
    })
    await expect(buildEntry(missingSingleRoot, 'entry.ts')).rejects.toThrow(/Missing SKILL\.md/)

    const limitsRoot = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/extra.md': '# Extra\n',
      'entry.ts': "export { default } from './skills?source=skills'\n"
    })
    await expect(
      buildEntry(limitsRoot, 'entry.ts', { skills: { limits: { files: 1 } } })
    ).rejects.toThrow(/limit|files/i)

    const outsideRoot = makeProject({
      'entry.ts': "export { default } from '../outside?source=skill'\n"
    })
    await expect(buildEntry(outsideRoot, 'entry.ts')).rejects.toThrow(
      /Only project subdirectories are supported for \?source=skill imports/
    )

    const symlinkFileRoot = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'other.txt': 'hello',
      'entry.ts': "export { default } from './skills?source=skills'\n"
    })
    symlinkSync(join(symlinkFileRoot, 'other.txt'), join(symlinkFileRoot, 'skills/triage/link.txt'))
    await expect(buildEntry(symlinkFileRoot, 'entry.ts')).rejects.toThrow(
      /Symlinks are not supported/
    )

    const symlinkParentRoot = makeProject({
      'real-skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': "export { default } from './skills?source=skills'\n"
    })
    symlinkSync(join(symlinkParentRoot, 'real-skills'), join(symlinkParentRoot, 'skills'))
    await expect(buildEntry(symlinkParentRoot, 'entry.ts')).rejects.toThrow(
      /Symlinks are not supported/
    )
  })

  it('invalidates the virtual skills module via the plugin hotUpdate hook when a skill file changes in dev', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': "export { default } from './skills?source=skills'\n"
    })

    const server = await createViteServer({
      root,
      logLevel: 'silent',
      server: { middlewareMode: true },
      appType: 'custom',
      plugins: [mcp()]
    })
    try {
      const firstMod = asBuiltSkillsModule(await server.ssrLoadModule('/entry.ts'))
      if (!isSkillFiles(firstMod.default)) {
        throw new Error('Expected SkillFiles default export')
      }
      const firstMd = new TextDecoder().decode(await firstMod.default.read('triage/SKILL.md'))
      expect(firstMd).toContain('Triage issues')

      const skillPath = join(root, 'skills/triage/SKILL.md')
      writeFileSync(skillPath, TRIAGE_SKILL.replace('Triage issues', 'Updated triage'), 'utf8')

      const ssrEnv = server.environments.ssr
      if (!ssrEnv) {
        throw new Error('Expected Vite SSR environment')
      }
      const virtualId = `\0cloudflare-mcp:skills:${JSON.stringify([join(root, 'skills'), false])}.js`
      const virtualMod = ssrEnv.moduleGraph.getModuleById(virtualId)
      expect(virtualMod).toBeDefined()

      const plugin = server.config.plugins.find((p) => p.name === 'cloudflare-mcp')
      const hotUpdate =
        plugin && typeof plugin.hotUpdate === 'function' ? plugin.hotUpdate : undefined
      expect(hotUpdate).toBeDefined()

      const updated = await hotUpdate?.call(
        {
          environment: ssrEnv,
          meta: { rollupVersion: '', rolldownVersion: '', viteVersion: '', watchMode: true },
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: (err) => {
            throw new Error(typeof err === 'string' ? err : err.message)
          }
        },
        {
          type: 'update',
          file: skillPath,
          timestamp: Date.now(),
          modules: [],
          read: () => Promise.resolve(''),
          server
        }
      )
      expect(updated).toEqual(virtualMod ? [virtualMod] : [])

      const secondMod = asBuiltSkillsModule(await server.ssrLoadModule('/entry.ts'))
      if (!isSkillFiles(secondMod.default)) {
        throw new Error('Expected SkillFiles default export')
      }
      const secondMd = new TextDecoder().decode(await secondMod.default.read('triage/SKILL.md'))
      expect(secondMd).toContain('Updated triage')
    } finally {
      await server.close()
    }
  })

  it('types ?source=skills and ?source=skill imports via client.d.ts without Node or Vite types', () => {
    const pkgRoot = join(import.meta.dirname, '../..')
    const root = makeProject({
      'consumer.ts': [
        `/// <reference path="${join(pkgRoot, 'client.d.ts')}" />`,
        "import skills from './skills?source=skills'",
        "import skillsExtra from './skills?v=1&source=skills'",
        "import one from './skills/triage?source=skill'",
        "import oneExtra from './skills/triage/SKILL.md?v=1&source=skill'",
        "import { createServer } from '@cloudflare/mcp'",
        'export const server = createServer({ name: "typed", version: "1.0.0", skills })',
        'export const listAll = [skills, skillsExtra, one, oneExtra]'
      ].join('\n')
    })

    const program = ts.createProgram([join(root, 'consumer.ts')], {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'],
      types: [],
      strict: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: pkgRoot,
      paths: {
        '@cloudflare/mcp': ['./src/index.ts'],
        '@cloudflare/mcp/beta/skills': ['./src/beta/skills/index.ts'],
        '@cloudflare/mcp/openapi': ['./src/openapi/index.ts']
      }
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([])
  })
})
