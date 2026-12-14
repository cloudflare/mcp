import { describe, expect, it } from 'vitest'
import type { App } from '@modelcontextprotocol/ext-apps'
import { FULLSCREEN_WAIT_MS, enterFullscreen, withoutFullscreen } from '../src/d1-studio/app/run'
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
