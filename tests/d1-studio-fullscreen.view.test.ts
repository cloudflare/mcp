import { describe, expect, it } from 'vitest'
import type { App } from '@modelcontextprotocol/ext-apps'
import {
  FULLSCREEN_WAIT_MS,
  askFullscreenOnce,
  enterFullscreen,
  withoutFullscreen
} from '../src/d1-studio/app/run'
import type { HostAbilities } from '../src/d1-studio/app/run'

type Ask = App['requestDisplayMode']
const host = (ask: Ask): Pick<App, 'requestDisplayMode'> => ({ requestDisplayMode: ask })

describe('enterFullscreen', () => {
  it('is true only when the host answers that the view is fullscreen', async () => {
    expect(await enterFullscreen(host(() => Promise.resolve({ mode: 'fullscreen' })))).toBe(true)
  })

  it('is false when the host lists fullscreen but answers another mode (Claude iOS, December 2026)', async () => {
    expect(await enterFullscreen(host(() => Promise.resolve({ mode: 'inline' })))).toBe(false)
  })

  it('is false when the host refuses, so the tap edits in place rather than doing nothing', async () => {
    expect(await enterFullscreen(host(() => Promise.reject(new Error('not supported'))))).toBe(
      false
    )
  })

  it('asks with a timeout, so a host that never answers counts as a refusal', async () => {
    const asked: Array<unknown> = []
    await enterFullscreen(
      host((params, options) => {
        asked.push(params, options)
        return Promise.reject(new Error('Request timed out'))
      })
    )
    expect(asked).toEqual([{ mode: 'fullscreen' }, { timeout: FULLSCREEN_WAIT_MS }])
  })
})

describe('askFullscreenOnce', () => {
  const deferred = () => {
    let settle: (answer: { mode: 'inline' | 'fullscreen' }) => void = () => undefined
    const answer = new Promise<{ mode: 'inline' | 'fullscreen' }>((resolve) => {
      settle = resolve
    })
    return { answer, settle }
  }

  it('ignores a second tap while the first still waits, so the fallback runs once', async () => {
    const { answer, settle } = deferred()
    let asked = 0
    let refused = 0
    const app = host(() => {
      asked++
      return answer
    })

    askFullscreenOnce(app, () => refused++)
    askFullscreenOnce(app, () => refused++)
    settle({ mode: 'inline' })
    await answer
    await Promise.resolve()

    expect(asked).toBe(1)
    expect(refused).toBe(1)
  })

  it('does not run the fallback when the host enters fullscreen', async () => {
    let refused = 0
    const app = host(() => Promise.resolve({ mode: 'fullscreen' }))

    askFullscreenOnce(app, () => refused++)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(refused).toBe(0)
  })

  it('takes a new tap once the earlier one has been answered', async () => {
    let asked = 0
    const app = host(() => {
      asked++
      return Promise.resolve({ mode: 'inline' })
    })

    askFullscreenOnce(app, () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    askFullscreenOnce(app, () => undefined)

    expect(asked).toBe(2)
  })
})

describe('withoutFullscreen', () => {
  it('takes away the ⛶ and editing in fullscreen, and keeps the rest', () => {
    const claude: HostAbilities = {
      run: true,
      send: true,
      fullscreen: true,
      openLinks: true,
      context: true,
      editInFullscreen: true
    }
    expect(withoutFullscreen(claude)).toEqual({
      ...claude,
      fullscreen: false,
      editInFullscreen: false
    })
  })
})
