// @vitest-environment jsdom
/**
 * The Collins Library in Locus: the listing and the revision-keyed item
 * cache, writes against the revision last seen, Locus's refusals as the
 * sentence shown, thumbnails, and the polled change notice. `fetch` is a
 * stand-in for `locusFetch` that answers by method and path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ForbiddenError, LocusRequestError, StaleSaveError } from '../locus/api'
import type { LibraryCache } from './locusLibraryStore'
import { LibraryRefusedError, POLL_MS, itemPath, makeLocusLibraryStore } from './locusLibraryStore'

function memoryCache(): LibraryCache & { items: Map<string, Uint8Array> } {
  const items = new Map<string, Uint8Array>()
  const thumbs = new Map<string, Uint8Array>()
  return {
    items,
    getItem: async (k) => items.get(k) ?? null,
    putItem: async (k, b) => void items.set(k, b),
    itemKeys: async () => [...items.keys()],
    deleteItem: async (k) => void items.delete(k),
    getThumbnail: async (k) => thumbs.get(k) ?? null,
    putThumbnail: async (k, b) => void thumbs.set(k, b),
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

type Handler = (path: string, init: RequestInit) => Response | Promise<Response>

function harness(routes: Record<string, Handler>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const fetch = vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    calls.push({ method, path, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
    const handler = routes[`${method} ${path}`] ?? routes[`${method} ${path.replace(/\?.*$/, '')}`]
    if (!handler) throw new LocusRequestError(404, `no route ${method} ${path}`)
    return handler(path, init)
  })
  const cache = memoryCache()
  const upload = vi.fn(async () => 'upload-1')
  const store = makeLocusLibraryStore({
    fetch: fetch as never,
    upload: upload as never,
    cache,
    browser: async () => {
      throw new Error('sources are not used here')
    },
  })
  return { store, calls, cache, upload }
}

const bytesOf = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(s))
const item = (rev: string): Response =>
  new Response(bytesOf(`bytes ${rev}`), { status: 200, headers: { 'X-Revision': rev } })

describe('LocusLibraryStore', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens the Library a second time with one listing and no downloads', async () => {
    const { store, calls } = harness({
      'GET /library': () =>
        json([
          { file_name: 'Chair.hew', size: 9, mtime_ms: 1, revision: 'r1' },
          { file_name: 'Components/Leg.hew', size: 9, mtime_ms: 1, revision: 'r2' },
        ]),
      'GET /library/Chair.hew': () => item('r1'),
      'GET /library/Components/Leg.hew': () => item('r2'),
    })
    for (const f of await store.list()) await store.read(f.fileName)
    calls.length = 0

    const again = await store.list()
    for (const f of again) expect(new TextDecoder().decode(await store.read(f.fileName))).toMatch(/^bytes r/)

    expect(calls).toEqual([{ method: 'GET', path: '/library', body: undefined }])
  })

  it('downloads again only the item whose revision changed, and drops the old revision', async () => {
    let chair = 'r1'
    const { store, calls, cache } = harness({
      'GET /library': () =>
        json([
          { file_name: 'Chair.hew', size: 9, mtime_ms: 1, revision: chair },
          { file_name: 'Table.hew', size: 9, mtime_ms: 1, revision: 't1' },
        ]),
      'GET /library/Chair.hew': () => item(chair),
      'GET /library/Table.hew': () => item('t1'),
    })
    for (const f of await store.list()) await store.read(f.fileName)
    chair = 'r2'
    calls.length = 0

    for (const f of await store.list()) await store.read(f.fileName)

    expect(calls.map((c) => c.path)).toEqual(['/library', '/library/Chair.hew'])
    expect([...cache.items.keys()].sort()).toEqual(['Chair.hew@r2', 'Table.hew@t1'])
  })

  it('creates an unseen item with no base revision, and updates a seen one from its revision', async () => {
    const { store, calls } = harness({
      'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
      'PUT /library/Materials/Oak.hew': () => json({ file_name: 'Materials/Oak.hew', size: 1, mtime_ms: 2, revision: 'o1' }, 201),
      'PUT /library/Chair.hew': () => json({ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r2' }),
    })
    await store.list()

    await store.write('Materials/Oak.hew', bytesOf('oak'))
    await store.write('Chair.hew', bytesOf('chair'))
    await store.write('Chair.hew', bytesOf('chair again'))

    const puts = calls.filter((c) => c.method === 'PUT')
    expect(puts.map((c) => [c.path, c.body])).toEqual([
      ['/library/Materials/Oak.hew', { upload: 'upload-1' }],
      ['/library/Chair.hew', { upload: 'upload-1', base_revision: 'r1' }],
      ['/library/Chair.hew', { upload: 'upload-1', base_revision: 'r2' }],
    ])
  })

  it('refuses a stale write, naming who saved since', async () => {
    const { store } = harness({
      'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
      'PUT /library/Chair.hew': () => {
        throw new StaleSaveError('stale', 'r9', null, 'Pelham Collins', null)
      },
    })
    await store.list()

    const err = await store.write('Chair.hew', bytesOf('x')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LibraryRefusedError)
    expect((err as Error).message).toBe('Pelham Collins changed this item since you opened the Library.')
  })

  it("passes Locus's sentence through for someone without the Library permission", async () => {
    const sentence = 'The Collins Library is read-only to you: changing it needs the Library permission.'
    const { store } = harness({
      'PUT /library/Chair.hew': () => {
        throw new ForbiddenError(sentence)
      },
    })

    const err = await store.write('Chair.hew', bytesOf('x')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LibraryRefusedError)
    expect((err as Error).message).toBe(sentence)
  })

  it('keeps the revision an editor opened at, so a newer one seen meanwhile is not written over', async () => {
    let rev = 'r1'
    const { store, calls } = harness({
      'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: rev }]),
      'GET /library/Chair.hew': () => item(rev),
      'PUT /library/Chair.hew': () => json({ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r3' }),
    })
    await store.list()
    await store.read('Chair.hew')
    await store.registerEdit!('Chair.hew')
    rev = 'r2'
    await store.list()

    await store.write('Chair.hew', bytesOf('x'))
    await store.write('Chair.hew', bytesOf('y'))

    expect(calls.filter((c) => c.method === 'PUT').map((c) => (c.body as { base_revision: string }).base_revision)).toEqual([
      'r1',
      'r3',
    ])
  })

  it('removes an item, and an item already gone is removed', async () => {
    const { store, calls } = harness({
      'DELETE /library/Components/Leg.hew': () => new Response(null, { status: 204 }),
    })
    await store.remove('Components/Leg.hew')
    await expect(store.remove('Gone.hew')).resolves.toBeUndefined()
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/library/Components/Leg.hew', '/library/Gone.hew'])
  })

  it('writes a thumbnail to Locus and reads it back from the cache', async () => {
    const hash = 'a'.repeat(64)
    const { store, calls } = harness({
      [`PUT /library/thumbnails/${hash}`]: () => new Response(null, { status: 204 }),
    })
    const png = new Uint8Array([137, 80, 78, 71])

    await store.writeThumbnail(hash, png)
    expect(await store.readThumbnail(hash)).toEqual(png)
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT /library/thumbnails/${hash}`])
  })

  it('reads a thumbnail another person stored, and answers none for an absent one', async () => {
    const hash = 'b'.repeat(64)
    const { store } = harness({
      [`GET /library/thumbnails/${hash}`]: () => new Response(new Uint8Array([1, 2]), { status: 200 }),
    })
    expect(await store.readThumbnail(hash)).toEqual(new Uint8Array([1, 2]))
    expect(await store.readThumbnail('c'.repeat(64))).toBeNull()
  })

  describe('subscribe', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    it('notifies on a polled change, and stops polling once unsubscribed', async () => {
      let changes: unknown = { items: [], removed: [], now: 1000 }
      const { store, calls } = harness({
        'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
        'GET /library/changes': () => json(changes),
      })
      await store.list()
      const notified = vi.fn()
      const off = store.subscribe(notified)
      await vi.advanceTimersByTimeAsync(0)
      expect(notified).not.toHaveBeenCalled()

      changes = { items: [{ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r2' }], removed: [], now: 2000 }
      await vi.advanceTimersByTimeAsync(POLL_MS)
      expect(notified).toHaveBeenCalledTimes(1)
      expect(calls.filter((c) => c.path.startsWith('/library/changes')).map((c) => c.path)).toEqual([
        '/library/changes?since=0',
        '/library/changes?since=1000',
      ])

      off()
      const polled = calls.length
      await vi.advanceTimersByTimeAsync(POLL_MS * 3)
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
      expect(calls.length).toBe(polled)
    })

    it('polls on window focus, and notifies when a known item was removed', async () => {
      let changes: unknown = { items: [], removed: [], now: 1000 }
      const { store } = harness({
        'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
        'GET /library/changes': () => json(changes),
      })
      await store.list()
      const notified = vi.fn()
      const off = store.subscribe(notified)
      await vi.advanceTimersByTimeAsync(0)

      changes = { items: [], removed: ['Chair.hew'], now: 2000 }
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
      expect(notified).toHaveBeenCalledTimes(1)
      off()
    })
  })

  it('keeps the slash of a folder in the item path and encodes each segment', () => {
    expect(itemPath('Components/Leg 40x40 #2.hew')).toBe('/library/Components/Leg%2040x40%20%232.hew')
  })
})
