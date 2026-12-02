// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeWebFacade } from './libraryStore'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('makeWebFacade', () => {
  it('gives the Locus build the Collins Library, with no browser storage behind it', async () => {
    vi.stubEnv('VITE_HEW_LOCUS', '1')
    const store = makeWebFacade()
    expect(store.available()).toBe(true)
    expect(store.webStorage).toBeUndefined()
    expect(store.capabilities()).toEqual({ canReveal: false, canChooseFolder: false, canDownload: true })
    expect(await store.folderInfo()).toEqual({ path: 'Collins Library' })
  })

  it("gives any other web build the browser's own Library", () => {
    vi.stubEnv('VITE_HEW_LOCUS', '')
    vi.stubGlobal('navigator', { ...navigator, storage: { getDirectory: () => Promise.reject(new Error('unused')) } })
    const store = makeWebFacade()
    expect(store.available()).toBe(true)
    expect(store.webStorage).toBeTypeOf('function')
  })
})
