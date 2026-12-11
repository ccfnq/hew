// @vitest-environment jsdom
/**
 * The Collins Library in Locus: the listing and the revision-keyed item
 * cache, writes against the revision last seen, Locus's refusals as the
 * sentence shown, thumbnails, and the polled change notice. `fetch` is a
 * stand-in for `locusFetch` that answers by method and path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BusyError,
  ForbiddenError,
  LocusRequestError,
  SignInRequiredError,
  StaleSaveError,
  WRITE_POLL_FAST_MS,
  pendingWriteCount,
  WRITE_RETRY_BACKOFF_MS,
} from '../locus/api'
import { syncEditRegistration } from '../library/editRegistration'
import type { LibraryCache } from './locusLibraryStore'
import { LibraryRefusedError, POLL_MS, SINCE_MARGIN_MS, itemPath, makeLocusLibraryStore } from './locusLibraryStore'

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
  const unprompted: string[] = []
  const fetch = vi.fn(async (path: string, init: RequestInit = {}, opts: { prompt?: boolean } = {}) => {
    const method = init.method ?? 'GET'
    calls.push({ method, path, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
    if (opts.prompt === false) unprompted.push(path)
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
    requestSignIn: async () => true,
  })
  return { store, calls, cache, upload, unprompted }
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

  it("refuses an edit's save over a colleague's newer save, building on the revision the edit opened", async () => {
    vi.useFakeTimers()
    let head = 'r1'
    const { store, calls } = harness({
      'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: head }]),
      'GET /library/Chair.hew': () => item(head),
      'GET /library/changes': () => json({ items: [{ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: head }], removed: [], now: Date.now() }),
      'PUT /library/Chair.hew': (_p, init) => {
        const { base_revision } = JSON.parse(String(init.body)) as { base_revision?: string }
        if (base_revision !== head) throw new StaleSaveError('stale', head, null, 'Chloe Collins', null)
        head = 'r3'
        return json({ file_name: 'Chair.hew', size: 1, mtime_ms: 3, revision: head })
      },
    })
    await store.list()
    // Library ▸ Edit: read the bytes, then bind the edit at their revision.
    await store.read('Chair.hew')
    await syncEditRegistration(store, null, 'Chair.hew', store.revisionRead!('Chair.hew') ?? undefined)
    const off = store.subscribe(() => {})
    // A colleague saves; this tab's poll sees it.
    head = 'r2'
    await vi.advanceTimersByTimeAsync(POLL_MS)
    // The edit's save re-reads the item (App merges its metadata) before writing.
    await store.read('Chair.hew')

    const err = await store.write('Chair.hew', bytesOf('mine')).catch((e: unknown) => e)
    expect((err as Error).message).toBe('Chloe Collins changed this item since you opened the Library.')
    expect(calls.filter((c) => c.method === 'PUT').map((c) => (c.body as { base_revision?: string }).base_revision)).toEqual(['r1'])
    off()
  })

  it("advances an edit's base to the revision its own save wrote", async () => {
    const { store, calls } = harness({
      'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
      'GET /library/Chair.hew': () => item('r1'),
      'PUT /library/Chair.hew': () => json({ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r2' }),
    })
    await store.list()
    await store.read('Chair.hew')
    await syncEditRegistration(store, null, 'Chair.hew', store.revisionRead!('Chair.hew') ?? undefined)

    await store.write('Chair.hew', bytesOf('x'))
    await store.write('Chair.hew', bytesOf('y'))

    expect(calls.filter((c) => c.method === 'PUT').map((c) => (c.body as { base_revision?: string }).base_revision)).toEqual(['r1', 'r2'])
  })

  it('sends a write again with the same upload while the item is busy', async () => {
    vi.useFakeTimers()
    let busy = true
    const { store, calls, upload } = harness({
      'PUT /library/Chair.hew': () => {
        if (busy) {
          busy = false
          throw new BusyError('busy')
        }
        return json({ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r1' }, 201)
      },
    })
    const pending = store.write('Chair.hew', bytesOf('x'))
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_BACKOFF_MS)
    await pending
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2)
    expect(upload).toHaveBeenCalledOnce()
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

  describe('writes Locus queues', () => {
    const queued = (): Response =>
      new Response(JSON.stringify({ write: 'w1', state: 'queued' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
      })
    const prefers = (init: RequestInit): string | null => new Headers(init.headers).get('Prefer')

    it('writes an item, polls to the item Locus made and remembers its revision', async () => {
      vi.useFakeTimers()
      let sent: RequestInit = {}
      const { store, calls } = harness({
        'PUT /library/Chair.hew': (_p, init) => {
          sent = init
          return queued()
        },
        'GET /writes/w1': () => json({ file_name: 'Chair.hew', size: 5, mtime_ms: 1, revision: 'r7' }),
        'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
      })
      await store.list()
      for (let n = 0; n < 2; n++) {
        const writing = store.write('Chair.hew', bytesOf('chair'))
        await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
        await writing
      }
      expect(prefers(sent)).toBe('respond-async')
      expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([
        { upload: 'upload-1', base_revision: 'r1' },
        { upload: 'upload-1', base_revision: 'r7' },
      ])
    })

    it('a 401 on the poll signs in and polls again, never sending the write again', async () => {
      vi.useFakeTimers()
      let polls = 0
      const { store, calls } = harness({
        'PUT /library/Chair.hew': () => queued(),
        'GET /writes/w1': () => {
          if (polls++ === 0) throw new SignInRequiredError()
          return json({ file_name: 'Chair.hew', size: 5, mtime_ms: 1, revision: 'r7' })
        },
      })
      const writing = store.write('Chair.hew', bytesOf('chair'))
      await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 3)
      await writing
      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
      expect(polls).toBe(2)
    })

    it('a stale item refusal through the poll is the same refusal', async () => {
      vi.useFakeTimers()
      const { store } = harness({
        'PUT /library/Chair.hew': () => queued(),
        'GET /writes/w1': () => {
          throw new StaleSaveError('moved on', 'r9', null, 'Chloe Collins', null)
        },
      })
      const outcome = expect(store.write('Chair.hew', bytesOf('chair'))).rejects.toBeInstanceOf(LibraryRefusedError)
      await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
      await outcome
    })

    it('a thumbnail upload polled in the background is not a save in progress', async () => {
      vi.useFakeTimers()
      const hash = 'd'.repeat(64)
      const { store } = harness({
        [`PUT /library/thumbnails/${hash}`]: () => queued(),
        'GET /writes/w1': () => new Response(null, { status: 204 }),
      })
      const writing = store.writeThumbnail(hash, new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(0)
      expect(pendingWriteCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
      await writing
    })

    it('removes an item and writes a thumbnail through the poll', async () => {
      vi.useFakeTimers()
      const hash = 'c'.repeat(64)
      const prefer: Array<string | null> = []
      const { store, calls } = harness({
        'DELETE /library/Chair.hew': (_p, init) => {
          prefer.push(prefers(init))
          return queued()
        },
        [`PUT /library/thumbnails/${hash}`]: (_p, init) => {
          prefer.push(prefers(init))
          return queued()
        },
        'GET /writes/w1': () => new Response(null, { status: 204 }),
      })
      const done = Promise.all([store.remove('Chair.hew'), store.writeThumbnail(hash, new Uint8Array([1]))])
      await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
      await done
      expect(prefer).toEqual(['respond-async', 'respond-async'])
      expect(calls.filter((c) => c.path === '/writes/w1')).toHaveLength(2)
    })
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

    it('polls from just before the listing, notifies on a change, and stops once unsubscribed', async () => {
      vi.setSystemTime(100_000)
      let changes: unknown = { items: [], removed: [], now: 1000 }
      const { store, calls, unprompted } = harness({
        'GET /library': () => json([{ file_name: 'Chair.hew', size: 1, mtime_ms: 1, revision: 'r1' }]),
        'GET /library/changes': () => json(changes),
      })
      const notified = vi.fn()
      const off = store.subscribe(notified)
      await vi.advanceTimersByTimeAsync(POLL_MS)
      // Nothing listed yet: nothing to compare a change with, so no poll.
      expect(calls).toEqual([])
      await store.list()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls.map((c) => c.path)).toEqual(['/library'])

      changes = { items: [{ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r2' }], removed: [], now: 140_000 }
      await vi.advanceTimersByTimeAsync(POLL_MS)
      expect(notified).toHaveBeenCalledTimes(1)
      // The poll's answer is what the next read builds on.
      changes = { items: [{ file_name: 'Chair.hew', size: 1, mtime_ms: 2, revision: 'r2' }], removed: [], now: 170_000 }
      await vi.advanceTimersByTimeAsync(POLL_MS)
      expect(notified).toHaveBeenCalledTimes(1)
      expect(calls.filter((c) => c.path.startsWith('/library/changes')).map((c) => c.path)).toEqual([
        `/library/changes?since=${130_000 - SINCE_MARGIN_MS}`,
        '/library/changes?since=140000',
      ])
      expect(unprompted).toEqual(calls.filter((c) => c.path.startsWith('/library/changes')).map((c) => c.path))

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

    it('stops polling quietly when signed out, until a request the person made succeeds', async () => {
      let signedIn = false
      const { store, calls } = harness({
        'GET /library': () => json([]),
        'GET /library/changes': () => {
          if (!signedIn) throw new SignInRequiredError()
          return json({ items: [], removed: [], now: Date.now() })
        },
      })
      await store.list()
      const off = store.subscribe(() => {})
      const polls = (): number => calls.filter((c) => c.path.startsWith('/library/changes')).length
      await vi.advanceTimersByTimeAsync(POLL_MS)
      expect(polls()).toBe(1)
      await vi.advanceTimersByTimeAsync(POLL_MS * 3)
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
      expect(polls()).toBe(1)

      signedIn = true
      await store.list()
      await vi.advanceTimersByTimeAsync(POLL_MS)
      expect(polls()).toBe(2)
      off()
    })
  })

  it('keeps the slash of a folder in the item path and encodes each segment', () => {
    expect(itemPath('Components/Leg 40x40 #2.hew')).toBe('/library/Components/Leg%2040x40%20%232.hew')
  })

  it('percent-encodes the characters encodeURIComponent leaves, so the path is the same however it is read', () => {
    expect(itemPath("Components/Pelham's bench (900)!*.hew")).toBe('/library/Components/Pelham%27s%20bench%20%28900%29%21%2A.hew')
  })
})
