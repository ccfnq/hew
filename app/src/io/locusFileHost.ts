/**
 * LocusFileHost — the web build's file host under `VITE_HEW_LOCUS=1`: Open,
 * Save and Save As read and write model documents in Locus's job folders
 * through `locus/api.ts`, never the browser's disk pickers. What is not a
 * model document (an export, a picture to place) uses the browser's own
 * files, as `WebFileHost` does.
 *
 * Choosing a file or a save location is the injected `pick`, the Locus
 * picker App renders. Signing in again is the injected `requestSignIn`: a
 * Locus request that ends in `SignInRequiredError` (the popup was blocked
 * because no click opened it) asks the person to sign in from a click, then
 * runs the same step again; declining makes the open or save a cancel.
 *
 * A save uploads the bytes once and names that upload in the write. The
 * write is retried with the same upload while Locus answers that its storage
 * is unavailable, the file is busy, or the user is throttled, up to
 * `WRITE_ATTEMPTS` sends in all. A `StaleSaveError` (the file moved on since
 * it was opened) is never retried; it reaches the caller unchanged.
 *
 * A `.skp` in Locus is never written: its Save writes `<name>.hew` beside it
 * (`saveFormat`), and a different `.hew` already there makes the save stale.
 *
 * A Locus link opens a file by id (`openNode`), or names the folder level an
 * untitled document's first Save goes to (`startIn`).
 */

import type { DocFormat, ExportFileType, FileHost, FileRef, ImportPick, OpenPick } from './fileHost'
import { UnsupportedFileError } from './fileHost'
import { extensionFor, isSkpFormat, nameForFormat, stripKnownExtension } from './docFormat'
import { isLocusHandle, type LocusHandle } from './locusHandle'
import type { LocusFolderLevel } from '../locus/bootEntry'
import { WebFileHost } from './webFileHost'
import {
  BusyError,
  LocusRequestError,
  NameTakenError,
  RateLimitedError,
  SignInRequiredError,
  StaleSaveError,
  UnavailableError,
  locusFetch,
  uploadModel,
} from '../locus/api'

/** What the Locus picker is asked for: a file to open, or where to save. */
export interface LocusPickOptions {
  mode: 'open' | 'save'
  /** Save mode: the name the name field starts with. */
  suggestedName?: string
  /** Save mode: the folder level a Locus `#new=` link named; only a name is asked for. */
  at?: LocusFolderLevel
}

/** The picker's answer. `nodeId` is the picked file (open mode); in save
 *  mode it is absent and `name` is the name to save under. */
export interface LocusPickResult {
  folderId: string
  parentId: string | null
  nodeId?: string
  name: string
}

export interface LocusFileHostDeps {
  pick: (opts: LocusPickOptions) => Promise<LocusPickResult | null>
  /** Asks the person to sign in to Locus; true once they have, false when they decline. */
  requestSignIn: () => Promise<boolean>
}

/** How many times a write is sent before an unavailable or busy Locus is reported. */
export const WRITE_ATTEMPTS = 4
/** The wait between write attempts after Locus was unavailable or busy. */
export const WRITE_RETRY_BACKOFF_MS = 2000

/** How many names `saveCopy` tries, `(copy)` to `(copy N)`, before the name taken is reported. */
export const COPY_NAME_ATTEMPTS = 20

/** The `n`th name `saveCopy` tries for a copy of `name`: `House (copy).hew`, then `House (copy 2).hew`. */
export function copyName(name: string, format: DocFormat, n: number): string {
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- file name, not copy
  const suffix = n === 1 ? ' (copy)' : ` (copy ${n})`
  return stripKnownExtension(name) + suffix + extensionFor(format)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The person declined to sign in: the operation ends as a cancel. */
const DECLINED = Symbol('declined')

export class LocusFileHost implements FileHost {
  private readonly deps: LocusFileHostDeps
  /** The browser's own files, for what is not a model document. */
  private readonly device = new WebFileHost()
  /** Where the untitled document's first Save goes (`startIn`); null = the picker. */
  private newIn: LocusFolderLevel | null = null

  constructor(deps: LocusFileHostDeps) {
    this.deps = deps
  }

  /** The untitled document's first Save goes to `level`, asking only for a
   *  name; an open, or a Save that created the file, ends it. */
  startIn(level: LocusFolderLevel | null): void {
    this.newIn = level
  }

  startsIn(): boolean {
    return this.newIn !== null
  }

  /** Opens the file `nodeId` with no picker: a Locus `#open=` link, or a recent. */
  async openNode(nodeId: string): Promise<OpenPick | null> {
    const read = await this.signedIn(() => readFile(nodeId))
    if (read === DECLINED) return null
    const { name, bytes, revision, folderId, parentId } = read
    if (folderId === null) {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
      throw new LocusRequestError(200, 'Locus answered the model without its folder')
    }
    this.newIn = null
    const handle: LocusHandle = { kind: 'locus', nodeId, folderId, parentId, revision }
    if (/\.hew$/i.test(name)) return { kind: 'hew', name, bytes, handle }
    const pick = importPick(name, bytes)
    return pick.kind === 'skp' ? { ...pick, handle } : pick
  }

  async open(): Promise<{ ref: FileRef; bytes: Uint8Array } | null> {
    const pick = await this.openAny()
    if (pick === null) return null
    if (pick.kind !== 'hew') throw new UnsupportedFileError(pick.name)
    return { ref: { name: pick.name, format: 'hew', handle: pick.handle }, bytes: pick.bytes }
  }

  async openAny(): Promise<OpenPick | null> {
    const picked = await this.pickAndRead()
    if (picked === null) return null
    const { name, bytes, handle } = picked
    if (/\.hew$/i.test(name)) return { kind: 'hew', name, bytes, handle }
    const pick = importPick(name, bytes)
    // A `.skp` opened is the document's own file: Save writes back to it.
    return pick.kind === 'skp' ? { ...pick, handle } : pick
  }

  async openForImport(): Promise<ImportPick | null> {
    const picked = await this.pickAndRead()
    if (picked === null) return null
    return importPick(picked.name, picked.bytes)
  }

  async save(bytes: Uint8Array, ref: FileRef | null): Promise<FileRef | null> {
    if (ref === null || !isLocusHandle(ref.handle)) {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- default file name, not copy
      return this.saveAs(bytes, ref?.name ?? 'Untitled.hew', ref?.format ?? 'hew')
    }
    const handle = ref.handle
    if (isSkpFormat(ref.format)) return this.saveBeside(bytes, ref.name, handle)
    const upload = await this.signedIn(() => uploadModel(new Uint8Array(bytes), ref.name))
    if (upload === DECLINED) return null
    const saved = await this.overwrite(handle, upload, handle.revision)
    return saved === null ? null : { ...ref, handle: saved }
  }

  /** The format `save` writes `ref` in: `.hew` for a `.skp` in Locus, which is never written. */
  saveFormat(ref: FileRef): DocFormat {
    return isLocusHandle(ref.handle) && isSkpFormat(ref.format) ? 'hew' : ref.format
  }

  async saveAs(bytes: Uint8Array, suggestedName: string, format: DocFormat = 'hew'): Promise<FileRef | null> {
    const created = await this.create(bytes, nameForFormat(suggestedName, format))
    if (created === null) return null
    return { name: created.name, format, handle: created.handle }
  }

  /**
   * Writes `bytes` as a new file beside `ref`'s: `<name> (copy).<ext>`, or
   * the first of `(copy 2)` to `(copy COPY_NAME_ATTEMPTS)` not taken.
   */
  async saveCopy(bytes: Uint8Array, ref: FileRef, format: DocFormat): Promise<FileRef | null> {
    if (!isLocusHandle(ref.handle)) {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error, not shown to users
      throw new TypeError('Only a document opened from Locus can be copied beside its file in Locus')
    }
    const { folderId, parentId } = ref.handle
    const upload = await this.signedIn(() => uploadModel(new Uint8Array(bytes), ref.name))
    if (upload === DECLINED) return null
    for (let n = 1; ; n++) {
      const name = copyName(ref.name, format, n)
      try {
        const handle = await this.post(folderId, parentId, name, upload)
        return handle === null ? null : { name, format, handle }
      } catch (err) {
        if (!(err instanceof NameTakenError) || n >= COPY_NAME_ATTEMPTS) throw err
      }
    }
  }

  /**
   * Save on a `.skp`: creates `<name>.hew` beside it. Locus adopts a `.hew`
   * already there with identical bytes; one with other bytes is someone's
   * save, never written over: the save is refused as stale (`besideTaken`).
   */
  private async saveBeside(bytes: Uint8Array, skpName: string, skp: LocusHandle): Promise<FileRef | null> {
    const name = nameForFormat(skpName, 'hew')
    const upload = await this.signedIn(() => uploadModel(new Uint8Array(bytes), name))
    if (upload === DECLINED) return null
    let handle: LocusHandle | null
    try {
      handle = await this.post(skp.folderId, skp.parentId, name, upload)
    } catch (err) {
      if (!(err instanceof NameTakenError)) throw err
      const stale = await this.besideTaken(err, skp, name)
      if (stale === null) return null
      throw stale
    }
    return handle === null ? null : { name, format: 'hew', handle }
  }

  /**
   * The stale save for a taken `<name>.hew`: from its newest revision, or
   * with nothing to open when the folder's listing does not show it yet.
   * Null when the person declines a sign-in on the way.
   */
  private async besideTaken(taken: NameTakenError, skp: LocusHandle, name: string): Promise<StaleSaveError | null> {
    const sibling = await this.signedIn(() => fileNamed(skp.folderId, skp.parentId, name))
    if (sibling === DECLINED) return null
    if (sibling === null) return new StaleSaveError(taken.message, '', null, null, null)
    const newest = await this.signedIn(() => newestRevision(sibling))
    if (newest === DECLINED) return null
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- the editor's own open link
    return new StaleSaveError(taken.message, newest.id, newest.savedAt, newest.savedBy, `#open=${encodeURIComponent(sibling)}`)
  }

  /** Writes `upload` over `handle`'s file from `baseRevision`; the handle at the revision written. */
  private async overwrite(handle: LocusHandle, upload: string, baseRevision: string): Promise<LocusHandle | null> {
    const answer = await this.signedIn(() =>
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- HTTP method
      this.write(`/files/${encodeURIComponent(handle.nodeId)}`, 'PUT', { upload, base_revision: baseRevision }),
    )
    if (answer === DECLINED) return null
    return { ...handle, revision: revisionOf(answer) }
  }

  /** Creates the file `name` from `upload` in a folder level; its handle. */
  private async post(folderId: string, parentId: string | null, name: string, upload: string): Promise<LocusHandle | null> {
    const answer = await this.signedIn(() =>
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- HTTP method
      this.write(`/folders/${encodeURIComponent(folderId)}/files`, 'POST', { upload, parent: parentId, name }),
    )
    if (answer === DECLINED) return null
    const { id } = answer as { id?: unknown }
    if (typeof id !== 'string' || id === '') {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
      throw new LocusRequestError(201, 'Locus answered the new file without an id')
    }
    return { kind: 'locus', nodeId: id, folderId, parentId, revision: revisionOf(answer) }
  }

  /** An export is a copy written out, not a model document: the browser's download or save picker. */
  exportBinary(bytes: Uint8Array, suggestedName: string, fileType: ExportFileType): Promise<string | null> {
    return this.device.exportBinary(bytes, suggestedName, fileType)
  }

  /** A picture to place comes from the browser's file picker: Locus holds models. */
  openImage(): Promise<{ name: string; bytes: Uint8Array } | null> {
    return this.device.openImage()
  }

  /** Revert to Saved: the bound file's current bytes, and the ref at the revision they are. */
  async reread(ref: FileRef): Promise<{ ref: FileRef; bytes: Uint8Array } | null> {
    if (!isLocusHandle(ref.handle)) {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error, not shown to users
      throw new TypeError('Only a document opened from Locus can be read again from Locus')
    }
    const handle = ref.handle
    const read = await this.signedIn(() => readFile(handle.nodeId))
    if (read === DECLINED) return null
    return { ref: { ...ref, handle: { ...handle, revision: read.revision } }, bytes: read.bytes }
  }

  /** Save As into Locus: pick a folder and name, upload, create the file. */
  private async create(bytes: Uint8Array, suggestedName: string): Promise<{ name: string; handle: LocusHandle } | null> {
    const at = this.newIn
    const target = await this.signedIn(() =>
      this.deps.pick(at === null ? { mode: 'save', suggestedName } : { mode: 'save', suggestedName, at }),
    )
    if (target === DECLINED || target === null) return null
    const upload = await this.signedIn(() => uploadModel(new Uint8Array(bytes), target.name))
    if (upload === DECLINED) return null
    const handle = await this.post(target.folderId, target.parentId, target.name, upload)
    if (handle !== null) this.newIn = null
    return handle === null ? null : { name: target.name, handle }
  }

  private async pickAndRead(): Promise<{ name: string; bytes: Uint8Array; handle: LocusHandle } | null> {
    const choice = await this.signedIn(() => this.deps.pick({ mode: 'open' }))
    if (choice === DECLINED || choice === null) return null
    const nodeId = choice.nodeId
    if (nodeId === undefined) {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error: open mode always names a file
      throw new TypeError('The Locus picker answered an open without a file')
    }
    const read = await this.signedIn(() => readFile(nodeId))
    if (read === DECLINED) return null
    this.newIn = null
    return {
      name: choice.name,
      bytes: read.bytes,
      handle: { kind: 'locus', nodeId, folderId: choice.folderId, parentId: choice.parentId, revision: read.revision },
    }
  }

  /**
   * Sends a save's write, again with the same body while Locus is unavailable,
   * busy or throttling, up to `WRITE_ATTEMPTS` sends. Returns the JSON answer.
   */
  private async write(path: string, method: 'PUT' | 'POST', body: Record<string, unknown>): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await locusFetch(path, {
          method,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body),
        })
        return (await res.json()) as unknown
      } catch (err) {
        const retryable = err instanceof UnavailableError || err instanceof BusyError || err instanceof RateLimitedError
        if (!retryable || attempt >= WRITE_ATTEMPTS) throw err
        await sleep(err instanceof RateLimitedError ? err.retryAfter * 1000 : WRITE_RETRY_BACKOFF_MS)
      }
    }
  }

  /** Runs `step`; when it needs a sign-in, asks for one and runs it again. */
  private async signedIn<T>(step: () => Promise<T>): Promise<T | typeof DECLINED> {
    for (;;) {
      try {
        return await step()
      } catch (err) {
        if (!(err instanceof SignInRequiredError)) throw err
        if (!(await this.deps.requestSignIn())) return DECLINED
      }
    }
  }
}

/** A model's bytes, the revision they are, its name and where it sits, from
 *  `GET files/{nodeId}`. `folderId` is null when Locus does not say. */
async function readFile(nodeId: string): Promise<{
  bytes: Uint8Array
  revision: string
  name: string
  folderId: string | null
  parentId: string | null
}> {
  const res = await locusFetch(`/files/${encodeURIComponent(nodeId)}`)
  /* oxlint-disable lingui/no-unlocalized-strings -- header names and log text */
  const revision = res.headers.get('X-Revision')
  if (revision === null || revision === '') {
    throw new LocusRequestError(res.status, 'Locus answered the model without its revision')
  }
  const folderId = res.headers.get('X-Folder')
  const parentId = res.headers.get('X-Parent')
  return {
    bytes: new Uint8Array(await res.arrayBuffer()),
    revision,
    name: res.headers.get('X-Name') ?? 'Untitled.hew',
    folderId: folderId === '' ? null : folderId,
    parentId: parentId === null || parentId === '' ? null : parentId,
  }
  /* oxlint-enable lingui/no-unlocalized-strings */
}

/* oxlint-disable lingui/no-unlocalized-strings -- API paths and log text */
/** The id of the file named `name` in a folder level, from `GET folders/{id}/nodes`, matched
 *  case-insensitively as Locus matches names; null if none. */
async function fileNamed(folderId: string, parentId: string | null, name: string): Promise<string | null> {
  const query = parentId === null ? '' : `?parent=${encodeURIComponent(parentId)}`
  const res = await locusFetch(`/folders/${encodeURIComponent(folderId)}/nodes${query}`, {
    headers: { Accept: 'application/json' },
  })
  const nodes = (await res.json()) as Array<{ id: string; name: string; is_folder: boolean }>
  const wanted = name.toLowerCase()
  return nodes.find((node) => !node.is_folder && node.name.toLowerCase() === wanted)?.id ?? null
}

/** A file's newest revision, who saved it and when, from `GET files/{id}/revisions`. */
async function newestRevision(nodeId: string): Promise<{ id: string; savedAt: string | null; savedBy: string | null }> {
  const res = await locusFetch(`/files/${encodeURIComponent(nodeId)}/revisions`, { headers: { Accept: 'application/json' } })
  const newest = ((await res.json()) as { revisions?: Array<{ id?: unknown; modified_at?: unknown; saved_by?: unknown }> })
    .revisions?.[0]
  const id = newest?.id
  if (typeof id !== 'string' || id === '') throw new LocusRequestError(res.status, 'Locus answered the file without a revision')
  const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
  return { id, savedAt: text(newest?.modified_at), savedBy: text(newest?.saved_by) }
}
/* oxlint-enable lingui/no-unlocalized-strings */

function revisionOf(answer: unknown): string {
  const revision = (answer as { revision?: unknown } | null)?.revision
  if (typeof revision !== 'string' || revision === '') {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
    throw new LocusRequestError(200, 'Locus answered the save without a revision')
  }
  return revision
}

/** An import-format file from Locus. COLLADA arrives without its textures:
 *  Locus serves one file, and the import report lists what is missing. */
function importPick(name: string, bytes: Uint8Array): ImportPick {
  if (/\.(glb|gltf)$/i.test(name)) return { kind: 'gltf', name, bytes }
  if (/\.skp$/i.test(name)) return { kind: 'skp', name, bytes }
  if (/\.stl$/i.test(name)) return { kind: 'stl', name, bytes }
  if (/\.dae$/i.test(name)) return { kind: 'dae', name, bytes, images: {} }
  throw new UnsupportedFileError(name)
}
