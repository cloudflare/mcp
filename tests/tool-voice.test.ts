import { describe, expect, it } from 'vitest'
import { docsToolDescription } from '../src/tools/docs-search'

// ChatGPT's permission prompt flags a call as a "Suspicious Instruction" when the connector's text
// tells the model how to decide, what to confirm or leave out, or how to word its reply (C-26). These
// texts state what each tool does instead, and keep the facts agents rely on.
const ADDRESSES_THE_MODEL = [
  /\bshould be used\b/i,
  /\bmust\b/i,
  /\bdo not\b|\bdon't\b/i,
  /\bnever\b/i,
  /\balways\b/i,
  /\bmake sure\b/i,
  /\bif you are an agent\b/i,
  /\btell the user\b/i,
  /\blook here\b/i,
  /\bonly when\b/i
]

describe('docs description', () => {
  it.each([
    ['what it searches', 'Searches the Cloudflare documentation'],
    ['what it returns', 'returns the chunks most similar to the query'],
    ['the developer platform', 'Workers, Pages, R2, Images, Stream, D1, Durable Objects, KV'],
    ['Zero Trust', 'Zero Trust, Access, Tunnel, Gateway'],
    ['account and billing', 'Account and Billing']
  ])('keeps %s', (_fact, text) => {
    expect(docsToolDescription).toContain(text)
  })

  it.each(ADDRESSES_THE_MODEL)('does not address the model: %s', (pattern) => {
    expect(docsToolDescription).not.toMatch(pattern)
  })
})
