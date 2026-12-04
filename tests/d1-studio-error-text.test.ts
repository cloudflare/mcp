import { describe, expect, it } from 'vitest'
import { HOST_FAILED, errorSentence } from '../src/d1-studio/app/error-text'

const apiError = (status: number, body?: unknown, ...more: string[]) =>
  [
    `Cloudflare API error: GET /accounts/a/d1/database/x returned HTTP ${status}.`,
    ...(body === undefined ? [] : [JSON.stringify(body, null, 2)]),
    ...more
  ].join('\n\n')

describe('errorSentence', () => {
  it('says Cloudflare’s message, not the request or its JSON, and no retry for a 404', () => {
    const said = errorSentence(
      apiError(404, {
        success: false,
        errors: [{ code: 7404, message: 'The database x could not be found' }],
        messages: [],
        result: null
      })
    )
    expect(said).toEqual({ text: 'The database x could not be found.', lasting: true })
  })

  it('adds what a refused credential means, and leaves out the hint written for the model', () => {
    const said = errorSentence(
      apiError(
        403,
        { errors: [{ code: 10000, message: 'Authentication error' }] },
        'This connection lacks D1 Read; ask for it with …'
      )
    )
    expect(said.text).toBe('Authentication error. This sign-in isn’t allowed to do that.')
    expect(said.lasting).toBe(true)
  })

  it('offers another try for a server error or a rate limit', () => {
    expect(errorSentence(apiError(500))).toEqual({
      text: 'Cloudflare couldn’t answer (HTTP 500).',
      lasting: false
    })
    expect(errorSentence(apiError(429)).lasting).toBe(false)
  })

  it('says a view read past the 1 MB cap as the server wrote it', () => {
    const text =
      'The response was larger than 1 MB, the most an App reads. Ask for fewer rows or columns (a LIMIT).'
    expect(errorSentence(text).text).toBe(text)
  })

  it('turns the tool’s refusals into the user’s words', () => {
    expect(
      errorSentence(
        'sql is not a read (DELETE). d1_studio only runs reads; use d1_query for writes, after the user agrees.'
      )
    ).toEqual({ text: 'D1 Studio only runs reads, and this is a DELETE.', lasting: true })
    expect(
      errorSentence(
        'sql has more than one statement. d1_studio runs one read per query; pass earlier reads as steps.'
      )
    ).toEqual({ text: 'D1 Studio runs one statement at a time.', lasting: true })
    expect(errorSentence('No account selected: this token has access to 3 accounts.').lasting).toBe(
      true
    )
  })

  it('never shows a host’s exception text', () => {
    expect(errorSentence('Error: host failed the call (fault)')).toEqual({
      text: HOST_FAILED,
      lasting: false
    })
    expect(errorSentence('McpError: MCP error -32603: Internal error').text).toBe(HOST_FAILED)
  })
})
