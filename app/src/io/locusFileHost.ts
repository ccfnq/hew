/**
 * LocusFileHost — the web build's file host under `VITE_HEW_LOCUS=1`: Open,
 * Save and Save As read and write models in Locus's job folders through
 * `locus/api.ts`, never the browser's disk pickers.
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
 */

import type { DocFormat, ExportFileType, FileHost, FileRef, ImportPick, OpenPick } from './fileHost'
import { UnsupportedFileError } from './fileHost'
import { nameForFormat } from './docFormat'
import {
  BusyError,
  LocusRequestError,
  RateLimitedError,
  SignInRequiredError,
  UnavailableError,
  locusFetch,
  uploadModel,
} from '../locus/api'

/** Where a document lives in Locus: the file, the folder that holds it, and
 *  the revision its bytes are. Never a string: Hew reads a string handle as
 *  a desktop path. */
export interface LocusHandle {
  kind: 'locus'
  nodeId: string
  folderId: string
  /** The sub-folder of `folderId` the file sits in, or null at its root. */
  parentId: string | null
  revision: string
}

export function isLocusHandle(handle: unknown): handle is LocusHandle {
  return typeof handle === 'object' && handle !== null && (handle as { kind?: unknown }).kind === 'locus'
}

/** What the Locus picker is asked for: a file to open, or where to save. */
export interface LocusPickOptions {
  mode: 'open' | 'save'
  /** Save mode: the name the name field starts with. */
  suggestedName?: string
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The person declined to sign in: the operation ends as a cancel. */
const DECLINED = Symbol('declined')

export class LocusFileHost implements FileHost {
  private readonly deps: LocusFileHostDeps

  constructor(deps: LocusFileHostDeps) {
    this.deps = deps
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
    const upload = await this.signedIn(() => uploadModel(new Uint8Array(bytes), ref.name))
    if (upload === DECLINED) return null
    const answer = await this.signedIn(() =>
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- HTTP method
      this.write(`/files/${encodeURIComponent(handle.nodeId)}`, 'PUT', { upload, base_revision: handle.revision }),
    )
    if (answer === DECLINED) return null
    return { ...ref, handle: { ...handle, revision: revisionOf(answer) } }
  }

  async saveAs(bytes: Uint8Array, suggestedName: string, format: DocFormat = 'hew'): Promise<FileRef | null> {
    const created = await this.create(bytes, nameForFormat(suggestedName, format))
    if (created === null) return null
    return { name: created.name, format, handle: created.handle }
  }

  async exportBinary(bytes: Uint8Array, suggestedName: string, fileType: ExportFileType): Promise<string | null> {
    const dotExt = '.' + fileType.ext
    const name = suggestedName.endsWith(dotExt) ? suggestedName : suggestedName + dotExt
    const created = await this.create(bytes, name)
    return created?.name ?? null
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
    const target = await this.signedIn(() => this.deps.pick({ mode: 'save', suggestedName }))
    if (target === DECLINED || target === null) return null
    const upload = await this.signedIn(() => uploadModel(new Uint8Array(bytes), target.name))
    if (upload === DECLINED) return null
    const answer = await this.signedIn(() =>
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- HTTP method
      this.write(`/folders/${encodeURIComponent(target.folderId)}/files`, 'POST', {
        upload,
        parent: target.parentId,
        name: target.name,
      }),
    )
    if (answer === DECLINED) return null
    const { id } = answer as { id?: unknown }
    if (typeof id !== 'string' || id === '') {
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
      throw new LocusRequestError(201, 'Locus answered the new file without an id')
    }
    return {
      name: target.name,
      handle: { kind: 'locus', nodeId: id, folderId: target.folderId, parentId: target.parentId, revision: revisionOf(answer) },
    }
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

/** A model's bytes and the revision they are, from `GET files/{nodeId}`. */
async function readFile(nodeId: string): Promise<{ bytes: Uint8Array; revision: string }> {
  const res = await locusFetch(`/files/${encodeURIComponent(nodeId)}`)
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name
  const revision = res.headers.get('X-Revision')
  if (revision === null || revision === '') {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
    throw new LocusRequestError(res.status, 'Locus answered the model without its revision')
  }
  return { bytes: new Uint8Array(await res.arrayBuffer()), revision }
}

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
