import { describe, expect, it } from 'vitest'
import type { App } from '@modelcontextprotocol/ext-apps'
import { askFullscreenOnce, fullscreenAnswer } from '../src/mcp-apps/app-shell/fullscreen'

type Ask = App['requestDisplayMode']
const host = (ask: Ask): Pick<App, 'requestDisplayMode'> => ({ requestDisplayMode: ask })
// The SDK's own timeout error, as the request rejects when the host doesn't answer in time.
const timedOut = () =>
  Promise.reject(Object.assign(new Error('Request timed out'), { data: { timeout: 4000 } }))

describe('fullscreenAnswer', () => {
  it('tells a host that said no from one that has not answered yet', async () => {
    // Arrange
    const granted = host(() => Promise.resolve({ mode: 'fullscreen' }))
    const inline = host(() => Promise.resolve({ mode: 'inline' }))
    const failed = host(() => Promise.reject(new Error('not supported')))
    const silent = host(timedOut)

    // Act
    const answers = await Promise.all([granted, inline, failed, silent].map(fullscreenAnswer))

    // Assert
    expect(answers).toEqual(['fullscreen', 'refused', 'refused', 'no answer'])
  })
})

describe('askFullscreenOnce', () => {
  it('tells the fallback which it was, so a chat turn waits for a real refusal', async () => {
    // Arrange
    const seen: Array<string> = []

    // Act
    askFullscreenOnce(host(timedOut), (answer) => seen.push(answer))
    askFullscreenOnce(
      host(() => Promise.resolve({ mode: 'inline' })),
      (answer) => seen.push(answer)
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Assert
    expect(seen.sort()).toEqual(['no answer', 'refused'])
  })
})
