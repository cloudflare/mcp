import type { CallToolResult } from '@modelcontextprotocol/client'
import { resultView } from './result-view'
import type { ResultView } from './result-view'

/** What Try again needs from the page: the call itself and the two usage events it records. */
export interface RetryDeps {
  /** Calls the diagram tool again with the last arguments. */
  readonly call: () => Promise<CallToolResult>
  /** Records the `retry` event, before the call is sent. */
  readonly recordRetry: () => void
  /** Records the `view` event for what the card then draws, as `mountMcpApp` does. */
  readonly recordView: (result: CallToolResult, ready: boolean) => void
}

/** The result recorded when Try again's call fails without a result: an error, never drawn. */
export const FAILED_RETRY_RESULT: CallToolResult = { isError: true, content: [] }

/**
 * Try again: record `retry`, call the tool, and return what the card draws next. Every outcome
 * records exactly one `view`: the result the host answered with, or an error result when the
 * call itself failed (no answer, or the host refused it).
 */
export async function retryDiagram(deps: RetryDeps): Promise<ResultView> {
  deps.recordRetry()
  let result: CallToolResult
  try {
    result = await deps.call()
  } catch (error: unknown) {
    deps.recordView(FAILED_RETRY_RESULT, false)
    return {
      kind: 'error',
      errorKind: 'failed',
      message: error instanceof Error ? error.message : 'Retry failed.'
    }
  }
  const view = resultView(result)
  deps.recordView(result, view.kind === 'ready')
  return view
}
