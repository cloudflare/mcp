import { WorkerDiagramSchema, diagramErrorKind } from '../contract'
import type { DiagramErrorKind, WorkerDiagram } from '../contract'

/**
 * Why the card shows an error: a tool error's kind, or one the card finds itself (`unreadable`:
 * a success it can't draw; `disconnected`: no host connection).
 */
export type ErrorKind = DiagramErrorKind | 'unreadable' | 'disconnected'

/** What the card shows for a `workers_diagram` result, from the host or from Try again. */
export type ResultView =
  | { readonly kind: 'ready'; readonly diagram: WorkerDiagram }
  | { readonly kind: 'error'; readonly errorKind: ErrorKind; readonly message: string }

/** What an error card offers besides the message. */
export interface ErrorAdvice {
  /** A line under the message, only where it adds to it. */
  readonly hint: string | null
  /** Asking again could give a different answer. */
  readonly retry: boolean
  /** Listing the account's Workers helps the user find the one they mean. */
  readonly listWorkers: boolean
}

const ADVICE: Record<ErrorKind, ErrorAdvice> = {
  notFound: { hint: null, retry: false, listWorkers: true },
  needsAccount: { hint: null, retry: false, listWorkers: true },
  refused: {
    hint: 'Ask an account admin for it, or sign in with an account that has it.',
    retry: false,
    listWorkers: false
  },
  failed: { hint: 'This is often temporary.', retry: true, listWorkers: false },
  cancelled: { hint: null, retry: true, listWorkers: false },
  other: { hint: null, retry: true, listWorkers: false },
  unreadable: { hint: null, retry: true, listWorkers: false },
  disconnected: { hint: null, retry: false, listWorkers: false }
}

/**
 * `WWW_AUTHENTICATE_META_KEY` in `src/scope-challenge.ts`, which the view can't import (it pulls in
 * the OAuth provider). A result carrying it is a step-up for a missing scope: the client re-asks
 * with the scope, and Try again without it gets the same refusal. A test keeps the two equal.
 */
export const STEP_UP_META_KEY = 'mcp/www_authenticate'

export function errorAdvice(kind: ErrorKind): ErrorAdvice {
  return ADVICE[kind]
}

export const UNREADABLE_RESULT_MESSAGE =
  'This result could not be displayed. Check the tool’s text result.'

export function extractText(
  content: ReadonlyArray<{ type: string; text?: string }> | undefined
): string {
  if (!content) {
    return ''
  }
  return content
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n')
    .trim()
}

/**
 * A tool error shows the tool's own message. A success the card can't read shows that it can't,
 * never the result's text, which for a real result is the model's note and the whole diagram JSON.
 */
export function resultView(result: {
  isError?: boolean
  structuredContent?: unknown
  content?: ReadonlyArray<{ type: string; text?: string }>
  _meta?: object
}): ResultView {
  if (result.isError) {
    const message = extractText(result.content) || 'Could not load Worker architecture.'
    const meta = result._meta
    const stepUp = meta !== undefined && STEP_UP_META_KEY in meta && Boolean(meta[STEP_UP_META_KEY])
    const errorKind = stepUp ? 'refused' : diagramErrorKind(message)
    return { kind: 'error', errorKind, message }
  }
  const parsed = WorkerDiagramSchema.safeParse(result.structuredContent)
  return parsed.success
    ? { kind: 'ready', diagram: parsed.data }
    : { kind: 'error', errorKind: 'unreadable', message: UNREADABLE_RESULT_MESSAGE }
}
