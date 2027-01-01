import type { App } from '@modelcontextprotocol/ext-apps'

/*
 * Asking the host for fullscreen, for every App (D1 Studio, DNS records, Workers trace): a host can list fullscreen in
 * availableDisplayModes and still refuse it, answer another mode, or not answer at all, so a tap reads the answer
 * (with a timeout) and does its work inline when it isn't fullscreen. See docs/mcp-apps.md.
 */

/** How long a tap waits for the host's answer to fullscreen before it counts as refused. */
export const FULLSCREEN_WAIT_MS = 4000

/**
 * Ask the host for fullscreen. True only when the host answers that the view
 * is now fullscreen: a host can list fullscreen in `availableDisplayModes`
 * and still refuse it, answer with another mode, or not answer (the Claude iOS
 * app, December 2026: a tap on the SQL did nothing at all). An answer later
 * than FULLSCREEN_WAIT_MS counts as a refusal, so the tap is never left
 * hanging.
 */
export async function enterFullscreen(app: Pick<App, 'requestDisplayMode'>): Promise<boolean> {
  return (await fullscreenAnswer(app)) === 'fullscreen'
}

/**
 * The host's answer to fullscreen: `fullscreen`, `refused` (another mode, or an
 * error), or `no answer` within FULLSCREEN_WAIT_MS. A host that hasn't answered
 * may still grant it later, so a fallback that can't be undone (a chat turn)
 * waits for a real refusal.
 */
export async function fullscreenAnswer(
  app: Pick<App, 'requestDisplayMode'>
): Promise<'fullscreen' | 'refused' | 'no answer'> {
  try {
    const answer = await app.requestDisplayMode(
      { mode: 'fullscreen' },
      { timeout: FULLSCREEN_WAIT_MS }
    )
    return answer?.mode === 'fullscreen' ? 'fullscreen' : 'refused'
  } catch (error) {
    // The SDK's own timeout: "Request timed out", with the timeout in its data.
    const data = error instanceof Error && 'data' in error ? error.data : undefined
    const timedOut =
      (typeof data === 'object' && data !== null && 'timeout' in data) ||
      (error instanceof Error && /timed out/i.test(error.message))
    return timedOut ? 'no answer' : 'refused'
  }
}

const fullscreenAsks = new WeakSet<object>()

/**
 * A tap's ask for fullscreen. While an earlier ask on the same app still waits (up to FULLSCREEN_WAIT_MS), a
 * repeat tap is ignored, so its fallback can't run twice. `onRefused` runs once, when the host refuses or doesn't
 * answer in time, with which of the two it was.
 */
export function askFullscreenOnce(
  app: Pick<App, 'requestDisplayMode'>,
  onRefused: (answer: 'refused' | 'no answer') => void
): void {
  if (fullscreenAsks.has(app)) {
    return
  }
  fullscreenAsks.add(app)
  void fullscreenAnswer(app).then((answer) => {
    fullscreenAsks.delete(app)
    if (answer !== 'fullscreen') {
      onRefused(answer)
    }
  })
}
