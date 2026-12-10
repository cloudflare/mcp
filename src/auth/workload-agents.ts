import { waitUntil } from 'cloudflare:workers'
import type { WagOptions, WagRegistration } from '@cloudflare/workers-oauth-provider'
import { z } from 'zod'

import { fetchWithRetry } from '../utils/fetch-retry'
import { AccountSchema } from './types'
import type { AuthProps } from './types'
import { OAuthError } from './workers-oauth-utils'

/**
 * Agents signing in as themselves, with a Workload Authorization Grant
 * (draft-carleton-workload-authz-grant).
 *
 * An agent's platform signs a short-lived grant naming the agent, and the agent
 * posts it to `/token` with no client registration and no person involved.
 * workers-oauth-provider checks the grant; this module decides which platforms
 * are trusted and what each agent gets.
 *
 * A grant carries no Cloudflare credential, so each one is exchanged for an
 * account API token minted for that agent: named after it, limited to the
 * link's policies, and expiring with the MCP token that holds it. From there
 * the agent is an ordinary `account_token` connection.
 *
 * The links are deployment configuration (`WORKLOAD_AGENT_LINKS`): whoever
 * runs this server names the platforms, not an account owner.
 */

/** How long an agent's MCP token lasts. Its platform signs a new grant for the next one. */
const AGENT_TOKEN_TTL_SECONDS = 300

/** Extra life for the minted Cloudflare token, so it never expires before the MCP token holding it. */
const MINTED_TOKEN_MARGIN_SECONDS = 60

/** How long the IDs of an agent's minted tokens are remembered for deletion. */
const MINTED_TOKEN_MEMORY_SECONDS = 86_400

/** How many of an agent's minted tokens are remembered for deletion. */
const MAX_REMEMBERED_TOKENS = 50

const MAX_TOKEN_NAME_LENGTH = 120

const PolicySchema = z.object({
  effect: z.enum(['allow', 'deny']),
  permission_groups: z.array(z.object({ id: z.string().min(1) })).min(1),
  resources: z.record(z.string(), z.unknown())
})

const AgentLinkSchema = z.object({
  /** The platform's issuer: the grant's `iss`, exactly. Its keys come from its discovery document. */
  issuer: z.url({ protocol: /^https$/ }),
  /** For an issuer shared by many organizations: the claim that names this one, and its value. */
  tenant: z.object({ claim: z.string().min(1), value: z.string().min(1) }).optional(),
  /** JWT `typ` values the issuer's grants may carry. Default: `oauth-wag+jwt`. */
  typ: z.array(z.string().min(1)).min(1).optional(),
  /** Signing algorithms the issuer may use. Default: `ES256`. */
  algorithms: z
    .array(z.enum(['ES256', 'RS256']))
    .min(1)
    .optional(),
  /** The agents let in, by exact `sub`. Default: every agent the issuer signs for. */
  subjects: z.array(z.string().min(1)).min(1).optional(),
  /** The Cloudflare account the agents act on. */
  account: AccountSchema,
  /** An account API token of that account with Account API Tokens Write, used only to mint. */
  mintingToken: z.string().min(1),
  /** What a minted token may do: the `policies` of Cloudflare's create-token request. */
  policies: z.array(PolicySchema).min(1)
})

const AgentLinksSchema = z.array(AgentLinkSchema)

type AgentLink = z.infer<typeof AgentLinkSchema>

const MintedTokenSchema = z.object({
  result: z.object({ id: z.string().min(1), value: z.string().min(1) })
})

const MintedTokensSchema = z.array(z.object({ id: z.string(), expiresAt: z.number() }))

type MintedTokens = z.infer<typeof MintedTokensSchema>

type AgentEnv = Pick<Env, 'CLOUDFLARE_API_BASE' | 'OAUTH_KV' | 'WORKLOAD_AGENT_LINKS'>

let parsedLinks: { readonly raw: string; readonly links: ReadonlyArray<AgentLink> } | undefined

/**
 * The deployment's links, parsed once per isolate. Configuration that doesn't
 * parse links nothing: every grant is then refused.
 *
 * @param raw - `WORKLOAD_AGENT_LINKS`, a JSON array, or nothing.
 * @returns The links.
 */
function agentLinks(raw: string | undefined): ReadonlyArray<AgentLink> {
  if (!raw) {
    return []
  }
  if (parsedLinks?.raw !== raw) {
    parsedLinks = { raw, links: parseLinks(raw) }
  }
  return parsedLinks.links
}

function parseLinks(raw: string): ReadonlyArray<AgentLink> {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    // The parser's message can quote the value, which holds minting tokens.
    console.error('WORKLOAD_AGENT_LINKS is not JSON')
    return []
  }
  const parsed = AgentLinksSchema.safeParse(json)
  if (!parsed.success) {
    const where = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.code}`)
    console.error(`WORKLOAD_AGENT_LINKS is not valid: ${where.join(', ')}`)
    return []
  }
  return parsed.data
}

/** The token name Cloudflare's audit log shows for everything the agent does. */
function mintedTokenName(issuer: string, subject: string): string {
  return `mcp-agent ${new URL(issuer).host} ${subject}`.slice(0, MAX_TOKEN_NAME_LENGTH)
}

/**
 * Why an agent can't have a token right now. Cloudflare being rate-limited or
 * down is temporary; anything else is this deployment's configuration, never
 * the agent's grant, so it is not `invalid_grant`.
 */
function mintFailure(response?: Response): OAuthError {
  if (!response || response.status === 429 || response.status >= 500) {
    return new OAuthError(
      'temporarily_unavailable',
      'Cloudflare could not issue a credential for this agent, try again later',
      response?.status === 429 ? 429 : 503,
      { 'Retry-After': response?.headers.get('Retry-After') ?? '30' }
    )
  }
  return new OAuthError(
    'server_error',
    'The Cloudflare credential for this agent could not be issued',
    502
  )
}

/** Mint the Cloudflare account API token an agent's MCP token will hold. */
async function mintAgentToken(
  apiBase: string,
  link: AgentLink,
  subject: string,
  expiresAt: number
): Promise<{ id: string; value: string }> {
  let response: Response
  try {
    response = await fetchWithRetry(
      `${apiBase}/accounts/${link.account.id}/tokens`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${link.mintingToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: mintedTokenName(link.issuer, subject),
          expires_on: `${new Date(expiresAt).toISOString().slice(0, 19)}Z`,
          policies: link.policies
        })
      },
      // A create that may have reached Cloudflare is not sent again: the agent asks again instead.
      { caller: 'workload_agent_token_mint', maxRetries: 0, retryNetworkErrors: false }
    )
  } catch {
    throw mintFailure()
  }
  const minted = response.ok
    ? MintedTokenSchema.safeParse(await response.json().catch(() => undefined))
    : undefined
  if (!minted?.success) {
    console.error(`workload agent token mint failed: status ${response.status}`)
    throw mintFailure(response)
  }
  return minted.data.result
}

/**
 * Remember a newly minted token and delete the agent's earlier ones that have
 * expired. An expired token no longer works but stays listed on the account
 * until deleted, and an agent gets a new one every few minutes.
 *
 * The IDs are kept in `OAUTH_KV`, never the token values. Best effort: a lost
 * update or a failed delete leaves an expired token behind, nothing more.
 *
 * @param env - The Worker environment.
 * @param link - The link the token was minted under.
 * @param agentId - The agent's stable ID (`ctx.auth.userId`).
 * @param minted - The new token's ID and expiry.
 */
async function trackMintedToken(
  env: AgentEnv,
  link: AgentLink,
  agentId: string,
  minted: MintedTokens[number]
): Promise<void> {
  const key = `agent-tokens:v1:${agentId}`
  const known = MintedTokensSchema.safeParse(await env.OAUTH_KV.get(key, 'json'))
  const now = Date.now()
  const kept: MintedTokens = [minted]
  for (const token of known.success ? known.data : []) {
    if (token.expiresAt > now || !(await deleteMintedToken(env, link, token.id))) {
      kept.push(token)
    }
  }
  // Newest first, so deletes that keep failing can't grow the list without limit.
  await env.OAUTH_KV.put(key, JSON.stringify(kept.slice(0, MAX_REMEMBERED_TOKENS)), {
    expirationTtl: MINTED_TOKEN_MEMORY_SECONDS
  })
}

/** Delete one minted token. `true` once it is gone, including when it already was. */
async function deleteMintedToken(env: AgentEnv, link: AgentLink, id: string): Promise<boolean> {
  try {
    const response = await fetchWithRetry(
      `${env.CLOUDFLARE_API_BASE}/accounts/${link.account.id}/tokens/${encodeURIComponent(id)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${link.mintingToken}` } },
      { caller: 'workload_agent_token_delete', maxRetries: 0 }
    )
    return response.ok || response.status === 404
  } catch {
    return false
  }
}

/**
 * The `workloadAuthorizationGrant` option of workers-oauth-provider: which
 * platforms this deployment trusts, and what each of their agents gets.
 */
export const workloadAuthorizationGrant: WagOptions<Env> = {
  async trustedIssuers({ iss, env }) {
    // One registration per issuer and tenant: links that differ only by agent or account share it.
    const registrations = new Map<string, WagRegistration>()
    for (const { issuer, tenant, typ, algorithms } of agentLinks(env.WORKLOAD_AGENT_LINKS)) {
      if (issuer === iss) {
        registrations.set(JSON.stringify([tenant?.claim, tenant?.value]), {
          issuer,
          ...(tenant && { tenant }),
          ...(typ && { typ }),
          ...(algorithms && { algorithms })
        })
      }
    }
    return [...registrations.values()]
  },

  async mapClaims({ agent, registration, env }) {
    const link = agentLinks(env.WORKLOAD_AGENT_LINKS).find(
      ({ issuer, tenant, subjects }) =>
        issuer === agent.issuer &&
        tenant?.claim === registration.tenant?.claim &&
        tenant?.value === registration.tenant?.value &&
        (!subjects || subjects.includes(agent.subject))
    )
    if (!link) {
      return null
    }

    const expiresAt = Date.now() + (AGENT_TOKEN_TTL_SECONDS + MINTED_TOKEN_MARGIN_SECONDS) * 1000
    const minted = await mintAgentToken(env.CLOUDFLARE_API_BASE, link, agent.subject, expiresAt)
    waitUntil(
      trackMintedToken(env, link, agent.userId, { id: minted.id, expiresAt }).catch(() => {
        console.warn('workload agent token cleanup failed')
      })
    )

    return {
      // The agent's permissions are its minted token's, not OAuth scopes (see connectionFromAuth).
      scope: [],
      props: {
        type: 'account_token',
        accessToken: minted.value,
        account: link.account
      } satisfies AuthProps,
      accessTokenTTL: AGENT_TOKEN_TTL_SECONDS
    }
  }
}
