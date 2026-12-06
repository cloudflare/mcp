import { z } from 'zod'

/**
 * What the view says about a failure, in a plain sentence for the user. The
 * tool's error text is written for the model (the request line, Cloudflare's
 * JSON body, why a refusal happened and what to call instead) and a host's
 * failure is an exception's message; neither is shown as it is.
 */
export interface ErrorSentence {
  /** One or two sentences, ending with a full stop. */
  readonly text: string
  /** Trying the same call again gives the same answer (a 4xx, a refused statement): no Try again. */
  readonly lasting: boolean
}

/** What a host's own failure (a rejected `tools/call`, a thrown exception) says. */
export const HOST_FAILED = 'The chat app couldn’t reach D1 Studio.'

const API_ERROR = /^Cloudflare API error: \S+ \S+ returned HTTP (\d{3})\b/
/** An exception's text: `Error: …`, `TypeError: …`, `McpError: MCP error -32603: …`. */
const EXCEPTION = /^(?:[A-Z]\w*)?Error:|^MCP error -?\d+/

const sentence = (s: string) => {
  const t = s.trim()
  return /[.!?…]$/.test(t) ? t : `${t}.`
}

/** The part of Cloudflare's API body the view reads: each error's message. */
const CloudflareBody = z.object({ errors: z.array(z.object({ message: z.string() }).partial()) })

/** The `message` of each error in a Cloudflare API body, once each. */
function cloudflareMessages(paragraphs: ReadonlyArray<string>): Array<string> {
  for (const p of paragraphs) {
    let json: unknown
    try {
      json = JSON.parse(p)
    } catch {
      continue // Not the JSON paragraph.
    }
    const body = CloudflareBody.safeParse(json)
    if (body.success) {
      const messages = body.data.errors.flatMap((e) =>
        e.message?.trim() ? [e.message.trim()] : []
      )
      return [...new Set(messages)]
    }
  }
  return []
}

function apiError(status: number, paragraphs: ReadonlyArray<string>): ErrorSentence {
  const messages = cloudflareMessages(paragraphs)
  const said = messages.length ? sentence(messages.join('; ')) : undefined
  const lasting = status >= 400 && status < 500 && status !== 408 && status !== 429
  if (status === 401 || status === 403) {
    return { text: `${said ? `${said} ` : ''}This sign-in isn’t allowed to do that.`, lasting }
  }
  if (said) {
    return { text: said, lasting }
  }
  if (status === 404) {
    return { text: 'Cloudflare couldn’t find it.', lasting }
  }
  if (status === 429) {
    return { text: 'Cloudflare is limiting requests right now. Try again in a moment.', lasting }
  }
  return {
    text:
      status >= 500
        ? `Cloudflare couldn’t answer (HTTP ${status}).`
        : `Cloudflare refused the request (HTTP ${status}).`,
    lasting
  }
}

/** A d1_studio or d1_raw refusal (`refusalOf`, `rawCallRefusal` in ../tool.ts), in the user's words. */
function refusal(text: string): ErrorSentence | undefined {
  const write = text.match(/is not a read \(([^)]+)\)|only one read from the view \(([^)]+)\)/)
  if (write) {
    const kind = write[1] ?? write[2]
    return {
      text:
        kind === 'multiple'
          ? 'D1 Studio runs one statement at a time.'
          : kind === 'empty'
            ? 'The query is empty.'
            : `D1 Studio only runs reads, and this is ${/^[AEIOU]/i.test(kind) ? 'an' : 'a'} ${kind}.`,
      lasting: true
    }
  }
  if (/has more than one statement|a batch or another body is refused/.test(text)) {
    return { text: 'D1 Studio runs one statement at a time.', lasting: true }
  }
  if (/^\S.* is empty\.$/m.test(text)) {
    return { text: 'The query is empty.', lasting: true }
  }
  if (text.startsWith('No account selected')) {
    return { text: 'No Cloudflare account was chosen for this query.', lasting: true }
  }
  return undefined
}

/** A failure's text (a tool error result, or what a rejected call threw), as the user reads it. */
export function errorSentence(raw: string): ErrorSentence {
  const text = raw.trim()
  if (!text) {
    return { text: 'The query failed.', lasting: false }
  }
  const api = text.match(API_ERROR)
  if (api) {
    return apiError(Number(api[1]), text.split(/\n\s*\n/).slice(1))
  }
  const refused = refusal(text)
  if (refused) {
    return refused
  }
  if (EXCEPTION.test(text)) {
    return { text: HOST_FAILED, lasting: false }
  }
  // Anything else is the server's own sentence: its first paragraph, without JSON.
  const first = text.split(/\n\s*\n/)[0]
  return {
    text: /[{[]/.test(first) || first.length > 240 ? 'The query failed.' : sentence(first),
    lasting: false
  }
}
