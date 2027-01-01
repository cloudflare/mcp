import { ToolError } from '../tool.js'

/** Metadata key read by clients that handle scope step-up in tool results (Codex, ChatGPT). */
export const WWW_AUTHENTICATE_META_KEY = 'mcp/www_authenticate'

/** @internal Convert only explicit tool challenges, never the tool's error text. */
export function toolChallengeResponse(error: unknown): Response | undefined {
  if (!(error instanceof ToolError)) {
    return undefined
  }
  const challenges = error.result._meta?.[WWW_AUTHENTICATE_META_KEY]
  const header: unknown = Array.isArray(challenges) ? challenges[0] : challenges
  if (typeof header !== 'string' || !header.trim() || /[\r\n]/.test(header)) {
    return undefined
  }
  try {
    return new Response(null, { status: 403, headers: { 'www-authenticate': header } })
  } catch {
    // Invalid header values must not leak through the error boundary.
    return undefined
  }
}
