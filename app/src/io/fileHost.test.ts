// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeFileHost } from './fileHost'
import { LocusFileHost } from './locusFileHost'
import { WebFileHost } from './webFileHost'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('makeFileHost', () => {
  it('gives the Locus build the Locus host, with no browser picker to fall back to for models', () => {
    vi.stubEnv('VITE_HEW_LOCUS', '1')
    expect(makeFileHost()).toBeInstanceOf(LocusFileHost)
  })

  it('gives any other web build the browser host', () => {
    vi.stubEnv('VITE_HEW_LOCUS', '')
    expect(makeFileHost()).toBeInstanceOf(WebFileHost)
  })

  it("gives a surface working with the device's own files the browser host in every build", () => {
    vi.stubEnv('VITE_HEW_LOCUS', '1')
    expect(makeFileHost({ deviceFiles: true })).toBeInstanceOf(WebFileHost)
    vi.stubEnv('VITE_HEW_LOCUS', '')
    expect(makeFileHost({ deviceFiles: true })).toBeInstanceOf(WebFileHost)
  })

  it("downloads a bug report in the Locus build, as the Report a Bug dialog's export does", async () => {
    vi.stubEnv('VITE_HEW_LOCUS', '1')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:report')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const savedTo = await makeFileHost().exportBinary(new Uint8Array([80, 75]), 'hew-bug-report', {
      description: 'Bug report',
      ext: 'zip',
      mime: 'application/zip',
    })

    expect(savedTo).toBe('hew-bug-report.zip')
    expect(click).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
