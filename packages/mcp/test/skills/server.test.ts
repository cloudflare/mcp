import { describe, expect, it } from 'vitest'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { z } from 'zod'
import {
  createContext,
  createContextKey,
  createServer,
  resource,
  resourceTemplate
} from '../../src/index.js'
import {
  SKILLS_EXTENSION_ID,
  SkillsExtension,
  memorySkillFiles,
  r2SkillFiles
} from '../../src/beta/skills/index.js'
import type { R2BucketLike, SkillFiles, SkillWarning } from '../../src/beta/skills/index.js'
import { gateLegacySkillsCapability } from '../../src/beta/skills/loader.js'
import { connect } from '../helpers.js'

const BINARY_SAMPLE = new Uint8Array([0, 1, 2, 127, 255])

function sampleFiles() {
  return memorySkillFiles({
    'triage/SKILL.md': [
      '---',
      'name: triage',
      'description: Triage incoming issues',
      '---',
      '# Triage',
      'Check severity and assign an owner.',
      ''
    ].join('\n'),
    'release-notes/SKILL.md': [
      '---',
      'name: release-notes',
      'description: Draft release notes',
      '---',
      '# Release Notes',
      'Summarize user-visible changes.',
      ''
    ].join('\n'),
    'release-notes/references/style.md': '# Style\nKeep bullet points concise.\n',
    'release-notes/sample.bin': BINARY_SAMPLE
  })
}

const ENVELOPE_2026 = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {}
  }
}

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
    resources: z.array(z.object({ uri: z.string() }))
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

async function postJson(
  server: ReturnType<typeof createServer>,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
  context = createContext()
): Promise<{ readonly status: number; readonly body: unknown }> {
  const request = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify(body)
  })
  const response = await server.fetch(request, { context })
  const text = await response.text()
  return {
    status: response.status,
    body: text.length > 0 ? (JSON.parse(text) as unknown) : null
  }
}

describe('createServer with beta skills', () => {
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

    const manifest = await skillsClient.read(fetched)
    expect(manifest.text).toContain('# Release Notes')

    const style = await skillsClient.read(fetched, 'references/style.md')
    expect(style.text).toContain('Keep bullet points concise.')

    const bin = await skillsClient.read(fetched, 'sample.bin')
    expect(bin.bytes).toEqual(BINARY_SAMPLE)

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

    // 2026-07-28 server/discover advertises the skills extension and listChanged: false.
    const discover = await postJson(
      server,
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }
    )
    expect(discover.status).toBe(200)
    expect(discover.body).toMatchObject({
      result: {
        capabilities: {
          resources: { listChanged: false },
          extensions: {
            [SKILLS_EXTENSION_ID]: { directoryRead: true }
          }
        }
      }
    })

    // 2025-11-25 initialize advertises the skills extension.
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
          extensions: {
            [SKILLS_EXTENSION_ID]: { directoryRead: true }
          }
        }
      }
    })

    // Legacy 2025-03-26 initialize gates the skills extension OFF.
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

    // gateLegacySkillsCapability preserves other extensions and handles JSON-RPC batches.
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
          {
            jsonrpc: '2.0',
            id: 2,
            result: { tools: [] }
          }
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
          capabilities: {
            extensions: {
              'example/other': { enabled: true }
            }
          }
        }
      },
      {
        jsonrpc: '2.0',
        id: 2,
        result: { tools: [] }
      }
    ])
  })

  it('coexists with custom static resources and resourceTemplates while preserving HandleContext and thrown Response', async () => {
    const kTenant = createContextKey<string>('default')

    const status = resource({
      uri: 'demo://status',
      name: 'status',
      description: 'Server status',
      mimeType: 'text/plain',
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
    const listed = await postJson(
      server,
      { jsonrpc: '2.0', id: 1, method: 'resources/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'resources/list' },
      ctx
    )
    expect(listed.status).toBe(200)
    const uris = ResourcesListResponseSchema.parse(listed.body).result.resources.map((r) => r.uri)
    expect(uris).toContain('demo://status')
    expect(uris).toContain('notes://acme')
    expect(uris).toContain('skill://release-notes/SKILL.md')
    expect(uris).toContain('skill://triage/SKILL.md')

    // resources/templates/list includes both the custom template and skill://{+path}.
    const templatesRes = await postJson(
      server,
      { jsonrpc: '2.0', id: 10, method: 'resources/templates/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'resources/templates/list' },
      ctx
    )
    expect(templatesRes.status).toBe(200)
    const templateUris = TemplatesListResponseSchema.parse(
      templatesRes.body
    ).result.resourceTemplates.map((t) => t.uriTemplate)
    expect(templateUris).toContain('notes://{id}')
    expect(templateUris).toContain('skill://{+path}')

    const readStatus = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: 'demo://status', ...ENVELOPE_2026 }
      },
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'resources/read',
        'mcp-name': 'demo://status'
      },
      ctx
    )
    expect(readStatus.body).toMatchObject({
      result: { contents: [{ uri: 'demo://status', text: 'ok:acme' }] }
    })

    const readNote = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'notes://hello', ...ENVELOPE_2026 }
      },
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'resources/read',
        'mcp-name': 'notes://hello'
      },
      ctx
    )
    expect(readNote.body).toMatchObject({
      result: { contents: [{ uri: 'notes://hello', text: 'note:hello:acme' }] }
    })

    const readSkillRef = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'skill://release-notes/references/style.md', ...ENVELOPE_2026 }
      },
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'resources/read',
        'mcp-name': 'skill://release-notes/references/style.md'
      },
      ctx
    )
    expect(readSkillRef.body).toMatchObject({
      result: {
        contents: [
          {
            uri: 'skill://release-notes/references/style.md',
            text: '# Style\nKeep bullet points concise.\n'
          }
        ]
      }
    })

    // Thrown Response from a custom resource template replaces the JSON-RPC response.
    const stepUp = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'notes://secret', ...ENVELOPE_2026 }
      },
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'resources/read',
        'mcp-name': 'notes://secret'
      },
      ctx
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

  it('enforces Streamable HTTP headers, pagination, cache hints, notifications, and error codes', async () => {
    const server = createServer({
      name: 'hardening',
      version: '1.0.0',
      skills: {
        files: sampleFiles(),
        pageSize: 1,
        cacheHint: { ttlMs: 3_600_000, cacheScope: 'public' }
      }
    })

    // Page 1 returns 1 skill, nextCursor, and cache hints on 2026-07-28.
    const page1 = await postJson(
      server,
      { jsonrpc: '2.0', id: 1, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    expect(page1.status).toBe(200)
    const p1Result = SkillsListResponseSchema.parse(page1.body).result
    expect(p1Result.skills).toHaveLength(1)
    expect(p1Result.skills[0]?.uri).toBe('skill://release-notes/SKILL.md')
    expect(p1Result.nextCursor).toBeTypeOf('string')
    expect(p1Result.ttlMs).toBe(3_600_000)
    expect(p1Result.cacheScope).toBe('public')

    // Page 2 completes the listing without nextCursor.
    const page2 = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'skills/list',
        params: { cursor: p1Result.nextCursor, ...ENVELOPE_2026 }
      },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    const p2Result = SkillsListResponseSchema.parse(page2.body).result
    expect(p2Result.skills.map((s) => s.uri)).toEqual(['skill://triage/SKILL.md'])
    expect(p2Result.nextCursor).toBeUndefined()

    // Unknown cursor -> -32602.
    const badCursor = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'skills/list',
        params: { cursor: 'not-a-valid-cursor', ...ENVELOPE_2026 }
      },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    expect(badCursor.body).toMatchObject({ error: { code: -32_602 } })

    // Unknown URI on skills/get -> -32602.
    const missingSkill = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'skills/get',
        params: { uri: 'skill://does-not-exist/SKILL.md', ...ENVELOPE_2026 }
      },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/get' }
    )
    expect(missingSkill.body).toMatchObject({ error: { code: -32_602 } })

    // Unknown skill file on resources/read -> -32602.
    const missingFile = await postJson(
      server,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'skill://release-notes/missing.md', ...ENVELOPE_2026 }
      },
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'resources/read',
        'mcp-name': 'skill://release-notes/missing.md'
      }
    )
    expect(missingFile.body).toMatchObject({ error: { code: -32_602 } })

    // SEP-2243 Mcp-Method mismatch -> 400 with -32020.
    const mismatch = await postJson(
      server,
      { jsonrpc: '2.0', id: 6, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/get' }
    )
    expect(mismatch.status).toBe(400)
    expect(mismatch.body).toMatchObject({ error: { code: -32_020 } })

    // Missing Accept: application/json on legacy Streamable HTTP -> 406.
    const badAccept = await server.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/plain',
          'mcp-protocol-version': '2025-11-25'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'skills/list'
        })
      })
    )
    expect(badAccept.status).toBe(406)

    // Notification -> 202 Accepted.
    const notification = await postJson(server, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    })
    expect(notification.status).toBe(202)
  })

  it('supports per-request factories, R2 buckets, preloaded SkillsExtension, caching/recovery, strict: false, and eager pageSize validation', async () => {
    const kBucket = createContextKey<R2BucketLike | undefined>(undefined)

    const server = createServer({
      name: 'r2-factory',
      version: '1.0.0',
      skills: (ctx) => {
        const bucket = ctx.get(kBucket)
        if (!bucket) {
          throw new Response(null, { status: 401 })
        }
        return r2SkillFiles(bucket)
      }
    })

    // Missing bucket throws a 401 Response.
    const unauth = await postJson(
      server,
      { jsonrpc: '2.0', id: 1, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    expect(unauth.status).toBe(401)

    // With bucket in context, serves R2 skills.
    const encoder = new TextEncoder()
    const skillBytes = encoder.encode('---\nname: r2-demo\ndescription: From R2\n---\n# R2 Demo\n')
    const bucket: R2BucketLike = {
      async list(opts) {
        if (opts?.prefix === 'skills/') {
          return { objects: [], delimitedPrefixes: ['skills/r2-demo/'], truncated: false }
        }
        return {
          objects: [{ key: 'skills/r2-demo/SKILL.md' }],
          delimitedPrefixes: [],
          truncated: false
        }
      },
      async get(key) {
        if (key !== 'skills/r2-demo/SKILL.md') {
          return null
        }
        const copy = skillBytes.slice()
        return {
          async arrayBuffer() {
            return copy.buffer
          }
        }
      }
    }

    const r2Res = await postJson(
      server,
      { jsonrpc: '2.0', id: 2, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' },
      createContext().set(kBucket, bucket)
    )
    expect(r2Res.status).toBe(200)
    expect(r2Res.body).toMatchObject({
      result: { skills: [{ uri: 'skill://r2-demo/SKILL.md' }] }
    })

    // Preloaded SkillsExtension works directly.
    const preloaded = await SkillsExtension.load(sampleFiles(), { strict: true })
    const preloadedServer = createServer({
      name: 'preloaded',
      version: '1.0.0',
      skills: preloaded
    })
    const client = await connect(preloadedServer, { protocolVersion: '2026-07-28' })
    const listed = await new SkillsClient(client).list()
    expect(listed.skills).toHaveLength(2)

    // Static skills caches across requests and recovers after a transient storage failure.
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
    await expect(
      postJson(
        cachedServer,
        { jsonrpc: '2.0', id: 10, method: 'skills/list', params: ENVELOPE_2026 },
        { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
      )
    ).rejects.toThrow(/transient R2 error/)
    const recovered1 = await postJson(
      cachedServer,
      { jsonrpc: '2.0', id: 11, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    expect(recovered1.status).toBe(200)
    const recovered2 = await postJson(
      cachedServer,
      { jsonrpc: '2.0', id: 12, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    expect(recovered2.status).toBe(200)
    expect(listCalls).toBe(2)

    // strict: false skips invalid skills and reports warnings via onWarning.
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
    const lenientRes = await postJson(
      lenientServer,
      { jsonrpc: '2.0', id: 13, method: 'skills/list', params: ENVELOPE_2026 },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' }
    )
    expect(SkillsListResponseSchema.parse(lenientRes.body).result.skills.map((s) => s.uri)).toEqual(
      ['skill://good/SKILL.md']
    )
    expect(warnings.length).toBeGreaterThan(0)

    // Invalid static pageSize throws RangeError eagerly in createServer().
    expect(() =>
      createServer({
        name: 'bad-page-size',
        version: '1.0.0',
        skills: { files: sampleFiles(), pageSize: 0 }
      })
    ).toThrow(RangeError)
  })
})
