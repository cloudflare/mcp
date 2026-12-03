import { describe, expect, it } from 'vitest'
import { isChatGptHost } from '../src/mcp-apps/app-shell/host-name'

describe('isChatGptHost', () => {
  it.each([
    ['chatgpt', undefined],
    ['openai-mcp', undefined],
    [undefined, 'ChatGPT/1.0'],
    ['Claude', 'ChatGPT/1.0']
  ])('is ChatGPT for host %s, user agent %s', (hostName, userAgent) => {
    expect(isChatGptHost(hostName, userAgent)).toBe(true)
  })

  it.each([
    ['Claude', 'Claude/1.0'],
    ['Cursor', undefined],
    [undefined, undefined]
  ])('is not ChatGPT for host %s, user agent %s', (hostName, userAgent) => {
    expect(isChatGptHost(hostName, userAgent)).toBe(false)
  })
})
