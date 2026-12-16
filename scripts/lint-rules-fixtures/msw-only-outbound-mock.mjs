// Each line marked `expect:` must be reported by that rule, and no other line may be.
import { vi } from 'vitest'

const fn = 'mock'
vi.mock('../../src/utils/fetch-retry') // expect: msw-only-outbound-mock
vi.doMock('../src/utils/fetch-retry.ts') // expect: msw-only-outbound-mock
vi.spyOn(globalThis, 'fetch') // expect: msw-only-outbound-mock
vi.stubGlobal('fetch', () => null) // expect: msw-only-outbound-mock
vi['stubGlobal']('fetch', () => null) // expect: msw-only-outbound-mock
globalThis.fetch = () => null // expect: msw-only-outbound-mock
window['fetch'] = () => null // expect: msw-only-outbound-mock

vi.mock('../src/other')
vi.spyOn(console, 'log')
vi.stubGlobal('crypto', {})
vi[fn]('../src/utils/fetch-retry')
const local = { fetch: null }
local.fetch = () => null
