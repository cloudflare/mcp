import { describe, expect, it } from 'vitest'
import { bufferedWithin } from '../src/tools/response-body'

describe('bufferedWithin', () => {
  it('keeps a small write answer whole, with its status and headers', async () => {
    // Arrange: an alerting policy create, as #421's view writes it.
    const body = JSON.stringify({ success: true, errors: [], messages: [], result: { id: 'p1' } })
    const response = new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })

    // Act
    const read = await bufferedWithin(response, 1024 * 1024)

    // Assert
    expect(read?.status).toBe(200)
    expect(read?.headers.get('content-type')).toBe('application/json')
    expect(await read?.text()).toBe(body)
  })

  it('keeps a 204 delete as a 204 with no body', async () => {
    const read = await bufferedWithin(new Response(null, { status: 204 }), 1024 * 1024)
    expect(read?.status).toBe(204)
    expect(await read?.text()).toBe('')
  })

  it('stops at the cap, also when the length is declared up front', async () => {
    const big = 'x'.repeat(2048)
    expect(await bufferedWithin(new Response(big), 1024)).toBeUndefined()
    expect(
      await bufferedWithin(new Response(big, { headers: { 'content-length': '2048' } }), 1024)
    ).toBeUndefined()
  })
})
