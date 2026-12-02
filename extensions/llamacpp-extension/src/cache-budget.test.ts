import { describe, it, expect } from 'vitest'
import { fitCacheBudget } from './cache-budget'

const GiB = 1024 ** 3

describe('fitCacheBudget', () => {
  it('keeps the setting when the disk has plenty of room', () => {
    expect(fitCacheBudget(8192, 500 * GiB)).toBe(8192)
  })

  it('caps the cache at a tenth of the free space', () => {
    expect(fitCacheBudget(8192, 20 * GiB)).toBe(2048)
  })

  it('turns the cache off on a nearly full disk', () => {
    expect(fitCacheBudget(8192, 2 * GiB)).toBe(0)
  })

  it('keeps the setting when free space is unknown, and 0 stays off', () => {
    expect(fitCacheBudget(8192, null)).toBe(8192)
    expect(fitCacheBudget(0, 500 * GiB)).toBe(0)
  })
})
