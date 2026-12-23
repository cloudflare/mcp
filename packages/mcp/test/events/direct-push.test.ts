/* oxlint-disable typescript/no-unsafe-type-assertion */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createServer, principalOf, withPrincipal } from '../../src/index.js'
import { kAuth } from '../../src/oauth/auth.js'
import { EventError, EventErrorCode, event } from '../../src/beta/events/index.js'
import type { DirectPushItem, EventRuntime } from '../../src/beta/events/index.js'
import { memoryEventRuntime } from '../../src/beta/events/memory/index.js'
import { modernRequest, openSseReader, rpc, userContext } from './helpers.js'

const logPayload = z.object({
  seq: z.number().int(),
  line: z.string()
})

describe('MCP Events Beta — direct push (delivery.push: { handle })', () => {
  it('supports pure direct-push and direct poll+push with no matches, no journal, and no runtime.openStream, and blocks publish()', async () => {
    const bareRuntime: EventRuntime = {
      async publish() {
        throw new Error('journal publish should never be called')
      },
      async poll() {
        throw new Error('journal poll should never be called')
      },
      async revoke() {
        return { revokedCount: 0 }
      }
    }

    const tailLogs = event({
      name: 'tail.logs',
      inputSchema: z.object({ worker: z.string().min(1) }),
      payloadSchema: logPayload,
      delivery: {
        push: {
          handle: async ({ args, cursor }) => ({
            cursor: cursor ?? 't0',
            events: (async function* () {
              yield {
                eventId: 'e1',
                data: { seq: 1, line: `${args.worker}: hello` },
                cursor: 't1'
              }
            })()
          })
        }
      }
    })

    const directBoth = event({
      name: 'tail.both',
      inputSchema: z.object({ worker: z.string().min(1) }),
      payloadSchema: logPayload,
      delivery: {
        poll: {
          handle: async ({ args }) => ({
            events: [{ eventId: 'p1', data: { seq: 1, line: args.worker } }],
            cursor: 'p1',
            hasMore: false
          })
        },
        push: {
          handle: async ({ args }) => ({
            cursor: 's0',
            events: (async function* () {
              yield { eventId: 's1', data: { seq: 1, line: args.worker }, cursor: 's1' }
            })()
          })
        }
      }
    })

    expect(() =>
      createServer({
        name: 'bad-direct',
        version: '1.0.0',
        eventRuntime: bareRuntime,
        events: [
          event({
            name: 'bad.direct',
            inputSchema: z.object({ a: z.string() }),
            payloadSchema: logPayload,
            matches: () => true,
            delivery: {
              push: {
                handle: () => ({ cursor: null, events: (async function* () {})() })
              }
            }
          } as never)
        ]
      })
    ).toThrow(/cannot define matches/)

    const server = createServer({
      name: 'direct-push-test',
      version: '1.0.0',
      eventRuntime: bareRuntime,
      events: [tailLogs, directBoth]
    })

    await expect(
      server.events.publish(tailLogs as never, { data: { seq: 1, line: 'nope' } })
    ).rejects.toThrow(/Cannot publish to direct-pull event/)

    const list = await rpc(server, 'events/list', {})
    expect(list.result.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tail.logs', delivery: ['push'] }),
        expect.objectContaining({ name: 'tail.both', delivery: ['poll', 'push'] })
      ])
    )

    const res = await server.fetch(
      modernRequest('events/stream', { name: 'tail.logs', arguments: { worker: 'api' } })
    )
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const frames = await openSseReader(res).drain()
    expect(frames.map((f: { method?: string }) => f.method ?? 'result')).toEqual([
      'notifications/events/active',
      'notifications/events/event',
      'result'
    ])
    expect(frames[0].params).toMatchObject({ cursor: 't0', truncated: false })
    expect(frames[1].params).toMatchObject({
      eventId: 'e1',
      name: 'tail.logs',
      data: { seq: 1, line: 'api: hello' },
      cursor: 't1'
    })
  })

  it('runs pre-SSE auth (EventError, stepUp 403, expired authOf) before SSE upgrade, cancels ReadableStream on pre-active validation failure, and coexists with journaled push', async () => {
    let cancelledOnBadHeartbeat = false
    let cancelledOnExpired = false

    const directEv = event({
      name: 'direct.auth',
      inputSchema: z.object({
        mode: z.enum(['ok', 'forbidden', 'stepup', 'bad-heartbeat', 'already-expired'])
      }),
      payloadSchema: logPayload,
      delivery: {
        push: {
          handle: async ({ args }, ctx) => {
            if (!principalOf(ctx)) {
              throw new EventError('forbidden', { message: 'Sign in required' })
            }
            if (args.mode === 'forbidden') {
              throw new EventError('forbidden', { message: 'Access denied' })
            }
            if (args.mode === 'stepup') {
              throw new Response(null, {
                status: 403,
                headers: {
                  'www-authenticate': 'Bearer error="insufficient_scope", scope="logs.read"'
                }
              })
            }
            if (args.mode === 'bad-heartbeat') {
              return {
                cursor: 'c0',
                heartbeatMs: 0,
                events: new ReadableStream({
                  cancel() {
                    cancelledOnBadHeartbeat = true
                  }
                })
              }
            }
            if (args.mode === 'already-expired') {
              return {
                cursor: 'c0',
                expiresAtMs: Date.now() - 1000,
                events: new ReadableStream({
                  cancel() {
                    cancelledOnExpired = true
                  }
                })
              }
            }
            return { cursor: 'c0', events: (async function* () {})() }
          }
        }
      }
    })

    const journaledEv = event({
      name: 'journaled.push',
      payloadSchema: logPayload,
      delivery: { push: true }
    })

    const server = createServer({
      name: 'coexist-test',
      version: '1.0.0',
      eventRuntime: memoryEventRuntime(),
      events: [directEv, journaledEv]
    })

    expect(
      (await rpc(server, 'events/stream', { name: 'direct.auth', arguments: { mode: 'ok' } })).error
    ).toMatchObject({ code: EventErrorCode.Forbidden, message: 'Sign in required' })

    expect(
      (
        await rpc(
          server,
          'events/stream',
          { name: 'direct.auth', arguments: { mode: 'forbidden' } },
          'alice'
        )
      ).error
    ).toMatchObject({ code: EventErrorCode.Forbidden, message: 'Access denied' })

    const stepUpRes = await server.fetch(
      modernRequest('events/stream', { name: 'direct.auth', arguments: { mode: 'stepup' } }),
      userContext('alice')
    )
    expect(stepUpRes.status).toBe(403)
    expect(stepUpRes.headers.get('www-authenticate')).toContain('insufficient_scope')

    // Hardening fix #1: pre-active validation / expiry failures still cancel a returned ReadableStream
    const badHb = await rpc(
      server,
      'events/stream',
      { name: 'direct.auth', arguments: { mode: 'bad-heartbeat' } },
      'alice'
    )
    expect(badHb.error).toBeDefined()
    expect(cancelledOnBadHeartbeat).toBe(true)

    const expPre = await rpc(
      server,
      'events/stream',
      { name: 'direct.auth', arguments: { mode: 'already-expired' } },
      'alice'
    )
    expect(expPre.error).toMatchObject({ code: EventErrorCode.Forbidden })
    expect(cancelledOnExpired).toBe(true)

    // Expired authOf(ctx).expiresAt fails before handler runs
    const expiredCtx = withPrincipal('alice').set(kAuth, {
      scopes: ['logs.read'],
      expiresAt: Math.floor(Date.now() / 1000) - 10
    })
    const expiredRes = (await (
      await server.fetch(
        modernRequest('events/stream', { name: 'direct.auth', arguments: { mode: 'ok' } }),
        { context: expiredCtx }
      )
    ).json()) as { error?: unknown }
    expect(expiredRes.error).toMatchObject({ code: EventErrorCode.Forbidden })

    // Coexists with journaled push
    const ac = new AbortController()
    const jRes = await server.fetch(
      modernRequest('events/stream', { name: 'journaled.push' }, { signal: ac.signal })
    )
    const jReader = openSseReader(jRes)
    expect((await jReader.next()).method).toBe('notifications/events/active')
    await server.events.publish(journaledEv, {
      eventId: 'j1',
      data: { seq: 1, line: 'from-journal' }
    })
    expect((await jReader.next()).params.data).toEqual({ seq: 1, line: 'from-journal' })
    ac.abort()
    await jReader.cancel()
  })

  it('tracks progress cursor in heartbeats, maps mid-stream EventError(forbidden) -> terminated, and other errors -> error + clean close', async () => {
    const progressEv = event({
      name: 'direct.progress',
      inputSchema: z.object({
        scenario: z.enum(['progress', 'forbidden', 'transient', 'bad-payload'])
      }),
      payloadSchema: logPayload,
      delivery: {
        push: {
          handle: async ({ args }) => ({
            cursor: 'c0',
            heartbeatMs: 40,
            events: (async function* () {
              if (args.scenario === 'progress') {
                yield { type: 'progress' as const, cursor: 'c5' }
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, 90)
                })
                yield { eventId: 'e6', data: { seq: 6, line: 'after-hb' }, cursor: 'c6' }
              } else if (args.scenario === 'forbidden') {
                yield { eventId: 'e1', data: { seq: 1, line: 'ok' }, cursor: 'c1' }
                throw new EventError('forbidden', {
                  message: 'Mid-stream revocation',
                  data: { reason: 'revoked' }
                })
              } else if (args.scenario === 'transient') {
                yield { eventId: 'e1', data: { seq: 1, line: 'ok' }, cursor: 'c1' }
                throw new Error('upstream connection reset')
              } else {
                yield {
                  eventId: 'bad',
                  data: { seq: 'not-a-number', line: 123 } as never,
                  cursor: 'c1'
                }
              }
            })()
          })
        }
      }
    })

    const server = createServer({
      name: 'direct-scenarios',
      version: '1.0.0',
      events: [progressEv]
    })

    const pFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.progress',
          arguments: { scenario: 'progress' }
        })
      )
    ).drain()
    const heartbeats = pFrames.filter(
      (f: { method?: string; params?: any }) => f.method === 'notifications/events/heartbeat'
    )
    expect(heartbeats.length).toBeGreaterThanOrEqual(1)
    expect(heartbeats[0].params.cursor).toBe('c5')

    const fFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.progress',
          arguments: { scenario: 'forbidden' }
        })
      )
    ).drain()
    expect(
      fFrames.find(
        (f: { method?: string; params?: any }) => f.method === 'notifications/events/terminated'
      )?.params.error
    ).toMatchObject({
      code: EventErrorCode.Forbidden,
      message: 'Mid-stream revocation',
      data: { reason: 'revoked' }
    })

    const tFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.progress',
          arguments: { scenario: 'transient' }
        })
      )
    ).drain()
    expect(
      tFrames.find(
        (f: { method?: string; params?: any }) => f.method === 'notifications/events/error'
      )?.params.error.message
    ).toContain('upstream connection reset')
    expect(tFrames.at(-1)).toHaveProperty('result')

    const bFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.progress',
          arguments: { scenario: 'bad-payload' }
        })
      )
    ).drain()
    expect(
      bFrames.find(
        (f: { method?: string; params?: any }) => f.method === 'notifications/events/error'
      )?.params.error.message
    ).toContain('Invalid payload')
  })

  it('awaits async ReadableStream.cancel() on expiry/disconnect and exits signal-ignoring async generators without hanging', async () => {
    let asyncCancelFinished = false
    let signalIgnoringReturnCalled = false

    const lifecycleEv = event({
      name: 'direct.lifecycle',
      inputSchema: z.object({ mode: z.enum(['expiry-async-cancel', 'async-stubborn']) }),
      payloadSchema: logPayload,
      delivery: {
        push: {
          handle: async ({ args }) => {
            if (args.mode === 'expiry-async-cancel') {
              return {
                cursor: 'x0',
                maxDurationMs: 50,
                events: new ReadableStream<DirectPushItem<z.infer<typeof logPayload>>>({
                  start(controller) {
                    controller.enqueue({
                      eventId: 'x1',
                      data: { seq: 1, line: 'alive' },
                      cursor: 'x1'
                    })
                  },
                  async cancel() {
                    // Simulates async DELETE /tails/:id cleanup
                    await new Promise<void>((resolve) => {
                      setTimeout(resolve, 40)
                    })
                    asyncCancelFinished = true
                  }
                })
              }
            }
            const stubbornIterable: AsyncIterable<DirectPushItem<z.infer<typeof logPayload>>> = {
              [Symbol.asyncIterator]() {
                let sent = false
                return {
                  next() {
                    if (!sent) {
                      sent = true
                      return Promise.resolve({
                        done: false,
                        value: { eventId: 's1', data: { seq: 1, line: 'stubborn' }, cursor: 's1' }
                      })
                    }
                    return new Promise(() => {})
                  },
                  return() {
                    signalIgnoringReturnCalled = true
                    return new Promise(() => {})
                  }
                }
              }
            }
            return { cursor: 's0', events: stubbornIterable }
          }
        }
      }
    })

    const server = createServer({
      name: 'lifecycle-test',
      version: '1.0.0',
      events: [lifecycleEv]
    })

    // Hardening fix #2: async cancel() finishes BEFORE the SSE response completes
    const expFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.lifecycle',
          arguments: { mode: 'expiry-async-cancel' }
        })
      )
    ).drain()
    expect(
      expFrames.find(
        (f: { method?: string; params?: any }) => f.method === 'notifications/events/terminated'
      )?.params.error.code
    ).toBe(EventErrorCode.Forbidden)
    expect(asyncCancelFinished).toBe(true)

    // Stubborn async generator still exits immediately on abort
    const ac = new AbortController()
    const sRes = await server.fetch(
      modernRequest(
        'events/stream',
        { name: 'direct.lifecycle', arguments: { mode: 'async-stubborn' } },
        { signal: ac.signal }
      )
    )
    const sReader = openSseReader(sRes)
    await sReader.next()
    await sReader.next()
    const t0 = Date.now()
    ac.abort()
    await sReader.cancel()
    expect(Date.now() - t0).toBeLessThan(200)
    expect(signalIgnoringReturnCalled).toBe(true)
  })

  it('cleans up an unopened AsyncIterable on pre-active validation failure and rejects non-string eventId/timestamp', async () => {
    let iterableReturned = false

    const edgeEv = event({
      name: 'direct.validation-edges',
      inputSchema: z.object({
        mode: z.enum(['bad-hb-iterable', 'numeric-event-id', 'numeric-timestamp'])
      }),
      payloadSchema: logPayload,
      delivery: {
        push: {
          handle: async ({ args }) => {
            if (args.mode === 'bad-hb-iterable') {
              return {
                cursor: 'c0',
                heartbeatMs: 0,
                events: {
                  [Symbol.asyncIterator]() {
                    return {
                      next: () => new Promise(() => {}),
                      return: () => {
                        iterableReturned = true
                        return Promise.resolve({ done: true as const, value: undefined })
                      }
                    }
                  }
                }
              }
            }
            if (args.mode === 'numeric-event-id') {
              return {
                cursor: 'c0',
                events: (async function* () {
                  yield {
                    eventId: 42 as never,
                    data: { seq: 1, line: 'bad-id' }
                  }
                })()
              }
            }
            return {
              cursor: 'c0',
              events: (async function* () {
                yield {
                  timestamp: 1_234_567_890 as never,
                  data: { seq: 1, line: 'bad-ts' }
                }
              })()
            }
          }
        }
      }
    })

    const server = createServer({
      name: 'validation-edges-test',
      version: '1.0.0',
      events: [edgeEv]
    })

    const badHb = await rpc(server, 'events/stream', {
      name: 'direct.validation-edges',
      arguments: { mode: 'bad-hb-iterable' }
    })
    expect(badHb.error).toBeDefined()
    expect(iterableReturned).toBe(true)

    const idFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.validation-edges',
          arguments: { mode: 'numeric-event-id' }
        })
      )
    ).drain()
    expect(
      idFrames.find(
        (f: { method?: string; params?: any }) => f.method === 'notifications/events/error'
      )?.params.error.message
    ).toContain('Invalid eventId')

    const tsFrames = await openSseReader(
      await server.fetch(
        modernRequest('events/stream', {
          name: 'direct.validation-edges',
          arguments: { mode: 'numeric-timestamp' }
        })
      )
    ).drain()
    expect(
      tsFrames.find(
        (f: { method?: string; params?: any }) => f.method === 'notifications/events/error'
      )?.params.error.message
    ).toContain('Invalid timestamp')
  })
})
