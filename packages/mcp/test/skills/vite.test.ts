/// <reference types="node" />
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import ts from 'typescript'
import { build, createServer as createViteServer } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from '../../src/index.js'
import { packedSkillFiles } from '../../src/skills/index.js'
import type { SkillFiles } from '../../src/skills/index.js'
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
  options?: McpViteOptions,
  alias: Record<string, string> = {}
): Promise<{ readonly code: string; readonly exports: BuiltSkillsModule }> {
  const outDir = join(root, 'dist')
  await build({
    root,
    logLevel: 'silent',
    plugins: [mcp(options)],
    resolve: { alias },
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

describe('mcp Vite plugin (?mcp-skills and ?mcp-skill)', () => {
  it('packs ?mcp-skills directories and ?mcp-skill single entries into a single ArrayBuffer with zero-copy views', async () => {
    const root = makeProject({
      'skills/.DS_Store': 'hidden',
      'skills/release-notes/SKILL.md': RELEASE_SKILL,
      'skills/release-notes/references/style.md': '# Style\n',
      'skills/release-notes/sample.bin': BINARY_BYTES,
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': [
        "import all from './skills?mcp-skills'",
        "import one from './skills/release-notes?mcp-skill'",
        "import entryFile from './skills/triage/SKILL.md?mcp-skill'",
        "import withExtra from './skills?foo=1&mcp-skills'",
        'export { all, one, entryFile, withExtra }'
      ].join('\n')
    })

    const { code, exports: mod } = await buildEntry(root, 'entry.ts')
    expect(code).not.toContain('atob(')
    expect(code).toContain('packedSkillFiles')

    expect(isSkillFiles(mod.all)).toBe(true)
    expect(isSkillFiles(mod.one)).toBe(true)
    expect(isSkillFiles(mod.entryFile)).toBe(true)
    expect(isSkillFiles(mod.withExtra)).toBe(true)
    if (!isSkillFiles(mod.all) || !isSkillFiles(mod.one) || !isSkillFiles(mod.entryFile)) {
      throw new Error('Expected SkillFiles exports')
    }

    const allServer = createServer({ name: 'vite-all', version: '1.0.0', skills: mod.all })
    const allSkills = new SkillsClient(await connect(allServer, { protocolVersion: '2026-07-28' }))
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

    // Zero-copy views share the same underlying packed ArrayBuffer.
    const skillView = await mod.all.read('release-notes/SKILL.md')
    const binView = await mod.all.read('release-notes/sample.bin')
    expect(skillView.buffer).toBe(binView.buffer)
    expect(binView.byteOffset).toBeGreaterThan(0)

    const oneServer = createServer({ name: 'vite-one', version: '1.0.0', skills: mod.one })
    expect(
      (
        await new SkillsClient(await connect(oneServer, { protocolVersion: '2026-07-28' })).list()
      ).skills.map((s) => s.uri)
    ).toEqual(['skill://release-notes/SKILL.md'])

    const entryServer = createServer({
      name: 'vite-entry',
      version: '1.0.0',
      skills: mod.entryFile
    })
    expect(
      (
        await new SkillsClient(await connect(entryServer, { protocolVersion: '2026-07-28' })).list()
      ).skills.map((s) => s.uri)
    ).toEqual(['skill://triage/SKILL.md'])
  })

  it('reports readable build-time errors for invalid SKILL.md, empty dirs, missing SKILL.md, and limits', async () => {
    const invalidRoot = makeProject({
      'skills/broken/SKILL.md': '---\nname: broken\n---\nMissing description\n',
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    await expect(buildEntry(invalidRoot, 'entry.ts')).rejects.toThrow(/broken.*description/i)

    const emptyRoot = makeProject({
      'skills/.gitkeep': '',
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    await expect(buildEntry(emptyRoot, 'entry.ts')).rejects.toThrow(/No skills found/)

    const missingSingleRoot = makeProject({
      'skills/triage/notes.md': '# Not a SKILL.md\n',
      'entry.ts': "export { default } from './skills/triage?mcp-skill'\n"
    })
    await expect(buildEntry(missingSingleRoot, 'entry.ts')).rejects.toThrow(
      /Missing SKILL\.md.*use \?mcp-skills/
    )

    const limitsRoot = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/extra.md': '# Extra\n',
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    await expect(
      buildEntry(limitsRoot, 'entry.ts', { skills: { limits: { files: 1 } } })
    ).rejects.toThrow(/limit|files/i)
  })

  it('rejects paths outside project root and symlinks (both files and parent directories)', async () => {
    const outsideRoot = makeProject({
      'entry.ts': "export { default } from '../outside?mcp-skill'\n"
    })
    await expect(buildEntry(outsideRoot, 'entry.ts')).rejects.toThrow(
      /Only project subdirectories are supported for \?mcp-skill imports/
    )

    const symlinkFileRoot = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'other.txt': 'hello',
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    symlinkSync(join(symlinkFileRoot, 'other.txt'), join(symlinkFileRoot, 'skills/triage/link.txt'))
    await expect(buildEntry(symlinkFileRoot, 'entry.ts')).rejects.toThrow(
      /Symlinks are not supported/
    )

    const symlinkParentRoot = makeProject({
      'real-skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    symlinkSync(join(symlinkParentRoot, 'real-skills'), join(symlinkParentRoot, 'skills'))
    await expect(buildEntry(symlinkParentRoot, 'entry.ts')).rejects.toThrow(
      /Symlinks are not supported/
    )
  })

  it('invalidates the virtual skills module on hotUpdate for files inside the folder, ignoring sibling prefixes', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills-other/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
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
      expect(new TextDecoder().decode(await firstMod.default.read('triage/SKILL.md'))).toContain(
        'Triage issues'
      )

      const ssrEnv = server.environments.ssr
      if (!ssrEnv) {
        throw new Error('Expected Vite SSR environment')
      }
      const virtualMod = [...ssrEnv.moduleGraph.idToModuleMap.values()].find((m) =>
        m.id?.startsWith('\0cloudflare-mcp:skills:')
      )
      expect(virtualMod).toBeDefined()

      const plugin = server.config.plugins.find((p) => p.name === 'cloudflare-mcp')
      const hotUpdate =
        plugin && typeof plugin.hotUpdate === 'function' ? plugin.hotUpdate : undefined
      expect(hotUpdate).toBeDefined()

      const hookCtx = {
        environment: ssrEnv,
        meta: { rollupVersion: '', rolldownVersion: '', viteVersion: '', watchMode: true },
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: (err: string | { readonly message: string }) => {
          throw new Error(typeof err === 'string' ? err : err.message)
        }
      }

      const update = (file: string) =>
        hotUpdate?.call(hookCtx, {
          type: 'update',
          file,
          timestamp: Date.now(),
          modules: [],
          read: () => Promise.resolve(''),
          server
        })
      const siblingResult = await update(join(root, 'skills-other/triage/SKILL.md'))
      expect(siblingResult).toBeUndefined()

      // Updating a file inside skills/ invalidates and reloads the virtual module.
      const skillPath = join(root, 'skills/triage/SKILL.md')
      writeFileSync(skillPath, TRIAGE_SKILL.replace('Triage issues', 'Updated triage'), 'utf8')
      expect(await update(skillPath)).toEqual([virtualMod])
      const secondMod = asBuiltSkillsModule(await server.ssrLoadModule('/entry.ts'))
      if (!isSkillFiles(secondMod.default)) {
        throw new Error('Expected SkillFiles default export')
      }
      expect(new TextDecoder().decode(await secondMod.default.read('triage/SKILL.md'))).toContain(
        'Updated triage'
      )
    } finally {
      await server.close()
    }
  })

  it('types ?mcp-skills and ?mcp-skill imports via client.d.ts without Node or Vite types', () => {
    const pkgRoot = join(import.meta.dirname, '../..')
    const root = makeProject({
      'consumer.ts': [
        `/// <reference path="${join(pkgRoot, 'client.d.ts')}" />`,
        "import skills from './skills?mcp-skills'",
        "import skillsExtra from './skills?v=1&mcp-skills'",
        "import one from './skills/triage?mcp-skill'",
        "import oneExtra from './skills/triage/SKILL.md?v=1&mcp-skill'",
        "import { createServer } from '@cloudflare/mcp'",
        'export const server = createServer({ name: "typed", version: "1.0.0", skills })',
        'export const listAll = [skills, skillsExtra, one, oneExtra]',
        '// @ts-expect-error -- skills must be SkillFiles, not any',
        'export const badSkills: number = skills',
        '// @ts-expect-error -- one must be SkillFiles, not any',
        'export const badOne: number = one'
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
        '@cloudflare/mcp/skills': ['./src/skills/index.ts'],
        '@cloudflare/mcp/openapi': ['./src/openapi/index.ts']
      }
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([])
  })

  it('preserves leading UTF-8 BOM bytes so bundled files match digest and size verification', async () => {
    const bomRef = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode('# BOM Reference\n')
    ])
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/references/bom.md': bomRef,
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })

    const { exports: mod } = await buildEntry(root, 'entry.ts')
    if (!isSkillFiles(mod.default)) {
      throw new Error('Expected SkillFiles default export')
    }
    const server = createServer({ name: 'vite-bom', version: '1.0.0', skills: mod.default })
    const skillsClient = new SkillsClient(await connect(server, { protocolVersion: '2026-07-28' }))
    const { skills } = await skillsClient.list()
    const triage = skills[0]
    if (!triage) {
      throw new Error('Expected triage skill')
    }
    const read = await skillsClient.read(triage, 'references/bom.md')
    expect(read.text?.startsWith('\uFEFF# BOM Reference')).toBe(true)
  })
  it('resolves root and alias imports without emitting non-skill siblings', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/README.md': 'unrelated-root',
      'skills/triage-old/internal.txt': 'unrelated-sibling',
      'entry.ts':
        "export {default as all} from '/skills?mcp-skills'; export {default as one} from '@skills?mcp-skills';export {default as entryFile} from '@skills/triage/SKILL.md?mcp-skill'"
    })
    const { code, exports: mod } = await buildEntry(root, 'entry.ts', undefined, {
      '@skills': join(root, 'skills')
    })
    expect(code).not.toMatch(
      /README[.]md|triage-old|internal[.]txt|unrelated-root|unrelated-sibling/
    )
    for (const files of [mod.all, mod.one, mod.entryFile]) {
      expect(await files?.list('')).toEqual([{ name: 'triage', kind: 'directory' }])
    }
  })
  it('rejects outside and symlink aliases', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': "export {default} from '@skills?mcp-skills'"
    })
    symlinkSync(join(root, 'skills'), join(root, 'linked'), 'dir')
    await expect(
      buildEntry(root, 'entry.ts', undefined, { '@skills': dirname(root) })
    ).rejects.toThrow(/project subdirectories/)
    await expect(
      buildEntry(root, 'entry.ts', undefined, { '@skills': join(root, 'linked') })
    ).rejects.toThrow(/Symlinks/)
  })
  it('resolves root-relative alias replacements against the Vite root', async () => {
    const root = makeProject({
      'src/skills/triage/SKILL.md': TRIAGE_SKILL,
      'entry.ts': "export {default} from '@/skills?mcp-skills'"
    })
    const built = await buildEntry(root, 'entry.ts', undefined, { '@': '/src' })
    expect(await built.exports.default?.list('')).toEqual([{ name: 'triage', kind: 'directory' }])
  })

  it('escapes non-ASCII filenames in emitted JS and round-trips reads', async () => {
    const nonAsciiName = 'caf\u00e9-\u65e5\u672c\u8a9e.md'
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      [`skills/triage/references/${nonAsciiName}`]: '# International\n',
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })

    const { code, exports: mod } = await buildEntry(root, 'entry.ts')
    expect(code).not.toContain('atob(')
    expect(code).toContain(String.raw`caf\\u00e9-\\u65e5\\u672c\\u8a9e.md`)
    expect(code).not.toContain(nonAsciiName)

    if (!isSkillFiles(mod.default)) {
      throw new Error('Expected SkillFiles default export')
    }
    const bytes = await mod.default.read(`triage/references/${nonAsciiName}`)
    expect(new TextDecoder().decode(bytes)).toBe('# International\n')

    const server = createServer({ name: 'vite-unicode', version: '1.0.0', skills: mod.default })
    const skillsClient = new SkillsClient(await connect(server, { protocolVersion: '2026-07-28' }))
    const { skills } = await skillsClient.list()
    const triage = skills[0]
    if (!triage) {
      throw new Error('Expected triage skill')
    }
    expect((await skillsClient.read(triage, `references/${nonAsciiName}`)).text).toBe(
      '# International\n'
    )
  })

  it('emits a raw .bin asset import when building for workerd', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/sample.bin': BINARY_BYTES,
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    const outDir = join(root, 'dist')
    await build({
      root,
      logLevel: 'silent',
      plugins: [mcp()],
      resolve: { conditions: ['workerd', 'import'] },
      build: {
        outDir,
        minify: false,
        target: 'es2023',
        lib: {
          entry: join(root, 'entry.ts'),
          formats: ['es'],
          fileName: () => 'out.js'
        }
      }
    })
    const code = await readFile(join(outDir, 'out.js'), 'utf8')
    const binFiles = readdirSync(outDir).filter((name) => name.endsWith('.bin'))
    expect(binFiles).toHaveLength(1)
    expect(code).toContain(`./${binFiles[0]}`)
    expect(code).not.toContain('atob(')
    expect(code).not.toContain('new Uint8Array([')
    const binFile = binFiles[0]
    if (!binFile) {
      throw new Error('Expected .bin asset')
    }
    const binBytes = await readFile(join(outDir, binFile))
    expect(binBytes.byteLength).toBe(
      Buffer.byteLength(TRIAGE_SKILL, 'utf8') + BINARY_BYTES.byteLength
    )
  })

  it('rewrites workerd .bin asset paths relative to nested output chunks', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/sample.bin': BINARY_BYTES,
      'entry.ts': "export const load = () => import('./skills?mcp-skills')\n"
    })
    const outDir = join(root, 'dist')
    await build({
      root,
      logLevel: 'silent',
      plugins: [mcp()],
      resolve: { conditions: ['workerd', 'import'] },
      build: {
        outDir,
        minify: false,
        target: 'es2023',
        lib: {
          entry: join(root, 'entry.ts'),
          formats: ['es'],
          fileName: () => 'out.js'
        },
        rollupOptions: {
          output: {
            chunkFileNames: 'assets/[name].js'
          }
        }
      }
    })
    const binFiles = readdirSync(outDir).filter((name) => name.endsWith('.bin'))
    expect(binFiles).toHaveLength(1)
    const binFile = binFiles[0]
    if (!binFile) {
      throw new Error('Expected .bin asset')
    }
    const assetChunks = readdirSync(join(outDir, 'assets')).filter((name) => name.endsWith('.js'))
    expect(assetChunks.length).toBeGreaterThan(0)
    const chunkCode = await readFile(join(outDir, 'assets', assetChunks[0] ?? ''), 'utf8')
    expect(chunkCode).toContain(`../${binFile}`)
    expect(chunkCode).not.toContain('__CLOUDFLARE_MCP_SKILLS_BIN_')
  })

  it('preserves files named __proto__ during packing and round-trip reads', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/references/__proto__': 'proto-content\n',
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    const { exports: mod } = await buildEntry(root, 'entry.ts')
    if (!isSkillFiles(mod.default)) {
      throw new Error('Expected SkillFiles default export')
    }
    const bytes = await mod.default.read('triage/references/__proto__')
    expect(new TextDecoder().decode(bytes)).toBe('proto-content\n')
  })

  it('rejects malformed paths and out-of-bounds spans asynchronously in packedSkillFiles', async () => {
    const buffer = new TextEncoder().encode('hello').buffer
    const files = packedSkillFiles(buffer, {
      triage: {
        'SKILL.md': [0, 5],
        'oob.md': [3, 10]
      }
    })
    for (const bad of ['/triage/SKILL.md', 'triage//SKILL.md', 'triage/SKILL.md/']) {
      await expect(files.read(bad)).rejects.toThrow(/no such file/)
    }
    for (const bad of ['/triage', 'triage/', 'triage//sub']) {
      await expect(files.list(bad)).rejects.toThrow(/no such directory/)
    }
    await expect(files.read('triage/oob.md')).rejects.toThrow(RangeError)
  })

  it('inlines the packed buffer in plain SSR builds with workerd condition when emitAssets is false', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/sample.bin': BINARY_BYTES,
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    const outDir = join(root, 'dist-ssr')
    await build({
      root,
      logLevel: 'silent',
      plugins: [mcp()],
      resolve: { conditions: ['workerd', 'import'] },
      build: {
        outDir,
        minify: false,
        target: 'es2023',
        ssr: join(root, 'entry.ts'),
        ssrEmitAssets: false,
        rollupOptions: {
          output: { entryFileNames: 'ssr.js' }
        }
      }
    })
    const binFiles = readdirSync(outDir).filter((name) => name.endsWith('.bin'))
    expect(binFiles).toHaveLength(0)
    const code = await readFile(join(outDir, 'ssr.js'), 'utf8')
    expect(code).not.toContain('mcp-skills-')
    expect(code).not.toContain('atob(')
    const mod: unknown = await import(
      `${pathToFileURL(join(outDir, 'ssr.js')).href}?t=${Date.now()}`
    )
    const built = asBuiltSkillsModule(mod)
    if (!isSkillFiles(built.default)) {
      throw new Error('Expected SkillFiles default export')
    }
    expect(await built.default.read('triage/sample.bin')).toEqual(BINARY_BYTES)
  })

  it('emits .bin only for non-client emitAssets environments when vite-plugin-cloudflare is present', async () => {
    const root = makeProject({
      'skills/triage/SKILL.md': TRIAGE_SKILL,
      'skills/triage/sample.bin': BINARY_BYTES,
      'entry.ts': "export { default } from './skills?mcp-skills'\n"
    })
    const stubCloudflarePlugin = { name: 'vite-plugin-cloudflare:stub' }

    // Server environment with emitAssets: true emits .bin.
    const workerOutDir = join(root, 'dist-worker')
    await build({
      root,
      logLevel: 'silent',
      plugins: [stubCloudflarePlugin, mcp()],
      build: {
        outDir: workerOutDir,
        minify: false,
        target: 'es2023',
        ssr: join(root, 'entry.ts'),
        ssrEmitAssets: true,
        rollupOptions: {
          output: { entryFileNames: 'worker.js' }
        }
      }
    })
    const workerBins = readdirSync(workerOutDir).filter((name) => name.endsWith('.bin'))
    expect(workerBins).toHaveLength(1)
    const workerCode = await readFile(join(workerOutDir, 'worker.js'), 'utf8')
    expect(workerCode).toContain(`./${workerBins[0] ?? ''}`)

    // Client environment inlines data instead of emitting .bin.
    const clientOutDir = join(root, 'dist-client')
    await build({
      root,
      logLevel: 'silent',
      plugins: [stubCloudflarePlugin, mcp()],
      build: {
        outDir: clientOutDir,
        minify: false,
        target: 'es2023',
        lib: {
          entry: join(root, 'entry.ts'),
          formats: ['es'],
          fileName: () => 'client.js'
        }
      }
    })
    const clientBins = readdirSync(clientOutDir).filter((name) => name.endsWith('.bin'))
    expect(clientBins).toHaveLength(0)
    const clientCode = await readFile(join(clientOutDir, 'client.js'), 'utf8')
    expect(clientCode).not.toContain('mcp-skills-')
  })
})
