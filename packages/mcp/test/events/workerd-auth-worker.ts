// Protocol & auth-shape test fixtures parse heterogeneous JSON-RPC and webhook envelopes.
/* oxlint-disable quality/no-known-value-widening, quality/no-unsafe-dictionary-type, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment, typescript/no-unsafe-argument */
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import {
  createContext,
  createContextKey,
  createServer,
  principalOf,
  tool,
  withPrincipal
} from '@cloudflare/mcp'
import { event } from '@cloudflare/mcp/beta/events'
import { createEventHub, workersEventRuntime } from '@cloudflare/mcp/beta/events/workers'
import { authOf, stepUp } from '@cloudflare/mcp/oauth'
import { createResourceAuth } from '@cloudflare/mcp/oauth/workers'

export interface WorkerdAuthEnv {
  readonly EVENT_HUB: DurableObjectNamespace
  readonly EVENT_QUEUE: Queue<unknown>
  readonly MCP_EVENTS_SECRET: string
}

export const ACCESS_TEAM_DOMAIN = 'https://team.cloudflareaccess.com'
export const ACCESS_POLICY_AUD = 'workerd-access-policy-aud-tag'
export const JWKS_IDP_ISSUER = 'https://idp.example.com'
export const JWKS_RESOURCE_URL = 'https://example.com/jwks/mcp'
export const BETTER_AUTH_BASE_URL = 'https://example.com'

interface AccessIdentity {
  readonly principal: string
  readonly expiresAtMs: number
}

const kAccess = createContextKey<AccessIdentity | undefined>(undefined, {
  description: 'workerd-cf-access'
})

const inspectIdentity = tool({
  name: 'inspect_identity',
  description: 'Returns principalOf(ctx) and authOf(ctx) inside workerd.',
  handle: (_args, ctx) => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          principal: principalOf(ctx) ?? null,
          clientId: authOf(ctx)?.clientId ?? null,
          scopes: authOf(ctx)?.scopes ?? null
        })
      }
    ]
  })
})

const workspaceEvent = event({
  name: 'workspace.updated',
  description: 'Emitted when a workspace is updated in workerd.',
  inputSchema: z.object({ workspaceId: z.string() }),
  payloadSchema: z.object({ workspaceId: z.string(), rev: z.number() }),
  matches: ({ args, occurrence }) => args.workspaceId === occurrence.data.workspaceId,
  delivery: {
    poll: { authorize: (_input, ctx) => principalOf(ctx) !== undefined },
    push: { authorize: (_input, ctx) => principalOf(ctx) !== undefined },
    webhook: {
      authorize: (_input, ctx) => {
        const oauth = authOf(ctx)
        if (oauth && !oauth.scopes.includes('events:write')) {
          stepUp(ctx, ['events:write'], 'Webhook subscriptions require events:write')
        }
        const access = ctx.get(kAccess)
        if (access) {
          return { allow: true, expiresAtMs: access.expiresAtMs }
        }
        return principalOf(ctx) !== undefined
      }
    }
  }
})

export const McpEventHub = createEventHub({ events: [workspaceEvent] })

// Embedded Better Auth running directly inside the Cloudflare Worker isolate.
const betterAuthDb: Record<string, Array<Record<string, unknown>>> = {
  user: [],
  session: [],
  account: [],
  verification: []
}
const embeddedAuth = betterAuth({
  database: memoryAdapter(betterAuthDb),
  emailAndPassword: { enabled: true },
  secret: 'workerd-better-auth-secret-at-least-32-characters',
  baseURL: BETTER_AUTH_BASE_URL,
  basePath: '/better-auth/api/auth'
})

const accessJwks = createRemoteJWKSet(new URL(`${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`))
const idpJwks = createRemoteJWKSet(new URL(`${JWKS_IDP_ISSUER}/.well-known/jwks.json`))

const jwksResourceAuth = createResourceAuth({
  resource: JWKS_RESOURCE_URL,
  authorizationServers: [JWKS_IDP_ISSUER],
  scopes: ['events:read', 'events:write'],
  requiredScopes: ['events:read'],
  validateToken: () => async (resource, bearer) => {
    try {
      const { payload } = await jwtVerify(bearer, idpJwks, {
        issuer: JWKS_IDP_ISSUER,
        audience: resource
      })
      const scope =
        typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : []
      const clientId = typeof payload.azp === 'string' ? payload.azp : undefined
      return {
        token: bearer,
        audience: resource,
        scope,
        ...(typeof payload.sub === 'string' && { userId: payload.sub }),
        ...(clientId !== undefined && { clientId }),
        ...(typeof payload.exp === 'number' && { expiresAt: payload.exp }),
        props: {}
      }
    } catch {
      return null
    }
  }
})

function buildRuntimeAndServer(env: WorkerdAuthEnv) {
  const runtime = workersEventRuntime({
    hub: env.EVENT_HUB,
    queue: env.EVENT_QUEUE,
    secretKey: env.MCP_EVENTS_SECRET,
    strictlyPublicFetch: true
  })
  const server = createServer({
    name: 'workerd-auth-shapes',
    version: '1.0.0',
    tools: [inspectIdentity],
    events: [workspaceEvent],
    eventRuntime: runtime
  })
  return { runtime, server }
}

export default {
  async fetch(request: Request, env: WorkerdAuthEnv): Promise<Response> {
    const url = new URL(request.url)

    // Protected resource metadata for JWKS IdP
    const metaRes = jwksResourceAuth.handle(request)
    if (metaRes) {
      return metaRes
    }

    // Embedded Better Auth endpoints (/better-auth/api/auth/*)
    if (url.pathname.startsWith('/better-auth/api/auth/')) {
      return embeddedAuth.handler(request)
    }

    const { server } = buildRuntimeAndServer(env)

    // Test admin helpers to publish/revoke from inside the Worker
    if (request.method === 'POST' && url.pathname === '/admin/publish') {
      const body = (await request.json()) as {
        eventId: string
        workspaceId: string
        rev: number
      }
      await server.events.publish(workspaceEvent, {
        eventId: body.eventId,
        data: { workspaceId: body.workspaceId, rev: body.rev }
      })
      return Response.json({ ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/admin/revoke') {
      const body = (await request.json()) as { principal: string; reason?: string }
      const result = await server.events.revoke({
        principal: body.principal,
        ...(body.reason !== undefined && { reason: body.reason })
      })
      return Response.json(result)
    }

    // Shape 4: Embedded Better Auth MCP endpoint
    if (url.pathname === '/better-auth/mcp') {
      const session = await embeddedAuth.api.getSession({ headers: request.headers })
      if (!session?.user?.id) {
        return new Response('Unauthorized', { status: 401 })
      }
      const context = withPrincipal(`better-auth:${session.user.id}`)
      return server.fetch(request, { context })
    }

    // Shape 3: Cloudflare Access MCP endpoint
    if (url.pathname === '/access/mcp') {
      const assertion = request.headers.get('cf-access-jwt-assertion')
      if (!assertion) {
        return new Response('Missing Cf-Access-Jwt-Assertion', { status: 401 })
      }
      try {
        const { payload } = await jwtVerify(assertion, accessJwks, {
          issuer: ACCESS_TEAM_DOMAIN,
          audience: ACCESS_POLICY_AUD
        })
        const sub =
          typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : undefined
        const commonName =
          typeof payload.common_name === 'string' && payload.common_name.length > 0
            ? payload.common_name
            : undefined
        const principal = sub
          ? `access:${ACCESS_TEAM_DOMAIN}:${sub}`
          : commonName
            ? `access-service:${ACCESS_TEAM_DOMAIN}:${commonName}`
            : undefined
        if (!principal || typeof payload.exp !== 'number') {
          return new Response('Invalid Access claims', { status: 401 })
        }
        const context = withPrincipal(createContext(), principal).set(kAccess, {
          principal,
          expiresAtMs: payload.exp * 1000
        })
        return await server.fetch(request, { context })
      } catch {
        return new Response('Invalid Cf-Access-Jwt-Assertion', { status: 401 })
      }
    }

    // Shape 2: JWKS IdP MCP endpoint
    if (url.pathname === '/jwks/mcp') {
      const auth = await jwksResourceAuth.authenticate(request, {})
      if (!auth.ok) {
        return auth.response
      }
      const verifiedSub = auth.auth.userId
      const context = verifiedSub
        ? withPrincipal(auth.context, `idp:${JWKS_IDP_ISSUER}:${verifiedSub}`)
        : auth.context
      return server.fetch(request, { context })
    }

    return new Response('Not Found', { status: 404 })
  },

  async queue(batch: MessageBatch<unknown>, env: WorkerdAuthEnv): Promise<void> {
    const { runtime } = buildRuntimeAndServer(env)
    await runtime.queue(batch)
  }
}
