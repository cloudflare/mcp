import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import {
  handleTestReceiver,
  recordPreviewAttempt,
  testReceiverEnabled
} from '../src/events/test-receiver'

it('keeps retry evidence separate from signed deliveries on the preview', async () => {
  expect(testReceiverEnabled('https://mcp.cloudflare.com/mcp')).toBe(false)
  expect(testReceiverEnabled('https://pr-558.mcp.cloudflare.com/mcp')).toBe(true)
  const id = 'sub_' + 'a'.repeat(64)
  const url = 'https://pr-558.mcp.cloudflare.com/events/test-receiver?subscription=' + id
  await recordPreviewAttempt(env.OAUTH_KV, id, 'destination_check')
  await recordPreviewAttempt(env.OAUTH_KV, id, 'record_pending')
  await recordPreviewAttempt(env.OAUTH_KV, id, 'delivered')
  const attempts = await handleTestReceiver(new Request(url + '&attempts'), env.OAUTH_KV)
  expect(await attempts.json()).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^\d+:destination_check$/),
      expect.stringMatching(/^\d+:record_pending$/),
      expect.stringMatching(/^\d+:delivered$/)
    ])
  )
  const messages = await handleTestReceiver(new Request(url), env.OAUTH_KV)
  expect(await messages.json()).toEqual({ deliveries: [] })
})
