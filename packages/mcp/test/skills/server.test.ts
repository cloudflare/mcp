import { describe, expect, it } from 'vitest'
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
  SkillsExtension,
  memorySkillFiles,
  r2SkillFiles
} from '../../src/skills/index.js'
import type { R2BucketLike, SkillFiles, SkillWarning } from '../../src/skills/index.js'
import { gateLegacySkillsCapability } from '../../src/skills/loader.js'
import { connect } from '../helpers.js'
import { BINARY_SAMPLE, createMockR2Bucket, post2026, postJson, sampleFiles } from './helpers.js'

const InitializeResponseSchema = z.object({
  result: z.object({
    protocolVersion: z.string(),
    capabilities: z.object({
      resources: z.object({ listChanged: z.boolean().optional() }).optional(),
      extensions: z.record(z.string(), z.unknown()).optional()
    })
  })
})

const ResourcesListResponseSchema = z.object({
  result: z.object({
    resources: z.array(
      z.object({
        uri: z.string(),
        description: z.string().optional(),
        mimeType: z.string().optional(),
        size: z.number().optional()
      })
    )
  })
})

const TemplatesListResponseSchema = z.object({
  result: z.object({
    resourceTemplates: z.array(z.object({ uriTemplate: z.string(), name: z.string() }))
  })
})

const SkillsListResponseSchema = z.object({
  result: z.object({
    skills: z.array(z.object({ uri: z.string() })),
    nextCursor: z.string().optional(),
    ttlMs: z.number().optional(),
    cacheScope: z.string().optional()
  })
})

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

    const init202503 = await postJson(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'legacy', version: '1.0.0' }
      }
    })
    expect(init202503.status).toBe(200)
    const legacyResult = InitializeResponseSchema.parse(init202503.body).result
    expect(legacyResult.protocolVersion).toBe('2025-03-26')
    expect(legacyResult.capabilities.resources?.listChanged).toBe(false)
    expect(legacyResult.capabilities.extensions).toBeUndefined()
  })

  it('preserves other extensions and handles JSON-RPC batches in gateLegacySkillsCapability', async () => {
    const batchRes = await gateLegacySkillsCapability(
      new Response(
        JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 1,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {
                extensions: {
                  [SKILLS_EXTENSION_ID]: { directoryRead: true },
                  'example/other': { enabled: true }
                }
              }
            }
          },
          { jsonrpc: '2.0', id: 2, result: { tools: [] } }
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    expect(await batchRes.json()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { extensions: { 'example/other': { enabled: true } } }
        }
      },
      { jsonrpc: '2.0', id: 2, result: { tools: [] } }
    ])
  })

  it('coexists with custom resources and resourceTemplates, preserving metadata, HandleContext, and thrown Response', async () => {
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
    const listed = await post2026(server, 'resources/list', {}, { context: ctx })
    expect(listed.status).toBe(200)
    const resources = ResourcesListResponseSchema.parse(listed.body).result.resources
    expect(resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining([
        'demo://status',
        'notes://acme',
        'skill://release-notes/SKILL.md',
        'skill://triage/SKILL.md'
      ])
    )
    expect(resources.find((r) => r.uri === 'demo://status')).toMatchObject({
      description: 'Server status',
      mimeType: 'text/plain',
      size: 7
    })

    const templatesRes = await post2026(server, 'resources/templates/list', {}, { context: ctx })
    expect(
      TemplatesListResponseSchema.parse(templatesRes.body).result.resourceTemplates.map(
        (t) => t.uriTemplate
      )
    ).toEqual(expect.arrayContaining(['notes://{id}', 'skill://{+path}']))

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

    const stepUp = await post2026(
      server,
      'resources/read',
      { uri: 'notes://secret' },
      { context: ctx }
    )
    expect(stepUp.status).toBe(403)
  })

  it('rejects duplicate or reserved resourceTemplate names eagerly when skills are enabled', () => {
    expect(() =>
      createServer({
        name: 'dup-template-name',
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
          })
        ],
        skills: sampleFiles()
      })
    ).toThrow(/Duplicate resource template name: shared/)

    expect(() =>
      createServer({
        name: 'reserved-template-name',
        version: '1.0.0',
        resourceTemplates: [
          resourceTemplate({
            uriTemplate: 'custom://{id}',
            name: SKILLS_EXTENSION_ID,
            handle: (uri) => ({ contents: [{ uri, text: 'x' }] })
          })
        ],
        skills: sampleFiles()
      })
    ).toThrow(/reserved when skills are enabled/)
  })

  it('paginates skills/list with cache hints and rejects unknown cursors, URIs, and files', async () => {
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

  it('supports per-request factories, R2 buckets, thrown Responses, and skips factory on non-POST', async () => {
    const kBucket = createContextKey<R2BucketLike | undefined>(undefined)
    let factoryCalls = 0

    const server = createServer({
      name: 'r2-factory',
      version: '1.0.0',
      skills: (ctx) => {
        factoryCalls += 1
        const bucket = ctx.get(kBucket)
        if (!bucket) {
          throw new Response(null, { status: 401 })
        }
        return r2SkillFiles(bucket)
      }
    })

    // Non-POST requests do not invoke the skills factory.
    const getRes = await server.fetch(new Request('http://localhost/mcp', { method: 'GET' }))
    expect(getRes.status).toBe(405)
    expect(factoryCalls).toBe(0)

    // Missing bucket throws a 401 Response.
    expect((await post2026(server, 'skills/list')).status).toBe(401)

    const bucket = createMockR2Bucket({
      'skills/r2-demo/SKILL.md': '---\nname: r2-demo\ndescription: From R2\n---\n# R2 Demo\n'
    })
    const r2Res = await post2026(
      server,
      'skills/list',
      {},
      { context: createContext().set(kBucket, bucket) }
    )
    expect(r2Res.status).toBe(200)
    expect(r2Res.body).toMatchObject({
      result: { skills: [{ uri: 'skill://r2-demo/SKILL.md' }] }
    })
  })

  it('caches static skills across requests, recovers from transient failures, and supports preloaded SkillsExtension', async () => {
    const preloaded = await SkillsExtension.load(sampleFiles(), { strict: true })
    const preloadedServer = createServer({
      name: 'preloaded',
      version: '1.0.0',
      skills: preloaded
    })
    const client = await connect(preloadedServer, { protocolVersion: '2026-07-28' })
    expect((await new SkillsClient(client).list()).skills).toHaveLength(2)

    let listCalls = 0
    let shouldFail = true
    const backing = sampleFiles()
    const flakyFiles: SkillFiles = {
      async list(dir) {
        if (dir === '') {
          listCalls += 1
          if (shouldFail) {
            shouldFail = false
            throw new Error('transient R2 error')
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
    await expect(post2026(cachedServer, 'skills/list')).rejects.toThrow(/transient R2 error/)
    expect((await post2026(cachedServer, 'skills/list')).status).toBe(200)
    expect((await post2026(cachedServer, 'skills/list')).status).toBe(200)
    expect(listCalls).toBe(2)
  })

  it('supports strict: false with onWarning and rejects invalid pageSize eagerly or per request', async () => {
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
    expect(SkillsListResponseSchema.parse(lenientRes.body).result.skills.map((s) => s.uri)).toEqual(
      ['skill://good/SKILL.md']
    )
    expect(warnings.length).toBeGreaterThan(0)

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
    await expect(post2026(badDynamicServer, 'skills/list')).rejects.toThrow(RangeError)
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
        throw new Error('R2 outage')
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
    await expect(post2026(server, 'skills/list')).rejects.toThrow(/R2 outage/)
    expect(factoryCalls).toBe(1)
  })
})
