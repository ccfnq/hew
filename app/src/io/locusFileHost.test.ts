// @vitest-environment jsdom
/**
 * LocusFileHost against a stubbed `fetch`: the picker and the sign-in prompt
 * are injected doubles, and every Locus request is asserted by URL and body.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COPY_NAME_ATTEMPTS, LocusFileHost, copyName, type LocusPickResult } from './locusFileHost'
import { isLocusHandle, type LocusHandle } from './locusHandle'
import { WebFileHost } from './webFileHost'
import type { FileRef } from './fileHost'
import { NameTakenError, StaleSaveError, UnavailableError, WRITE_ATTEMPTS, WRITE_POLL_FAST_MS } from '../locus/api'

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function model(bytes: number[], revision: string): Response {
  return new Response(new Uint8Array(bytes), { status: 200, headers: { 'X-Revision': revision, 'X-Name': 'House.hew' } })
}

const handle: LocusHandle = { kind: 'locus', nodeId: 'n1', folderId: 'f1', parentId: 'p1', revision: 'r1' }
const ref: FileRef = { name: 'House.hew', format: 'hew', handle }

let fetchMock: ReturnType<typeof vi.fn>
let pick: ReturnType<typeof vi.fn<(opts: unknown) => Promise<LocusPickResult | null>>>
let requestSignIn: ReturnType<typeof vi.fn<() => Promise<boolean>>>
let host: LocusFileHost

/** The request `fetch` received for `url`, by its order among those to that URL. */
function requestTo(url: string, nth = 0): RequestInit {
  const calls = fetchMock.mock.calls.filter(([u]) => u === url) as Array<[string, RequestInit]>
  const call = calls[nth]
  if (call === undefined) throw new Error(`no request ${nth} to ${url}`)
  return call[1]
}

const urls = (): string[] => fetchMock.mock.calls.map(([u]) => u as string)

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  pick = vi.fn()
  requestSignIn = vi.fn()
  host = new LocusFileHost({ pick, requestSignIn })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('save', () => {
  it('uploads, writes over the node with the handle revision as base, and returns the new revision', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))

    const saved = await host.save(new Uint8Array([1, 2, 3]), ref)

    expect(urls()).toEqual(['/locus/api/uploads', '/locus/api/uploads/up1/0', '/locus/api/files/n1'])
    const write = requestTo('/locus/api/files/n1')
    expect(write.method).toBe('PUT')
    expect(JSON.parse(String(write.body))).toEqual({ upload: 'up1', base_revision: 'r1' })
    expect(saved).toEqual({ ...ref, handle: { ...handle, revision: 'r2' } })
    expect(pick).not.toHaveBeenCalled()
  })

  it('with no ref, asks where to save and creates the file there', async () => {
    pick.mockResolvedValueOnce({ folderId: 'f9', parentId: null, name: 'Shed.hew' })
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up2' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ id: 'n9', revision: 'r1' }, 201))

    const saved = await host.save(new Uint8Array([1]), null)

    expect(pick).toHaveBeenCalledWith({ mode: 'save', suggestedName: 'Untitled.hew' })
    const create = requestTo('/locus/api/folders/f9/files')
    expect(create.method).toBe('POST')
    expect(JSON.parse(String(create.body))).toEqual({ upload: 'up2', parent: null, name: 'Shed.hew' })
    expect(saved).toEqual({
      name: 'Shed.hew',
      format: 'hew',
      handle: { kind: 'locus', nodeId: 'n9', folderId: 'f9', parentId: null, revision: 'r1' },
    })
  })

  it('lets a stale save through unchanged', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        json({ error: 'stale', message: 'The file has moved on.', revision: 'r5', saved_by: 'Chloe Collins' }, 409),
      )

    const err = await host.save(new Uint8Array([1]), ref).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StaleSaveError)
    expect(err).toMatchObject({ revision: 'r5', savedBy: 'Chloe Collins' })
    expect(urls().filter((u) => u === '/locus/api/files/n1')).toHaveLength(1)
  })

  it('retries the write with the same upload while Locus is unavailable, without uploading again', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ error: 'unavailable', message: 'Drive is not answering.' }, 503))
      .mockResolvedValueOnce(json({ error: 'busy', message: 'Another save is in progress.' }, 409))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))

    const pending = host.save(new Uint8Array([1]), ref)
    await vi.runAllTimersAsync()
    const saved = await pending

    expect(urls().filter((u) => u === '/locus/api/uploads')).toHaveLength(1)
    const writes = [0, 1, 2].map((n) => JSON.parse(String(requestTo('/locus/api/files/n1', n).body)) as unknown)
    expect(writes).toEqual(Array(3).fill({ upload: 'up1', base_revision: 'r1' }))
    expect((saved?.handle as LocusHandle).revision).toBe('r2')
  })

  it('reports Locus unavailable after its bounded attempts', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementation(async () => json({ error: 'unavailable', message: 'Drive is not answering.' }, 503))

    const outcome = expect(host.save(new Uint8Array([1]), ref)).rejects.toBeInstanceOf(UnavailableError)
    await vi.runAllTimersAsync()
    await outcome
    expect(urls().filter((u) => u === '/locus/api/files/n1')).toHaveLength(WRITE_ATTEMPTS)
  })

  it('asks for a sign-in when the popup could not open, then carries on', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    requestSignIn.mockResolvedValueOnce(true)
    fetchMock
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))

    const saved = await host.save(new Uint8Array([1]), ref)

    expect(requestSignIn).toHaveBeenCalledOnce()
    expect(urls()).toEqual([
      '/locus/api/uploads',
      '/locus/api/uploads',
      '/locus/api/uploads/up1/0',
      '/locus/api/files/n1',
    ])
    expect((saved?.handle as LocusHandle).revision).toBe('r2')
  })

  it('ends as a cancel when the person declines to sign in', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    requestSignIn.mockResolvedValueOnce(false)
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401))

    expect(await host.save(new Uint8Array([1]), ref)).toBeNull()
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

function located(bytes: number[], revision: string, name: string, folder: string, parent: string): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'X-Revision': revision, 'X-Name': name, 'X-Folder': folder, 'X-Parent': parent },
  })
}

describe('openNode', () => {
  it('reads a file by id and binds it where Locus says it sits', async () => {
    fetchMock.mockResolvedValueOnce(located([7], 'r3', 'House.hew', 'f1', 'p1'))
    const opened = await host.openNode('n1')
    expect(pick).not.toHaveBeenCalled()
    expect(urls()).toEqual(['/locus/api/files/n1'])
    expect(opened).toEqual({ kind: 'hew', name: 'House.hew', bytes: new Uint8Array([7]), handle: { ...handle, revision: 'r3' } })
  })

  it('decodes a percent-encoded non-ASCII name', async () => {
    fetchMock.mockResolvedValueOnce(located([7], 'r3', 'Smith%20%E2%80%93%20Deck%E2%80%AF2.skp', 'f1', 'p1'))
    expect(await host.openNode('n1')).toMatchObject({ name: 'Smith – Deck 2.skp' })
  })

  it('keeps a name that is not valid percent-encoding as sent', async () => {
    fetchMock.mockResolvedValueOnce(located([7], 'r3', '100%.hew', 'f1', 'p1'))
    expect(await host.openNode('n1')).toMatchObject({ name: '100%.hew' })
  })

  it('binds a .skp at the folder top, with no parent', async () => {
    fetchMock.mockResolvedValueOnce(located([1], 'r1', 'Deck.skp', 'f1', ''))
    expect(await host.openNode('n2')).toMatchObject({
      kind: 'skp',
      name: 'Deck.skp',
      handle: { kind: 'locus', nodeId: 'n2', folderId: 'f1', parentId: null, revision: 'r1' },
    })
  })

  it('refuses an answer that does not say where the file sits', async () => {
    fetchMock.mockResolvedValueOnce(model([1], 'r1'))
    await expect(host.openNode('n1')).rejects.toThrow(/folder/)
  })

  it('asks for a sign-in and reads again; declining is a cancel', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    requestSignIn.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    fetchMock
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockResolvedValueOnce(located([7], 'r3', 'House.hew', 'f1', 'p1'))
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
    expect(await host.openNode('n1')).toMatchObject({ kind: 'hew' })
    expect(await host.openNode('n1')).toBeNull()
  })
})

describe('startIn', () => {
  const created = () =>
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ id: 'n5', revision: 'r1' }, 201))

  it('the next Save of an untitled document is asked for at that folder level', async () => {
    host.startIn({ folderId: 'f9', parentId: null })
    pick.mockResolvedValueOnce({ folderId: 'f9', parentId: null, name: 'Shed.hew' })
    created()
    const saved = await host.save(new Uint8Array([1]), null)
    expect(pick).toHaveBeenCalledWith({ mode: 'save', suggestedName: 'Untitled.hew', at: { folderId: 'f9', parentId: null } })
    expect(saved?.handle).toEqual({ kind: 'locus', nodeId: 'n5', folderId: 'f9', parentId: null, revision: 'r1' })

    // Once saved there, Save As picks anywhere again.
    pick.mockResolvedValueOnce(null)
    await host.saveAs(new Uint8Array([1]), 'Shed.hew')
    expect(pick).toHaveBeenLastCalledWith({ mode: 'save', suggestedName: 'Shed.hew' })
  })

  it('a cancelled Save keeps it for the next one', async () => {
    host.startIn({ folderId: 'f9', parentId: 'p9' })
    pick.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    await host.save(new Uint8Array([1]), null)
    await host.save(new Uint8Array([1]), null)
    expect(pick).toHaveBeenLastCalledWith({ mode: 'save', suggestedName: 'Untitled.hew', at: { folderId: 'f9', parentId: 'p9' } })
  })

  it('an open drops it', async () => {
    host.startIn({ folderId: 'f9', parentId: 'p9' })
    fetchMock.mockResolvedValueOnce(located([7], 'r3', 'House.hew', 'f1', 'p1'))
    await host.openNode('n1')
    pick.mockResolvedValueOnce(null)
    await host.save(new Uint8Array([1]), null)
    expect(pick).toHaveBeenLastCalledWith({ mode: 'save', suggestedName: 'Untitled.hew' })
  })
})

describe('save on a SketchUp file', () => {
  const skpHandle: LocusHandle = { kind: 'locus', nodeId: 'n1', folderId: 'f1', parentId: 'p1', revision: 'r1' }
  const skpRef: FileRef = { name: 'House.skp', format: 'skp2026', handle: skpHandle }

  it('writes .hew for a SketchUp file in Locus', () => {
    expect(host.saveFormat(skpRef)).toBe('hew')
    expect(host.saveFormat(ref)).toBe('hew')
    expect(host.saveFormat({ name: 'House.skp', format: 'skp2026', handle: null })).toBe('skp2026')
  })

  it('creates <name>.hew in the same folder and leaves the .skp untouched', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ id: 'n2', revision: 'h1' }, 201))

    const saved = await host.save(new Uint8Array([1]), skpRef)

    expect(urls()).toEqual(['/locus/api/uploads', '/locus/api/uploads/up1/0', '/locus/api/folders/f1/files'])
    const create = requestTo('/locus/api/folders/f1/files')
    expect(create.method).toBe('POST')
    expect(JSON.parse(String(create.body))).toEqual({ upload: 'up1', parent: 'p1', name: 'House.hew' })
    expect(saved).toEqual({
      name: 'House.hew',
      format: 'hew',
      handle: { kind: 'locus', nodeId: 'n2', folderId: 'f1', parentId: 'p1', revision: 'h1' },
    })
  })

  it('never writes over a .hew already beside the .skp: it is someone\'s save, refused as stale', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ error: 'name_taken', message: 'That name is taken.' }, 409))
      .mockResolvedValueOnce(
        json(
          [
            { id: 'n1', name: 'House.skp', is_folder: false, modified_at: null },
            // Locus compares names case-insensitively.
            { id: 'n3', name: 'house.HEW', is_folder: false, modified_at: null },
          ],
          200,
        ),
      )
      .mockResolvedValueOnce(
        json({ revisions: [{ id: 'h5', modified_at: '2026-12-02T03:15:00+10:00', saved_by: 'Chloe Collins' }] }, 200),
      )

    const err = await host.save(new Uint8Array([1]), skpRef).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(StaleSaveError)
    expect(err).toMatchObject({
      revision: 'h5',
      savedBy: 'Chloe Collins',
      savedAt: '2026-12-02T03:15:00+10:00',
      openUrl: '#open=n3',
    })
    expect(urls()).toEqual([
      '/locus/api/uploads',
      '/locus/api/uploads/up1/0',
      '/locus/api/folders/f1/files',
      '/locus/api/folders/f1/nodes?parent=p1',
      '/locus/api/files/n3/revisions',
    ])
    // Their copy is the one Save mine as a copy writes beside.
    expect(copyName(skpRef.name, 'hew', 1)).toBe('House (copy).hew')
  })

  it('refuses as stale, with nothing to open, when the listing does not show the taken name', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ error: 'name_taken', message: 'That name is taken.' }, 409))
      .mockResolvedValueOnce(json([{ id: 'n1', name: 'House.skp', is_folder: false, modified_at: null }], 200))

    const err = await host.save(new Uint8Array([1]), skpRef).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(StaleSaveError)
    expect(err).toMatchObject({ savedBy: null, savedAt: null, openUrl: null })
  })
})

describe('saveCopy', () => {
  it('creates <name> (copy) in the same folder, then (copy 2) while the name is taken', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ error: 'name_taken', message: 'That name is taken.' }, 409))
      .mockResolvedValueOnce(json({ id: 'n7', revision: 'c1' }, 201))

    const saved = await host.saveCopy(new Uint8Array([1]), ref, 'hew')

    const names = [0, 1].map((n) => (JSON.parse(String(requestTo('/locus/api/folders/f1/files', n).body)) as { name: string }).name)
    expect(names).toEqual(['House (copy).hew', 'House (copy 2).hew'])
    expect(urls().filter((u) => u === '/locus/api/uploads')).toHaveLength(1)
    expect(saved).toEqual({
      name: 'House (copy 2).hew',
      format: 'hew',
      handle: { kind: 'locus', nodeId: 'n7', folderId: 'f1', parentId: 'p1', revision: 'c1' },
    })
  })

  it(`gives up after ${COPY_NAME_ATTEMPTS} taken names`, async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementation(async () => json({ error: 'name_taken', message: 'That name is taken.' }, 409))

    await expect(host.saveCopy(new Uint8Array([1]), ref, 'hew')).rejects.toBeInstanceOf(NameTakenError)
    expect(urls().filter((u) => u === '/locus/api/folders/f1/files')).toHaveLength(COPY_NAME_ATTEMPTS)
    expect(copyName('House.hew', 'hew', COPY_NAME_ATTEMPTS)).toBe(`House (copy ${COPY_NAME_ATTEMPTS}).hew`)
  })
})

describe('open', () => {
  it('reads the picked file and binds it at the revision its bytes are', async () => {
    pick.mockResolvedValueOnce({ folderId: 'f1', parentId: 'p1', nodeId: 'n1', name: 'House.hew' })
    fetchMock.mockResolvedValueOnce(model([7, 8], 'r3'))

    const opened = await host.openAny()

    expect(pick).toHaveBeenCalledWith({ mode: 'open' })
    expect(urls()).toEqual(['/locus/api/files/n1'])
    expect(opened).toEqual({ kind: 'hew', name: 'House.hew', bytes: new Uint8Array([7, 8]), handle: { ...handle, revision: 'r3' } })
  })

  it('binds a picked .skp as the document file, and imports other formats unbound', async () => {
    pick
      .mockResolvedValueOnce({ folderId: 'f1', parentId: null, nodeId: 'n2', name: 'Deck.skp' })
      .mockResolvedValueOnce({ folderId: 'f1', parentId: null, nodeId: 'n3', name: 'Part.stl' })
    fetchMock.mockResolvedValueOnce(model([1], 'r1')).mockResolvedValueOnce(model([2], 'r1'))

    const skp = await host.openAny()
    expect(skp).toMatchObject({ kind: 'skp', name: 'Deck.skp', handle: { kind: 'locus', nodeId: 'n2' } })
    const stl = await host.openAny()
    expect(stl).toEqual({ kind: 'stl', name: 'Part.stl', bytes: new Uint8Array([2]) })
  })

  it('is a cancel when the picker is closed', async () => {
    pick.mockResolvedValueOnce(null)
    expect(await host.openAny()).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('reread', () => {
  it('reads the bound file again and moves the ref to the revision read', async () => {
    fetchMock.mockResolvedValueOnce(model([9], 'r4'))
    const again = await host.reread(ref)
    expect(urls()).toEqual(['/locus/api/files/n1'])
    expect(again).toEqual({ ref: { ...ref, handle: { ...handle, revision: 'r4' } }, bytes: new Uint8Array([9]) })
  })
})

describe('files that are not models', () => {
  it('exports to the browser download or save picker, never to Locus', async () => {
    const exportBinary = vi.spyOn(WebFileHost.prototype, 'exportBinary').mockResolvedValue('Plan.svg')
    const bytes = new Uint8Array([60, 115])
    const type = { description: 'SVG line drawing', ext: 'svg', mime: 'image/svg+xml' }

    expect(await host.exportBinary(bytes, 'Plan', type)).toBe('Plan.svg')
    expect(exportBinary).toHaveBeenCalledWith(bytes, 'Plan', type)
    expect(pick).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('imports a picture from the browser file picker', async () => {
    const picture = { name: 'site.jpg', bytes: new Uint8Array([255, 216]) }
    vi.spyOn(WebFileHost.prototype, 'openImage').mockResolvedValue(picture)

    expect(await host.openImage()).toEqual(picture)
    expect(pick).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('isLocusHandle', () => {
  it('knows a Locus handle from a desktop path or a web file handle', () => {
    expect(isLocusHandle(handle)).toBe(true)
    expect(isLocusHandle('/Users/me/House.hew')).toBe(false)
    expect(isLocusHandle(null)).toBe(false)
    expect(isLocusHandle({ getFile: () => null })).toBe(false)
  })
})

describe('writes Locus queues', () => {
  const queued = (): Response =>
    new Response(JSON.stringify({ write: 'w1', state: 'queued' }), {
      status: 202,
      headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
    })

  it('a save sends the preference, polls to the outcome and stores the revision', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(json({ write: 'w1', state: 'queued' }, 200))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))

    const saving = host.save(new Uint8Array([1]), ref)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 2)
    const saved = await saving

    expect(new Headers(requestTo('/locus/api/files/n1').headers).get('Prefer')).toBe('respond-async')
    expect(urls().slice(-3)).toEqual(['/locus/api/files/n1', '/locus/api/writes/w1', '/locus/api/writes/w1'])
    expect(saved).toEqual({ ...ref, handle: { ...handle, revision: 'r2' } })
  })

  it('a stale refusal from the poll reaches the caller as a StaleSaveError', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(json({ error: 'stale', message: 'moved on', revision: 'r5', saved_by: 'Chloe Collins' }, 409))

    const outcome = expect(host.save(new Uint8Array([1]), ref)).rejects.toMatchObject({ revision: 'r5', savedBy: 'Chloe Collins' })
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
    await outcome
  })

  it('a 401 on the poll signs in and polls again, never sending the save again', async () => {
    vi.useFakeTimers()
    vi.spyOn(window, 'open').mockReturnValue(null) // the popup is blocked: the host asks the person
    requestSignIn.mockResolvedValue(true)
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up1' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))

    const saving = host.save(new Uint8Array([1]), ref)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 3)
    const saved = await saving

    expect(requestSignIn).toHaveBeenCalledOnce()
    expect(urls().filter((u) => u === '/locus/api/files/n1')).toHaveLength(1)
    expect(saved?.handle).toEqual({ ...handle, revision: 'r2' })
  })

  it('Save As creates the file from the polled 201 answer', async () => {
    vi.useFakeTimers()
    pick.mockResolvedValueOnce({ folderId: 'f9', parentId: null, name: 'Shed.hew' })
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up2' }, 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(json({ id: 'n9', revision: 'r1' }, 201))

    const saving = host.saveAs(new Uint8Array([1]), 'Shed.hew')
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
    const saved = await saving

    expect(new Headers(requestTo('/locus/api/folders/f9/files').headers).get('Prefer')).toBe('respond-async')
    expect(saved?.handle).toEqual({ kind: 'locus', nodeId: 'n9', folderId: 'f9', parentId: null, revision: 'r1' })
  })
})
