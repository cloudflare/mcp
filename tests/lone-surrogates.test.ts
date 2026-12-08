import { describe, expect, it } from 'vitest'
import { replaceLoneSurrogates, replaceLoneSurrogatesInText } from '../src/lone-surrogates'

const HIGH = '\uD83D'
const LOW = '\uDE00'
const EMOJI = HIGH + LOW // 😀

describe('replaceLoneSurrogatesInText', () => {
  it('replaces a lone high or low surrogate with U+FFFD', () => {
    expect(replaceLoneSurrogatesInText(`a${HIGH}b`)).toBe('a\uFFFDb')
    expect(replaceLoneSurrogatesInText(`a${LOW}b`)).toBe('a\uFFFDb')
    expect(replaceLoneSurrogatesInText(`end${HIGH}`)).toBe('end\uFFFD')
    expect(replaceLoneSurrogatesInText(`${LOW}${HIGH}`)).toBe('\uFFFD\uFFFD')
  })

  it('keeps whole surrogate pairs', () => {
    expect(replaceLoneSurrogatesInText(`smile ${EMOJI}`)).toBe(`smile ${EMOJI}`)
    expect(replaceLoneSurrogatesInText(`${EMOJI}${HIGH}`)).toBe(`${EMOJI}\uFFFD`)
  })

  it('writes JSON that strict parsers accept', () => {
    const json = JSON.stringify({ text: replaceLoneSurrogatesInText(`cut ${HIGH}`) })

    expect(json).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i)
    expect(JSON.parse(json)).toEqual({ text: 'cut \uFFFD' })
  })
})

describe('replaceLoneSurrogates', () => {
  it('repairs strings and keys at any depth', () => {
    const value = {
      content: [{ type: 'text', text: `cut ${HIGH}` }],
      structuredContent: { [`key${LOW}`]: [1, `x${HIGH}`] }
    }

    expect(replaceLoneSurrogates(value)).toEqual({
      content: [{ type: 'text', text: 'cut \uFFFD' }],
      structuredContent: { 'key\uFFFD': [1, 'x\uFFFD'] }
    })
  })

  it('returns a value without lone surrogates as it is', () => {
    const value = { content: [{ type: 'text', text: `fine ${EMOJI}` }], isError: false }

    expect(replaceLoneSurrogates(value)).toBe(value)
  })

  it('copies only the containers on the way to a repaired string', () => {
    const untouched = { type: 'text', text: 'fine' }
    const value = { content: [untouched, { type: 'text', text: HIGH }] }

    const repaired = replaceLoneSurrogates(value)

    expect(repaired).not.toBe(value)
    expect(repaired.content[0]).toBe(untouched)
    expect(value.content[1].text).toBe(HIGH)
  })

  it('keeps a __proto__ key as data', () => {
    const value: unknown = JSON.parse(`{"__proto__": "x\\ud83d"}`)

    expect(Object.keys(replaceLoneSurrogates(value) as object)).toEqual(['__proto__'])
    expect(replaceLoneSurrogates(value)).toHaveProperty('__proto__', 'x\uFFFD')
  })

  it('leaves non-JSON values alone', () => {
    const bytes = new Uint8Array([1, 2])

    expect(replaceLoneSurrogates(bytes)).toBe(bytes)
    expect(replaceLoneSurrogates(undefined)).toBeUndefined()
    expect(replaceLoneSurrogates(42)).toBe(42)
  })
})
