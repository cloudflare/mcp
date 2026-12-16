import { z } from 'zod'
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  createRequestStateCodec
} from '@modelcontextprotocol/server'
import type { ServerContext } from '@modelcontextprotocol/server'
import { env } from 'cloudflare:workers'
import { credentialSubject } from './auth/types'
import type { AuthProps } from './auth/types'
import { isolate } from './lib/isolate'

const ElicitationCapability = z.object({
  elicitation: z.object({ form: z.unknown().optional(), url: z.unknown().optional() })
})

/**
 * Whether the client can ask the user a question: a 2026-07-28 request, whose
 * envelope declares form elicitation. `elicitation: {}` counts as form support.
 */
export function canAskUser(ctx: ServerContext): boolean {
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The SDK envelope type omits the extension keys checked below.
  const envelope: Record<string, unknown> | undefined = ctx.mcpReq.envelope
  if (typeof envelope?.[PROTOCOL_VERSION_META_KEY] !== 'string') {
    return false
  }
  const capabilities = ElicitationCapability.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY])
  if (!capabilities.success) {
    return false
  }
  const { form, url } = capabilities.data.elicitation
  return form !== undefined || url === undefined
}

const CarriedAnswers = z.object({
  subject: z.string(),
  tool: z.string(),
  accountId: z.string()
})

/**
 * Answers carried into a later round of the same call, e.g. the account into a
 * subscription confirmation. The `requestState` holding them is signed, not
 * encrypted, and holds no secret. It travels through the client, so the SDK
 * verifies it before any handler runs and rejects a tampered or expired one
 * with `-32602`.
 */
export type CarriedAnswers = z.infer<typeof CarriedAnswers>

const CARRIED_ANSWERS_TTL_SECONDS = 10 * 60

const codec = isolate.lazy(() =>
  createRequestStateCodec<CarriedAnswers>({
    key: `mcp-request-state:v1:${env.MCP_COOKIE_ENCRYPTION_KEY}`,
    ttlSeconds: CARRIED_ANSWERS_TTL_SECONDS
  })
)

/** What `createServer` hands `McpServer`, so the SDK verifies an echoed `requestState` before any handler runs. */
export const REQUEST_STATE_OPTIONS = {
  verify: (state: string, ctx: ServerContext) => codec().verify(state, ctx)
}

/** The `requestState` that carries `answers` into the next round of this call. */
export function mintCarriedAnswers(answers: CarriedAnswers): Promise<string> {
  return codec().mint(answers)
}

/**
 * The answers this call's retry carries, only when they were minted for this
 * credential and this tool.
 */
export function carriedAnswers(
  ctx: ServerContext,
  props: AuthProps,
  tool: string
): CarriedAnswers | undefined {
  const carried = CarriedAnswers.safeParse(ctx.mcpReq.requestState())
  if (
    !carried.success ||
    carried.data.subject !== credentialSubject(props) ||
    carried.data.tool !== tool
  ) {
    return undefined
  }
  return carried.data
}
