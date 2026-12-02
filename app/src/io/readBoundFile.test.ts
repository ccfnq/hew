import { describe, expect, it, vi } from 'vitest'
import { readBoundFile } from './readBoundFile'
import type { FileHost, FileRef } from './fileHost'

const locus = { kind: 'locus', nodeId: 'n1', folderId: 'f1', parentId: null, revision: 'r1' }

describe('readBoundFile', () => {
  it('reads a Locus file through the host and binds the document to the revision read', async () => {
    const ref: FileRef = { name: 'House.hew', format: 'hew', handle: locus }
    const moved: FileRef = { ...ref, handle: { ...locus, revision: 'r2' } }
    const reread = vi.fn(async () => ({ ref: moved, bytes: new Uint8Array([1]) }))

    const read = await readBoundFile({ reread } as unknown as FileHost, ref)

    expect(reread).toHaveBeenCalledWith(ref)
    expect(read).toEqual({ ref: moved, bytes: new Uint8Array([1]) })
  })

  it('is a cancel when the Locus read is cancelled', async () => {
    const ref: FileRef = { name: 'House.hew', format: 'hew', handle: locus }
    const host = { reread: vi.fn(async () => null) } as unknown as FileHost
    expect(await readBoundFile(host, ref)).toBeNull()
  })

  it('refuses a Locus file on a host that cannot read one', async () => {
    const ref: FileRef = { name: 'House.hew', format: 'hew', handle: locus }
    await expect(readBoundFile({} as FileHost, ref)).rejects.toThrow(/Locus/)
  })

  it('reads a web file handle directly and keeps the ref', async () => {
    const file = { arrayBuffer: async () => new Uint8Array([4, 5]).buffer }
    const ref: FileRef = { name: 'a.hew', format: 'hew', handle: { getFile: async () => file } }
    expect(await readBoundFile({} as FileHost, ref)).toEqual({ ref, bytes: new Uint8Array([4, 5]) })
  })
})
