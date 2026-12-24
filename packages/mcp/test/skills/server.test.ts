import { describe, expect, it, vi } from 'vitest'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { z } from 'zod'
import {
  createContext,
  createContextKey,
  createServer,
  resource,
  resourceTemplate,
  tool
} from '../../src/index.js'
import {
  SKILLS_EXTENSION_ID,
  SkillCatalog,
  SkillsExtension,
  memorySkillFiles
} from '../../src/skills/index.js'
import type { SkillFiles, SkillWarning } from '../../src/skills/index.js'
import { connect } from '../helpers.js'
import { ENVELOPE_2026, BINARY_SAMPLE, post2026, postJson, sampleFiles } from './helpers.js'

const SkillsListResponseSchema = z.object({
  result: z.object({
    skills: z.array(z.object({ uri: z.string() })),
    nextCursor: z.string().optional(),
    ttlMs: z.number().optional(),
    cacheScope: z.string().optional()
  })
})

function customServer() {
  const kTenant = createContextKey<string>('default')

  const status = resource({
    uri: 'demo://status',
    name: 'status',
    description: 'Server status',
    mimeType: 'text/plain',
    size: 7,
    handle: (ctx) => ({
      contents: [{ uri: 'demo://status', mimeType: 'text/plain', text: `ok:${ctx.get(kTenant)}` }]
    })
  })

  const notes = resourceTemplate({
    uriTemplate: 'notes://{id}',
    name: 'notes',
    mimeType: 'text/plain',
    list: (ctx) => [{ uri: `notes://${ctx.get(kTenant)}`, name: `note-${ctx.get(kTenant)}` }],
    handle: (uri, variables, ctx) => {
      if (variables.id === 'secret') {
        throw new Response(null, {
          status: 403,
          headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="notes"' }
        })
      }
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: `note:${String(variables.id)}:${ctx.get(kTenant)}`
          }
        ]
      }
    }
  })

  const server = createServer({
    name: 'coexist',
    version: '1.0.0',
    resources: [status],
    resourceTemplates: [notes],
    skills: sampleFiles()
  })

  const ctx = createContext().set(kTenant, 'acme')
  return { server, ctx }
}

function alphaFiles(): SkillFiles {
  return memorySkillFiles({
    'alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n',
    'alpha/ref.md': '# Alpha Ref\n'
  })
}

function betaFiles(): SkillFiles {
  return memorySkillFiles({
    'beta/SKILL.md': '---\nname: beta\ndescription: Beta skill\n---\n# Beta\n'
  })
}

function makePagedDir(prefix: string): SkillsExtension {
  return new SkillsExtension({
    source: {
      async list() {
        return { skills: [] }
      },
      async get() {
        return undefined
      },
      async read() {
        return undefined
      },
      async readDirectory(uri, params) {
        if (uri !== 'skill://shared') {
          return undefined
        }
        if (params.cursor === undefined) {
          return {
            resources: [{ uri: `skill://shared/${prefix}-1.md`, name: `${prefix}-1.md` }],
            nextCursor: 'page-2'
          }
        }
        if (params.cursor === 'page-2') {
          return {
            resources: [{ uri: `skill://shared/${prefix}-2.md`, name: `${prefix}-2.md` }]
          }
        }
        return undefined
      }
    }
  })
}

describe('createServer with skills', () => {
  it('serves skills end-to-end via SkillsClient on 2026-07-28 with pagination, binary verification, and directoryRead', async () => {
    const server = createServer({
      name: 'skills-server',
      version: '1.0.0',
      skills: {
        files: sampleFiles(),
        pageSize: 1,
        cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }
      }
    })

    const client = await connect(server, { protocolVersion: '2026-07-28' })
    const skillsClient = new SkillsClient(client)

    const { skills } = await skillsClient.list()
    expect(skills.map((s) => s.uri)).toEqual([
      'skill://release-notes/SKILL.md',
      'skill://triage/SKILL.md'
    ])

    const { skill: fetched } = await skillsClient.get('skill://release-notes/SKILL.md')
    expect(fetched.frontmatter.name).toBe('release-notes')
    expect(fetched.frontmatter.description).toBe('Draft release notes')

    expect((await skillsClient.read(fetched)).text).toContain('# Release Notes')
    expect((await skillsClient.read(fetched, 'references/style.md')).text).toContain(
      'Keep bullet points concise.'
    )
    expect((await skillsClient.read(fetched, 'sample.bin')).bytes).toEqual(BINARY_SAMPLE)

    const dir = await skillsClient.readDirectory('skill://release-notes')
    expect(dir.resources.map((r) => r.uri)).toContain('skill://release-notes/SKILL.md')
    expect(dir.resources.map((r) => r.uri)).toContain('skill://release-notes/sample.bin')
  })

  it('gates capabilities.extensions[io.modelcontextprotocol/skills] by protocol version and keeps resources.listChanged false', async () => {
    const server = createServer({
      name: 'skills-gating',
      version: '1.0.0',
      skills: sampleFiles()
    })

    const discover = await post2026(server, 'server/discover')
    expect(discover.status).toBe(200)
    expect(discover.body).toMatchObject({
      result: {
        capabilities: {
          resources: { listChanged: false },
          extensions: { [SKILLS_EXTENSION_ID]: { directoryRead: true } }
        }
      }
    })

    const init202511 = await postJson(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' }
      }
    })
    expect(init202511.status).toBe(200)
    expect(init202511.body).toMatchObject({
      result: {
        protocolVersion: '2025-11-25',
        capabilities: {
          resources: { listChanged: false },
          extensions: { [SKILLS_EXTENSION_ID]: { directoryRead: true } }
        }
      }
    })

    const init202503 = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'legacy', version: '1.0.0' }
        }
      },
      { 'mcp-method': 'ping' }
    )
    expect(init202503.status).toBe(200)
    expect(init202503.body).toMatchObject({
      result: { protocolVersion: '2025-03-26', capabilities: { resources: { listChanged: false } } }
    })
    expect(init202503.body).not.toHaveProperty('result.capabilities.extensions')
  })

  it('lists custom resources and templates together with skills', async () => {
    const { server, ctx } = customServer()
    const listed = await post2026(server, 'resources/list', {}, { context: ctx })
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({
      result: {
        resources: expect.arrayContaining([
          expect.objectContaining({
            uri: 'demo://status',
            description: 'Server status',
            mimeType: 'text/plain',
            size: 7
          }),
          expect.objectContaining({ uri: 'notes://acme' }),
          expect.objectContaining({ uri: 'skill://release-notes/SKILL.md' }),
          expect.objectContaining({ uri: 'skill://triage/SKILL.md' })
        ])
      }
    })
    const templates = await post2026(server, 'resources/templates/list', {}, { context: ctx })
    expect(templates.body).toMatchObject({
      result: {
        resourceTemplates: expect.arrayContaining([
          expect.objectContaining({ uriTemplate: 'notes://{id}' }),
          expect.objectContaining({ uriTemplate: 'skill://{+path}' })
        ])
      }
    })
  })

  it('preserves HandleContext for custom reads alongside skills', async () => {
    const { server, ctx } = customServer()
    expect(
      (await post2026(server, 'resources/read', { uri: 'demo://status' }, { context: ctx })).body
    ).toMatchObject({
      result: { contents: [{ uri: 'demo://status', text: 'ok:acme' }] }
    })
    expect(
      (await post2026(server, 'resources/read', { uri: 'notes://hello' }, { context: ctx })).body
    ).toMatchObject({
      result: { contents: [{ uri: 'notes://hello', text: 'note:hello:acme' }] }
    })
    expect(
      (
        await post2026(
          server,
          'resources/read',
          { uri: 'skill://release-notes/references/style.md' },
          { context: ctx }
        )
      ).body
    ).toMatchObject({
      result: {
        contents: [
          {
            uri: 'skill://release-notes/references/style.md',
            text: '# Style\nKeep bullet points concise.\n'
          }
        ]
      }
    })
  })

  it('preserves HTTP responses thrown by template handlers', async () => {
    const { server, ctx } = customServer()
    const stepUp = await post2026(
      server,
      'resources/read',
      { uri: 'notes://secret' },
      { context: ctx }
    )
    expect(stepUp.status).toBe(403)
  })

  it('allows arbitrary resourceTemplate names alongside skills without dual registration', async () => {
    const server = createServer({
      name: 'template-names',
      version: '1.0.0',
      resourceTemplates: [
        resourceTemplate({
          uriTemplate: 'a://{id}',
          name: 'shared',
          handle: (uri) => ({ contents: [{ uri, text: 'a' }] })
        }),
        resourceTemplate({
          uriTemplate: 'b://{id}',
          name: 'shared',
          handle: (uri) => ({ contents: [{ uri, text: 'b' }] })
        }),
        resourceTemplate({
          uriTemplate: 'custom://{id}',
          name: SKILLS_EXTENSION_ID,
          handle: (uri) => ({ contents: [{ uri, text: 'x' }] })
        })
      ],
      skills: sampleFiles()
    })
    expect((await post2026(server, 'resources/read', { uri: 'a://1' })).body).toMatchObject({
      result: { contents: [{ uri: 'a://1', text: 'a' }] }
    })
    expect((await post2026(server, 'resources/read', { uri: 'custom://2' })).body).toMatchObject({
      result: { contents: [{ uri: 'custom://2', text: 'x' }] }
    })
    expect(
      (await post2026(server, 'resources/read', { uri: 'skill://triage/SKILL.md' })).body
    ).toMatchObject({
      result: { contents: [{ uri: 'skill://triage/SKILL.md' }] }
    })
  })

  it('paginates skills/list with cache hints', async () => {
    const server = createServer({
      name: 'pagination',
      version: '1.0.0',
      skills: {
        files: sampleFiles(),
        pageSize: 1,
        cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }
      }
    })

    const page1 = await post2026(server, 'skills/list')
    const p1Result = SkillsListResponseSchema.parse(page1.body).result
    expect(p1Result.skills.map((s) => s.uri)).toEqual(['skill://release-notes/SKILL.md'])
    expect(p1Result.nextCursor).toBeTypeOf('string')
    expect(p1Result.ttlMs).toBe(3_600_000)
    expect(p1Result.cacheScope).toBe('public')

    const page2 = await post2026(server, 'skills/list', { cursor: p1Result.nextCursor })
    const p2Result = SkillsListResponseSchema.parse(page2.body).result
    expect(p2Result.skills.map((s) => s.uri)).toEqual(['skill://triage/SKILL.md'])
    expect(p2Result.nextCursor).toBeUndefined()
  })

  it('rejects unknown cursors, URIs and files', async () => {
    const server = createServer({ name: 'invalid', version: '1', skills: sampleFiles() })
    expect((await post2026(server, 'skills/list', { cursor: 'bogus' })).body).toMatchObject({
      error: { code: -32_602 }
    })
    expect(
      (await post2026(server, 'skills/get', { uri: 'skill://does-not-exist/SKILL.md' })).body
    ).toMatchObject({ error: { code: -32_602 } })
    expect(
      (await post2026(server, 'resources/read', { uri: 'skill://release-notes/missing.md' })).body
    ).toMatchObject({ error: { code: -32_602 } })
  })

  it('enforces Streamable HTTP headers (Mcp-Method, Accept) and returns 202 for notifications', async () => {
    const server = createServer({
      name: 'http-compliance',
      version: '1.0.0',
      skills: sampleFiles()
    })

    const mismatch = await post2026(
      server,
      'skills/list',
      {},
      { headers: { 'mcp-method': 'skills/get' } }
    )
    expect(mismatch.status).toBe(400)
    expect(mismatch.body).toMatchObject({ error: { code: -32_020 } })

    const badAccept = await server.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/plain',
          'mcp-protocol-version': '2025-11-25'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'skills/list' })
      })
    )
    expect(badAccept.status).toBe(406)

    const notification = await postJson(server, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    })
    expect(notification.status).toBe(202)
  })

  it('supports per-request factories, thrown Responses, and skips factory on non-POST', async () => {
    const kFiles = createContextKey<SkillFiles | undefined>(undefined)
    let factoryCalls = 0

    const server = createServer({
      name: 'dynamic-factory',
      version: '1.0.0',
      skills: (ctx) => {
        factoryCalls += 1
        const files = ctx.get(kFiles)
        if (!files) {
          throw new Response(null, { status: 401 })
        }
        return files
      }
    })

    // Non-POST requests do not invoke the skills factory.
    const getRes = await server.fetch(new Request('http://localhost/mcp', { method: 'GET' }))
    expect(getRes.status).toBe(405)
    expect(factoryCalls).toBe(0)

    // Missing context value throws a 401 Response.
    expect((await post2026(server, 'skills/list')).status).toBe(401)

    const tenantFiles = memorySkillFiles({
      'tenant-demo/SKILL.md':
        '---\nname: tenant-demo\ndescription: Per-request skill\n---\n# Tenant Demo\n'
    })
    const dynamicRes = await post2026(
      server,
      'skills/list',
      {},
      { context: createContext().set(kFiles, tenantFiles) }
    )
    expect(dynamicRes.status).toBe(200)
    expect(dynamicRes.body).toMatchObject({
      result: { skills: [{ uri: 'skill://tenant-demo/SKILL.md' }] }
    })
  })

  it('supports preloaded SkillsExtension', async () => {
    const preloaded = await SkillsExtension.load(sampleFiles(), { strict: true })
    const preloadedServer = createServer({
      name: 'preloaded',
      version: '1.0.0',
      skills: preloaded
    })
    const client = await connect(preloadedServer, { protocolVersion: '2026-07-28' })
    expect((await new SkillsClient(client).list()).skills).toHaveLength(2)
  })

  it('retries failed static loads and caches the first success', async () => {
    let listCalls = 0
    let shouldFail = true
    const backing = sampleFiles()
    const flakyFiles: SkillFiles = {
      async list(dir) {
        if (dir === '') {
          listCalls += 1
          if (shouldFail) {
            shouldFail = false
            throw new Error('transient storage error')
          }
        }
        return backing.list(dir)
      },
      read: (path) => backing.read(path)
    }
    const cachedServer = createServer({
      name: 'cached',
      version: '1.0.0',
      skills: flakyFiles
    })
    expect((await post2026(cachedServer, 'skills/list')).body).toMatchObject({
      error: { code: -32_603, message: 'Skills catalog unavailable' }
    })
    expect((await post2026(cachedServer, 'skills/list')).status).toBe(200)
    expect((await post2026(cachedServer, 'skills/list')).status).toBe(200)
    expect(listCalls).toBe(2)
  })

  it('supports strict: false with onWarning', async () => {
    const warnings: Array<SkillWarning> = []
    const lenientServer = createServer({
      name: 'lenient',
      version: '1.0.0',
      skills: {
        files: memorySkillFiles({
          'good/SKILL.md': '---\nname: good\ndescription: Valid skill\n---\n# Good\n',
          'broken/SKILL.md': '---\nname: broken\n---\nMissing description\n'
        }),
        strict: false,
        onWarning: (warning) => warnings.push(warning)
      }
    })
    const lenientRes = await post2026(lenientServer, 'skills/list')
    expect(lenientRes.body).toMatchObject({
      result: { skills: [{ uri: 'skill://good/SKILL.md' }] }
    })
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('validates static pageSize eagerly and factory pageSize on demand', async () => {
    expect(() =>
      createServer({
        name: 'bad-static-page-size',
        version: '1.0.0',
        skills: { files: sampleFiles(), pageSize: 0 }
      })
    ).toThrow(RangeError)

    const badDynamicServer = createServer({
      name: 'bad-dynamic-page-size',
      version: '1.0.0',
      skills: () => ({ files: sampleFiles(), pageSize: -1 })
    })
    expect((await post2026(badDynamicServer, 'skills/list')).body).toMatchObject({
      error: { code: -32_603, message: 'Skills catalog unavailable' }
    })
  })

  it('does not invoke resolveSkills on tools/call, tools/list, ping, or notifications even when skills fail to load', async () => {
    let factoryCalls = 0
    const echo = tool({
      name: 'echo',
      handle: () => ({ content: [{ type: 'text', text: 'pong' }] })
    })
    const server = createServer({
      name: 'isolated',
      version: '1.0.0',
      tools: [echo],
      skills: () => {
        factoryCalls += 1
        throw new Error('catalog outage')
      }
    })

    // 2026-07-28 tools/call and ping succeed without invoking resolveSkills.
    const toolRes = await post2026(
      server,
      'tools/call',
      { name: 'echo' },
      { headers: { 'mcp-name': 'echo' } }
    )
    expect(toolRes.status).toBe(200)
    const pingRes = await postJson(server, { jsonrpc: '2.0', id: 2, method: 'ping' })
    expect(pingRes.status).toBe(200)

    // Legacy tools/list and notifications/initialized also skip resolveSkills.
    const legacyList = await postJson(server, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(legacyList.status).toBe(200)
    const notif = await postJson(server, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notif.status).toBe(202)
    expect(factoryCalls).toBe(0)

    // skills/list still invokes resolveSkills and surfaces the error.
    expect((await post2026(server, 'skills/list')).body).toMatchObject({
      error: { code: -32_603, message: 'Skills catalog unavailable' }
    })
    expect(factoryCalls).toBe(1)
  })

  it('never shares an in-flight load between requests', async () => {
    let start!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let loads = 0
    const backing = sampleFiles()
    const server = createServer({
      name: 'parallel',
      version: '1',
      skills: {
        ...backing,
        async list(dir) {
          if (dir === '') {
            loads += 1
            if (loads === 1) {
              start()
              await blocked
            }
          }
          return backing.list(dir)
        }
      }
    })
    const first = post2026(server, 'skills/list')
    await started
    try {
      for (let i = 0; i < 2; i++) {
        expect((await post2026(server, 'skills/list')).body).toHaveProperty('result.skills')
      }
      expect(loads).toBe(2)
    } finally {
      release()
    }
    expect((await first).body).toHaveProperty('result.skills')
  })

  it('validates transport headers and bounded bodies before a challenge', async () => {
    let calls = 0
    const server = createServer({
      name: 'challenge',
      version: '1',
      skills: () => {
        calls += 1
        throw new Response(null, { status: 401 })
      }
    })
    const request = { jsonrpc: '2.0', id: 1, method: 'skills/list' }
    for (const reply of [
      await post2026(server, 'skills/list', {}, { headers: { 'mcp-method': 'skills/get' } }),
      await post2026(
        server,
        'resources/read',
        { uri: 'skill://triage/SKILL.md' },
        { headers: { 'mcp-name': 'skill://other' } }
      ),
      await postJson(
        server,
        { ...request, params: ENVELOPE_2026 },
        { 'mcp-protocol-version': '2026-07-28' }
      )
    ]) {
      expect(reply).toMatchObject({ status: 400, body: { error: { code: -32_020 } } })
    }
    expect((await postJson(server, request, { accept: 'text/plain' })).status).toBe(406)
    expect((await postJson(server, request, { 'content-type': 'text/plain' })).status).toBe(415)
    expect(
      (await postJson(server, { ...request, params: { cursor: 'x'.repeat(4 * 1024 * 1024) } }))
        .status
    ).toBe(413)
    expect((await postJson(server, { jsonrpc: '2.0', method: 'skills/list' })).status).toBe(202)
    const malformed = await server.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: '{'
      })
    )
    expect(malformed.status).toBe(400)
    expect(calls).toBe(0)
    expect((await post2026(server, 'server/discover')).status).toBe(401)
    expect((await postJson(server, request)).status).toBe(401)
  })

  it('omits unavailable capabilities until the catalog recovers', async () => {
    let unavailable = true
    const server = createServer({
      name: 'outage',
      version: '1',
      skills: () => {
        if (unavailable) {
          throw new Error('private bucket path')
        }
        return sampleFiles()
      }
    })
    const init = await postJson(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'client', version: '1' }
      }
    })
    for (const res of [init, await post2026(server, 'server/discover')]) {
      expect(res.body).toHaveProperty('result.capabilities')
      expect(res.body).not.toHaveProperty('result.capabilities.resources')
      expect(res.body).not.toHaveProperty('result.capabilities.extensions')
    }
    unavailable = false
    expect((await post2026(server, 'server/discover')).body).toHaveProperty(
      'result.capabilities.resources'
    )
  })

  describe('catalog outage', () => {
    const cause = new Error('private bucket path')
    const server = createServer({
      name: 'outage',
      version: '1',
      skills: () => {
        throw cause
      }
    })
    it('returns empty resource and template listings', async () => {
      expect((await post2026(server, 'resources/list')).body).toMatchObject({
        result: { resources: [] }
      })
      expect((await post2026(server, 'resources/templates/list')).body).toMatchObject({
        result: { resourceTemplates: [] }
      })
    })
    it('logs the cause but sanitizes required operation errors', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        for (const method of ['skills/get', 'resources/read', 'resources/directory/read']) {
          expect(
            (await post2026(server, method, { uri: 'skill://triage/SKILL.md' })).body
          ).toMatchObject({ error: { code: -32_603, message: 'Skills catalog unavailable' } })
        }
        expect(warn).toHaveBeenCalledWith(
          'Skills catalog unavailable; serving without skills',
          cause
        )
      } finally {
        warn.mockRestore()
      }
    })
    it('preserves unrelated batch results', async () => {
      const batch = await postJson(server, [
        { jsonrpc: '2.0', id: 'a', method: 'skills/list' },
        { jsonrpc: '2.0', id: 'b', method: 'ping' }
      ])
      expect(batch.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'a', error: expect.objectContaining({ code: -32_603 }) }),
          expect.objectContaining({ id: 'b', result: {} })
        ])
      )
    })
  })

  describe('raw resource routing', () => {
    const uri = 'https://example.test'
    const options = {
      name: 'raw',
      version: '1',
      resources: [
        resource({ name: 'fixed', uri, handle: () => ({ contents: [{ uri, text: 'fixed' }] }) })
      ],
      resourceTemplates: [
        resourceTemplate({
          name: 'template',
          uriTemplate: 'https://notes.test/{+path}',
          handle: (raw) => ({ contents: [{ uri: raw, text: raw }] })
        })
      ]
    }
    it('dispatches fixed and template URIs without consulting skills', async () => {
      let calls = 0
      const broken = createServer({
        ...options,
        skills: () => {
          calls += 1
          throw new Error('offline')
        }
      })
      for (const server of [
        createServer(options),
        createServer({ ...options, skills: sampleFiles() }),
        broken
      ]) {
        for (const raw of [uri, 'https://notes.test/a/../b']) {
          expect((await post2026(server, 'resources/read', { uri: raw })).body).toMatchObject({
            result: { contents: [{ uri: raw }] }
          })
        }
      }
      expect(calls).toBe(0)
      expect((await post2026(broken, 'resources/list')).body).toMatchObject({
        result: { resources: [{ uri }] }
      })
    })
    it('preserves raw custom reads in a mixed legacy batch', async () => {
      const mixed = await postJson(
        createServer({ ...options, skills: sampleFiles() }),
        [uri, 'https://notes.test/a/../b', 'skill://triage/SKILL.md'].map((raw, id) => ({
          jsonrpc: '2.0',
          method: 'resources/read',
          id,
          params: { uri: raw }
        }))
      )
      expect(mixed.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 0, result: { contents: [{ uri, text: 'fixed' }] } }),
          expect.objectContaining({
            id: 1,
            result: {
              contents: [{ uri: 'https://notes.test/a/../b', text: 'https://notes.test/a/../b' }]
            }
          }),
          expect.objectContaining({
            id: 2,
            result: expect.objectContaining({ contents: expect.any(Array) })
          })
        ])
      )
    })
    it('routes unmatched reads to preloaded custom base URIs', async () => {
      const docs = new SkillsExtension({
        baseUri: 'docs://catalog/',
        source: {
          async list() {
            return { skills: [] }
          },
          async get() {
            return undefined
          },
          async read(raw) {
            return { text: raw }
          }
        }
      })
      const raw = 'docs://catalog/triage/SKILL.md'
      expect(
        (await post2026(createServer({ ...options, skills: docs }), 'resources/read', { uri: raw }))
          .body
      ).toMatchObject({ result: { contents: [{ uri: raw, text: raw }] } })
    })
  })
  it.each(['docs', 'docs/'])(
    'reserves the built-in catalog namespace for fixed resources and templates with prefix %s',
    (prefix) => {
      const base = { name: 'collision', version: '1' }
      const resources = [
        resource({
          name: 'shadow',
          uri: 'skill://triage/SKILL.md',
          handle: () => ({ contents: [] })
        })
      ]
      expect(() => createServer({ ...base, skills: sampleFiles(), resources })).toThrow(/overlaps/)
      const skills = { files: sampleFiles(), prefix }
      expect(() => createServer({ ...base, skills, resources })).not.toThrow()
      expect(() =>
        createServer({
          ...base,
          skills,
          resourceTemplates: [
            resourceTemplate({
              name: 'shadow',
              uriTemplate: 'skill://docs/{+path}',
              handle: () => ({ contents: [] })
            })
          ]
        })
      ).toThrow(/overlaps/)
    }
  )
  it('keeps modern cache fields out of legacy skills and ordinary resource results', async () => {
    const cacheHint = { ttlMs: 1234, cacheScope: 'public' as const }
    const server = createServer({
      name: 'versions',
      version: '1',
      skills: { files: sampleFiles(), cacheHint }
    })
    const uri = 'skill://triage/SKILL.md'
    for (const { method, params, shape, fields } of [
      {
        method: 'skills/list',
        params: {},
        shape: { skills: expect.arrayContaining([expect.objectContaining({ uri })]) },
        fields: cacheHint
      },
      {
        method: 'skills/get',
        params: { uri },
        shape: { skill: { uri, frontmatter: { name: 'triage' } } },
        fields: cacheHint
      },
      {
        method: 'resources/read',
        params: { uri },
        shape: { contents: [{ uri, text: expect.stringContaining('# Triage') }] },
        fields: { ...cacheHint, resultType: 'complete' }
      }
    ]) {
      const modern = await post2026(server, method, params)
      expect(modern.body).toMatchObject({ result: { ...shape, ...fields } })
      for (const version of method === 'resources/read'
        ? ['2025-11-25', '2025-03-26']
        : ['2025-11-25']) {
        const { body } = await postJson(
          server,
          { jsonrpc: '2.0', id: 1, method, params },
          { 'mcp-protocol-version': version }
        )
        expect(body).toMatchObject({ result: shape })
        for (const field of ['ttlMs', 'cacheScope', 'resultType']) {
          expect(body).not.toHaveProperty('result.' + field)
        }
      }
    }
  })

  describe('Source.skills composition', () => {
    it('serves skills provided through sources: [{ skills }]', async () => {
      const server = createServer({
        name: 'source-skills',
        version: '1.0.0',
        sources: [{ skills: sampleFiles() }]
      })
      const client = await connect(server, { protocolVersion: '2026-07-28' })
      const skillsClient = new SkillsClient(client)
      const { skills } = await skillsClient.list()
      expect(skills.map((s) => s.uri)).toEqual([
        'skill://release-notes/SKILL.md',
        'skill://triage/SKILL.md'
      ])
    })

    it('composes options.skills and sources[i].skills across list, get, read, and directoryRead', async () => {
      const server = createServer({
        name: 'composed-skills',
        version: '1.0.0',
        skills: { files: alphaFiles(), cacheHint: { ttlMs: 60_000, cacheScope: 'public' } },
        sources: [
          { skills: { files: betaFiles(), cacheHint: { ttlMs: 30_000, cacheScope: 'private' } } }
        ]
      })
      const client = await connect(server, { protocolVersion: '2026-07-28' })
      const skillsClient = new SkillsClient(client)

      const { skills } = await skillsClient.list()
      expect(skills.map((s) => s.uri)).toEqual(['skill://alpha/SKILL.md', 'skill://beta/SKILL.md'])

      const { skill: alpha } = await skillsClient.get('skill://alpha/SKILL.md')
      expect(alpha.frontmatter.name).toBe('alpha')
      expect((await skillsClient.read(alpha, 'ref.md')).text).toBe('# Alpha Ref\n')

      const { skill: beta } = await skillsClient.get('skill://beta/SKILL.md')
      expect(beta.frontmatter.name).toBe('beta')
      expect((await skillsClient.read(beta)).text).toContain('# Beta')

      const listed = await post2026(server, 'resources/list')
      expect(listed.body).toMatchObject({
        result: {
          resources: expect.arrayContaining([
            expect.objectContaining({ uri: 'skill://alpha/SKILL.md' }),
            expect.objectContaining({ uri: 'skill://beta/SKILL.md' })
          ])
        }
      })

      const alphaDir = await skillsClient.readDirectory('skill://alpha')
      expect(alphaDir.resources.map((r) => r.uri)).toEqual([
        'skill://alpha/SKILL.md',
        'skill://alpha/ref.md'
      ])
      const betaDir = await skillsClient.readDirectory('skill://beta')
      expect(betaDir.resources.map((r) => r.uri)).toEqual(['skill://beta/SKILL.md'])

      // Combined cache hint uses the conservative minimum TTL and private scope.
      const listRes = await post2026(server, 'skills/list')
      expect(listRes.body).toMatchObject({
        result: { ttlMs: 30_000, cacheScope: 'private' }
      })
    })

    it('rejects duplicate skill URIs across preloaded and loaded sources', async () => {
      const catA = await SkillCatalog.load(alphaFiles(), { strict: true })
      const catB = await SkillCatalog.load(alphaFiles(), { strict: true })
      expect(() =>
        createServer({
          name: 'dup-preloaded',
          version: '1.0.0',
          skills: catA,
          sources: [{ skills: catB }]
        })
      ).toThrow(/Duplicate skill URI: skill:\/\/alpha\/SKILL\.md/)

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const dupServer = createServer({
          name: 'dup-lazy',
          version: '1.0.0',
          skills: alphaFiles(),
          sources: [{ skills: alphaFiles() }]
        })
        expect((await post2026(dupServer, 'skills/list')).body).toMatchObject({
          error: { code: -32_603, message: 'Skills catalog unavailable' }
        })
        expect(warn).toHaveBeenCalledWith(
          'Skills catalog unavailable; serving without skills',
          expect.objectContaining({ message: 'Duplicate skill URI: skill://alpha/SKILL.md' })
        )
      } finally {
        warn.mockRestore()
      }
    })

    it('returns MethodNotFound on resources/directory/read when extension omits readDirectory', async () => {
      const noDir = new SkillsExtension({
        source: {
          async list() {
            return { skills: [] }
          },
          async get() {
            return undefined
          },
          async read() {
            return undefined
          }
        }
      })
      const server = createServer({ name: 'no-dir', version: '1.0.0', skills: noDir })
      const discover = await post2026(server, 'server/discover')
      expect(discover.body).toMatchObject({
        result: { capabilities: { extensions: { [SKILLS_EXTENSION_ID]: {} } } }
      })
      const dirRes = await post2026(server, 'resources/directory/read', { uri: 'skill://' })
      expect(dirRes.body).toMatchObject({ error: { code: -32_601 } })
    })

    it('keeps composed SkillCatalog.reload() and dynamic SkillsExtension live in skills/list', async () => {
      const backing = Object.fromEntries([
        ['alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n']
      ])
      const liveCatalog = await SkillCatalog.load(memorySkillFiles(backing), { strict: true })
      let includeGamma = false
      const dynamicExt = new SkillsExtension({
        baseUri: 'skill://dyn/',
        source: {
          async list() {
            return {
              skills: includeGamma
                ? [
                    {
                      uri: 'skill://dyn/gamma/SKILL.md',
                      frontmatter: { name: 'gamma', description: 'Gamma skill' },
                      resources: 'dynamic'
                    }
                  ]
                : []
            }
          },
          async get() {
            return undefined
          },
          async read() {
            return undefined
          }
        }
      })

      const server = createServer({
        name: 'live-composed',
        version: '1.0.0',
        skills: liveCatalog,
        sources: [{ skills: dynamicExt }]
      })

      expect((await post2026(server, 'skills/list')).body).toMatchObject({
        result: { skills: [{ uri: 'skill://alpha/SKILL.md' }] }
      })

      backing['delta/SKILL.md'] = '---\nname: delta\ndescription: Delta skill\n---\n# Delta\n'
      await liveCatalog.reload()
      includeGamma = true

      const after = SkillsListResponseSchema.parse(
        (await post2026(server, 'skills/list')).body
      ).result
      expect(after.skills.map((s) => s.uri)).toEqual([
        'skill://alpha/SKILL.md',
        'skill://delta/SKILL.md',
        'skill://dyn/gamma/SKILL.md'
      ])
    })

    it('drains all pages when merging composed readDirectory responses', async () => {
      const server = createServer({
        name: 'paged-dir',
        version: '1.0.0',
        skills: makePagedDir('a'),
        sources: [{ skills: makePagedDir('b') }]
      })

      const dir = await post2026(server, 'resources/directory/read', { uri: 'skill://shared' })
      expect(dir.body).toMatchObject({
        result: {
          resources: [
            { uri: 'skill://shared/a-1.md' },
            { uri: 'skill://shared/a-2.md' },
            { uri: 'skill://shared/b-1.md' },
            { uri: 'skill://shared/b-2.md' }
          ]
        }
      })
    })

    it('degrades gracefully when skills.listResources fails so custom resources still list', async () => {
      const failingList = new SkillsExtension({
        source: {
          async list() {
            return { skills: [] }
          },
          async get() {
            return undefined
          },
          async read() {
            return undefined
          },
          async listResources() {
            throw new Error('upstream listing outage')
          }
        }
      })
      const custom = resource({
        uri: 'demo://ok',
        name: 'ok',
        handle: () => ({ contents: [{ uri: 'demo://ok', text: 'ok' }] })
      })
      const server = createServer({
        name: 'list-outage',
        version: '1.0.0',
        resources: [custom],
        skills: failingList
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const listed = await post2026(server, 'resources/list')
        expect(listed.body).toMatchObject({
          result: { resources: [{ uri: 'demo://ok', name: 'ok' }] }
        })
        expect(warn).toHaveBeenCalledWith(
          'Skills catalog unavailable; serving without skills',
          expect.objectContaining({ message: 'upstream listing outage' })
        )
      } finally {
        warn.mockRestore()
      }
    })

    it('rejects case-insensitive scheme overlap with skills namespace', () => {
      expect(() =>
        createServer({
          name: 'upper-scheme',
          version: '1.0.0',
          skills: sampleFiles(),
          resources: [
            resource({
              name: 'upper',
              uri: 'SKILL://triage/SKILL.md',
              handle: () => ({ contents: [] })
            })
          ]
        })
      ).toThrow(/overlaps/)
    })
  })
})
