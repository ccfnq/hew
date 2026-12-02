import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeFileHost } from './fileHost'
import { LocusFileHost } from './locusFileHost'
import { WebFileHost } from './webFileHost'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('makeFileHost', () => {
  it('gives the Locus build the Locus host, with no browser picker to fall back to', () => {
    vi.stubEnv('VITE_HEW_LOCUS', '1')
    expect(makeFileHost()).toBeInstanceOf(LocusFileHost)
  })

  it('gives any other web build the browser host', () => {
    vi.stubEnv('VITE_HEW_LOCUS', '')
    expect(makeFileHost()).toBeInstanceOf(WebFileHost)
  })
})
