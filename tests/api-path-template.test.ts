import { describe, expect, it } from 'vitest'
import {
  fillPathParams,
  isPathParam,
  pathPrefixes,
  pathSegments,
  productAfterScope,
  trimTrailingSlashes,
  withoutPathParams
} from '../src/api-path-template'

describe('isPathParam', () => {
  it('accepts a whole {param} segment only', () => {
    expect(isPathParam('{zone_id}')).toBe(true)
    expect(isPathParam('{}')).toBe(false)
    expect(isPathParam('zones')).toBe(false)
    expect(isPathParam('x{zone_id}')).toBe(false)
    expect(isPathParam('{zone_id}x')).toBe(false)
  })
})

describe('withoutPathParams', () => {
  it('cuts every {param} out', () => {
    expect(withoutPathParams('/zones/{zone_id}/dns_records/{record_id}')).toBe(
      '/zones//dns_records/'
    )
  })
})

describe('fillPathParams', () => {
  it('replaces each {param} with its value', () => {
    expect(fillPathParams('/zones/{zone_id}/dns_records/{record_id}', (name) => `<${name}>`)).toBe(
      '/zones/<zone_id>/dns_records/<record_id>'
    )
  })
})

describe('trimTrailingSlashes and pathSegments', () => {
  it('ignore trailing slashes', () => {
    expect(trimTrailingSlashes('/zones/abc//')).toBe('/zones/abc')
    expect(pathSegments('/zones/abc/')).toEqual(['', 'zones', 'abc'])
    expect(pathSegments('/zones/abc')).toEqual(['', 'zones', 'abc'])
  })
})

describe('pathPrefixes', () => {
  it('lists the path and each shorter one, longest first', () => {
    expect(pathPrefixes(pathSegments('/r2/buckets/b/objects/a/b'))).toEqual([
      '/r2/buckets/b/objects/a/b',
      '/r2/buckets/b/objects/a',
      '/r2/buckets/b/objects',
      '/r2/buckets/b',
      '/r2/buckets',
      '/r2'
    ])
  })

  it('has none for the root', () => {
    expect(pathPrefixes([''])).toEqual([])
  })
})

describe('productAfterScope', () => {
  it('names the segment after an account or zone', () => {
    expect(productAfterScope('/accounts/{account_id}/workers/scripts')).toBe('workers')
    expect(productAfterScope('/zones/{zone_id}/dns_records')).toBe('dns_records')
  })

  it('prefers the account route when both are present', () => {
    expect(productAfterScope('/zones/{zone_id}/a/accounts/{account_id}/b')).toBe('b')
  })

  it('has none without a scope, a {param} or a next segment', () => {
    expect(productAfterScope('/user/tokens')).toBeUndefined()
    expect(productAfterScope('/accounts/abc/workers')).toBeUndefined()
    expect(productAfterScope('/accounts/{account_id}')).toBeUndefined()
    expect(productAfterScope('/accounts/{account_id}/')).toBeUndefined()
  })
})
