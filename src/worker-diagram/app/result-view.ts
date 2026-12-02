import { WorkerDiagramSchema } from '../contract'
import type { WorkerDiagram } from '../contract'

/** What the card shows for a `workers_diagram` result, from the host or from Try again. */
export type ResultView =
  | { readonly kind: 'ready'; readonly diagram: WorkerDiagram }
  | { readonly kind: 'error'; readonly message: string }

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
}): ResultView {
  if (result.isError) {
    return {
      kind: 'error',
      message: extractText(result.content) || 'Could not load Worker architecture.'
    }
  }
  const parsed = WorkerDiagramSchema.safeParse(result.structuredContent)
  return parsed.success
    ? { kind: 'ready', diagram: parsed.data }
    : { kind: 'error', message: UNREADABLE_RESULT_MESSAGE }
}
