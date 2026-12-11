/**
 * LocusLibraryStore — the Library under `VITE_HEW_LOCUS=1`: the shared Collins
 * Library in Locus, through `locus/api.ts`, in place of the browser's private
 * storage.
 *
 * Locus answers each item with its revision. Item bytes are cached in
 * IndexedDB under `fileName@revision`, so opening the Library is one listing
 * plus a download for each item whose listed revision is not cached; a
 * listing drops the cached revisions it no longer names. Thumbnails are
 * cached by their content hash.
 *
 * A write names the revision this tab last saw as `base_revision` (none
 * creates the item), and Locus refuses it when the item has moved on. The
 * item a window is editing (`registerEdit`) builds on the revision its bytes
 * were opened at until that window saves it, so a newer revision seen
 * meanwhile is never written over. Writes go through `locusWrite`. A refusal
 * is a `LibraryRefusedError` whose message is the sentence to show.
 *
 * `subscribe` polls `library/changes`, from just before the last listing,
 * every `POLL_MS` while anyone listens and the page is visible, and on window
 * focus, and notifies when an item's revision changed or a known item went.
 * A poll never prompts a sign-in: signed out, polls wait until a request the
 * person made succeeds.
 *
 * The sources file and its cache, and the open-for-editing names (Web Locks),
 * stay in the browser: they are the stock browser store's.
 */

import { t } from '@lingui/core/macro'
import type { LibraryFileEntry } from '../library/types'
import type { LibraryStore } from './libraryStore'
import {
  ForbiddenError,
  LocusRequestError,
  NameTakenError,
  SignInRequiredError,
  StaleSaveError,
  locusFetch,
  locusWrite,
  uploadModel,
} from '../locus/api'

/** How often a subscribed Library asks Locus what changed. */
export const POLL_MS = 30_000

/** A write or removal Locus refused; `message` is the sentence to show. */
export class LibraryRefusedError extends Error {
  constructor(message: string) {
    super(message)
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- error class name
    this.name = 'LibraryRefusedError'
  }
}

/** Where item bytes and thumbnails are kept between Library opens. */
export interface LibraryCache {
  getItem(key: string): Promise<Uint8Array | null>
  putItem(key: string, bytes: Uint8Array): Promise<void>
  itemKeys(): Promise<string[]>
  deleteItem(key: string): Promise<void>
  getThumbnail(hash: string): Promise<Uint8Array | null>
  putThumbnail(hash: string, png: Uint8Array): Promise<void>
}

export interface LocusLibraryDeps {
  fetch?: typeof locusFetch
  upload?: typeof uploadModel
  cache?: LibraryCache
  /** The stock browser store, for the sources file and the editing names. */
  browser?: () => Promise<LibraryStore>
  /** Asks the person to sign in to Locus; true once they have. */
  requestSignIn?: () => Promise<boolean>
}

let signInPrompt: () => Promise<boolean> = () => Promise.resolve(false)

/** The prompt a Library request that needs a sign-in waits on: App's "Sign in
 *  to Locus" prompt, the one the file host uses. */
export function setLocusLibrarySignIn(request: () => Promise<boolean>): void {
  signInPrompt = request
}

/** One listed item, as Locus answers it. */
interface ListedItem {
  file_name: string
  size: number | null
  mtime_ms: number | null
  revision: string
}

/** One path segment, encoded fully: `encodeURIComponent` leaves `!'()*` as they are. */
const encodeSegment = (segment: string): string =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/** The API path of an item: each segment encoded, the folder's slash kept. */
export function itemPath(fileName: string): string {
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- API path
  return '/library/' + fileName.split('/').map(encodeSegment).join('/')
}

const cacheKey = (fileName: string, revision: string): string => `${fileName}@${revision}`

/** A thumbnail key is a SHA-256 hex digest: Locus's rule is
 *  `LibraryItemName::thumbnailFile()`, which serves no other key. */
function validateThumbKey(key: string): void {
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error, not shown to users
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`invalid thumbnail key: ${key}`)
}

/** How far before a listing was asked for the next `changes` poll starts:
 *  Locus compares whole seconds, and the two clocks differ a little. */
export const SINCE_MARGIN_MS = 5_000

export function makeLocusLibraryStore(deps: LocusLibraryDeps = {}): LibraryStore {
  const fetchLocus = deps.fetch ?? locusFetch
  const upload = deps.upload ?? uploadModel
  const cache = deps.cache ?? indexedDbCache()
  const requestSignIn = deps.requestSignIn ?? (() => signInPrompt())
  let browserStore: Promise<LibraryStore> | null = null
  const browser = (): Promise<LibraryStore> =>
    (browserStore ??= deps.browser?.() ?? import('./webLibraryStore').then((m) => m.makeWebLibraryStore()))

  /** The revision each item was last seen at; null until the first listing. */
  let seen: Map<string, string> | null = null
  /** The revision of the bytes `read` last returned, per item. */
  const readAt = new Map<string, string>()
  /** Items open for editing here, at the revision their editor started from. */
  const editing = new Map<string, string | undefined>()
  /** Where the next `changes` poll starts, in ms; 0 until a listing, when
   *  there is nothing to compare a change with. */
  let since = 0
  /** A poll found the session signed out: polls wait for a request the
   *  person made to succeed. */
  let signedOut = false

  const listeners = new Set<() => void>()
  const notify = (): void => listeners.forEach((l) => l())

  const see = (fileName: string, revision: string): void => {
    seen ??= new Map()
    seen.set(fileName, revision)
  }

  /** Runs `step`; when it needs a sign-in, asks for one and runs it again. */
  async function signedIn<T>(step: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        const done = await step()
        signedOut = false
        return done
      } catch (err) {
        if (!(err instanceof SignInRequiredError)) throw err
        if (!(await requestSignIn())) throw new LibraryRefusedError(t`Sign in to Locus to use the Collins Library.`)
      }
    }
  }

  /** A write Locus refused, as the sentence the person reads. */
  function refused(err: unknown): unknown {
    if (err instanceof StaleSaveError) {
      const savedBy = err.savedBy
      return new LibraryRefusedError(
        savedBy !== null
          ? t`${savedBy} changed this item since you opened the Library.`
          : t`Someone changed this item since you opened the Library.`,
      )
    }
    if (err instanceof NameTakenError) return new LibraryRefusedError(t`The Library already has an item of this name.`)
    if (err instanceof ForbiddenError) return new LibraryRefusedError(err.message)
    return err
  }

  async function download(fileName: string): Promise<Uint8Array> {
    const res = await signedIn(() => fetchLocus(itemPath(fileName)))
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name
    const revision = res.headers.get('X-Revision')
    if (revision === null || revision === '') {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text
      throw new LocusRequestError(res.status, 'Locus answered the item without its revision')
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    see(fileName, revision)
    readAt.set(fileName, revision)
    await cache.putItem(cacheKey(fileName, revision), bytes).catch(() => {})
    return bytes
  }

  // --- polling ----------------------------------------------------------
  let timer: ReturnType<typeof setInterval> | null = null
  let polling: Promise<void> | null = null

  async function pollOnce(): Promise<void> {
    const res = await fetchLocus(
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- API path
      `/library/changes?since=${since}`,
      {},
      { prompt: false },
    )
    const answer = (await res.json()) as { items?: ListedItem[]; removed?: string[]; now?: number }
    const known = seen ?? new Map<string, string>()
    let changed = false
    for (const item of answer.items ?? []) {
      if (known.get(item.file_name) !== item.revision) {
        known.set(item.file_name, item.revision)
        changed = true
      }
    }
    for (const name of answer.removed ?? []) {
      if (known.delete(name)) changed = true
    }
    seen = known
    if (typeof answer.now === 'number') since = answer.now
    if (changed) notify()
  }

  const poll = (): void => {
    if (since === 0 || signedOut) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    // A failed poll (Locus unreachable) waits for the next one; a signed-out
    // one stops the polls until the person signs in.
    polling ??= pollOnce()
      .catch((err: unknown) => {
        if (err instanceof SignInRequiredError) signedOut = true
      })
      .finally(() => {
        polling = null
      })
  }

  function startPolling(): void {
    timer = setInterval(poll, POLL_MS)
    if (typeof window !== 'undefined') window.addEventListener('focus', poll)
  }

  function stopPolling(): void {
    if (timer !== null) clearInterval(timer)
    timer = null
    if (typeof window !== 'undefined') window.removeEventListener('focus', poll)
  }

  return {
    available: () => true,
    folderInfo: () => Promise.resolve({ path: t`Collins Library` }),
    chooseFolder: () => Promise.resolve(null),

    list: async () => {
      const askedAt = Date.now()
      const res = await signedIn(() => fetchLocus('/library'))
      const items = (await res.json()) as ListedItem[]
      seen = new Map(items.map((i) => [i.file_name, i.revision]))
      since = Math.max(since, askedAt - SINCE_MARGIN_MS)
      const live = new Set(items.map((i) => cacheKey(i.file_name, i.revision)))
      try {
        for (const key of await cache.itemKeys()) if (!live.has(key)) await cache.deleteItem(key)
      } catch {
        /* the cache is only a cache */
      }
      return items.map((i): LibraryFileEntry => ({ fileName: i.file_name, size: i.size ?? 0, mtimeMs: i.mtime_ms ?? 0 }))
    },

    read: async (fileName) => {
      const revision = seen?.get(fileName)
      if (revision !== undefined) {
        const hit = await cache.getItem(cacheKey(fileName, revision)).catch(() => null)
        if (hit !== null) {
          readAt.set(fileName, revision)
          return hit
        }
      }
      return download(fileName)
    },

    revisionRead: (fileName) => readAt.get(fileName) ?? null,

    write: async (fileName, bytes) => {
      const base = editing.has(fileName) ? editing.get(fileName) : seen?.get(fileName)
      const id = await signedIn(() => upload(new Uint8Array(bytes), fileName.replace(/^.*\//, '')))
      let res: Response
      try {
        res = await signedIn(() =>
          locusWrite(
            itemPath(fileName),
            {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(base === undefined ? { upload: id } : { upload: id, base_revision: base }),
            },
            fetchLocus,
          ),
        )
      } catch (err) {
        throw refused(err)
      }
      const item = (await res.json()) as ListedItem
      see(fileName, item.revision)
      if (editing.has(fileName)) editing.set(fileName, item.revision)
      await cache.putItem(cacheKey(fileName, item.revision), bytes).catch(() => {})
      notify()
    },

    remove: async (fileName) => {
      try {
        await signedIn(() =>
          locusWrite(itemPath(fileName), { method: 'DELETE' }, fetchLocus),
        )
      } catch (err) {
        // An item already gone is removed.
        if (!(err instanceof LocusRequestError && err.status === 404)) throw refused(err)
      }
      seen?.delete(fileName)
      notify()
    },

    readThumbnail: async (key) => {
      validateThumbKey(key)
      const hit = await cache.getThumbnail(key).catch(() => null)
      if (hit !== null) return hit
      try {
        const res = await fetchLocus(`/library/thumbnails/${key}`, {}, { prompt: false })
        const png = new Uint8Array(await res.arrayBuffer())
        await cache.putThumbnail(key, png).catch(() => {})
        return png
      } catch {
        return null // absent or unreachable = a cache miss
      }
    },

    writeThumbnail: async (key, png) => {
      validateThumbKey(key)
      await cache.putThumbnail(key, png).catch(() => {})
      try {
        await signedIn(() =>
          locusWrite(
            `/library/thumbnails/${key}`,
            {
              method: 'PUT',
              headers: { 'Content-Type': 'image/png' },
              body: new Uint8Array(png),
            },
            fetchLocus,
            { track: false },
          ),
        )
      } catch (err) {
        throw refused(err)
      }
    },

    // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error: gated on capabilities().canReveal
    reveal: () => Promise.reject(new Error('reveal is not available for the Collins Library')),
    itemPath: () => Promise.resolve(null),
    nameForPath: () => Promise.resolve(null),
    capabilities: () => ({ canReveal: false, canChooseFolder: false, canDownload: true }),

    readSources: () => browser().then((b) => b.readSources()),
    writeSources: (s, e) => browser().then((b) => b.writeSources(s, e)),
    readSourceCache: (k) => browser().then((b) => b.readSourceCache(k)),
    writeSourceCache: (k, bytes) => browser().then((b) => b.writeSourceCache(k, bytes)),
    removeSourceCache: (k) => browser().then((b) => b.removeSourceCache(k)),
    subscribeSources: (l) => {
      let off: (() => void) | null = null
      let dropped = false
      void browser().then((b) => {
        if (!dropped) off = b.subscribeSources(l)
      })
      return () => {
        dropped = true
        off?.()
      }
    },
    editingNames: () => browser().then((b) => b.editingNames()),

    registerEdit: (name, revision) => {
      editing.set(name, revision)
      return Promise.resolve()
    },
    unregisterEdit: (name) => {
      editing.delete(name)
      return Promise.resolve()
    },

    subscribe: (l) => {
      listeners.add(l)
      if (listeners.size === 1) startPolling()
      return () => {
        if (listeners.delete(l) && listeners.size === 0) stopPolling()
      }
    },
  }
}

/* oxlint-disable lingui/no-unlocalized-strings -- storage names and log text */
const DB_NAME = 'hew-locus-library'
const ITEMS = 'items'
const THUMBNAILS = 'thumbnails'

/** The IndexedDB cache; every call fails (and the store downloads) where IndexedDB does not work. */
export function indexedDbCache(): LibraryCache {
  let opened: Promise<IDBDatabase> | null = null
  const db = (): Promise<IDBDatabase> =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is not available'))
        return
      }
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore(ITEMS)
        req.result.createObjectStore(THUMBNAILS)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error('indexedDB.open failed'))
    }).catch((err: unknown) => {
      opened = null
      throw err
    }))
  const run = async <T>(store: string, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const tx = (await db()).transaction(store, mode)
    const req = op(tx.objectStore(store))
    return new Promise<T>((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result as T)
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB request failed'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB request aborted'))
    })
  }
  const bytesOrNull = (v: unknown): Uint8Array | null => (v instanceof Uint8Array ? v : null)
  return {
    getItem: (key) => run<unknown>(ITEMS, 'readonly', (s) => s.get(key)).then(bytesOrNull),
    putItem: (key, bytes) => run<unknown>(ITEMS, 'readwrite', (s) => s.put(bytes, key)).then(() => {}),
    itemKeys: () => run<IDBValidKey[]>(ITEMS, 'readonly', (s) => s.getAllKeys()).then((keys) => keys.map(String)),
    deleteItem: (key) => run<unknown>(ITEMS, 'readwrite', (s) => s.delete(key)).then(() => {}),
    getThumbnail: (hash) => run<unknown>(THUMBNAILS, 'readonly', (s) => s.get(hash)).then(bytesOrNull),
    putThumbnail: (hash, png) => run<unknown>(THUMBNAILS, 'readwrite', (s) => s.put(png, hash)).then(() => {}),
  }
}
/* oxlint-enable lingui/no-unlocalized-strings */
