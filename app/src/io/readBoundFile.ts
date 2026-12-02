/**
 * Revert to Saved's read: the bytes of the file a document is bound to, and
 * the ref to bind the reverted document to. A Locus file is read through its
 * host and moves to the revision read, so the next save starts from it; a
 * desktop path or a web file handle is read directly and keeps its ref.
 * Null when the person cancels a step the read needs (a Locus sign-in).
 */

import { t } from '@lingui/core/macro'
import type { FileHost, FileRef } from './fileHost'
import { isLocusHandle } from './locusHandle'

export async function readBoundFile(
  host: FileHost,
  ref: FileRef,
): Promise<{ bytes: Uint8Array; ref: FileRef } | null> {
  if (isLocusHandle(ref.handle)) {
    if (host.reread === undefined) throw new Error(t`This file can't be read again from Locus here.`)
    return host.reread(ref)
  }
  if (typeof ref.handle === 'string') {
    const { invoke } = await import('@tauri-apps/api/core')
    return { bytes: new Uint8Array(await invoke<ArrayBuffer>('read_file', { path: ref.handle })), ref }
  }
  // A web file handle: a person's click on Revert is the gesture a
  // permission prompt needs.
  const handle = ref.handle as {
    getFile: () => Promise<File>
    queryPermission?: (d: { mode: 'read' }) => Promise<PermissionState>
    requestPermission?: (d: { mode: 'read' }) => Promise<PermissionState>
  }
  if (handle.queryPermission !== undefined && (await handle.queryPermission({ mode: 'read' })) !== 'granted') {
    await handle.requestPermission?.({ mode: 'read' })
  }
  return { bytes: new Uint8Array(await (await handle.getFile()).arrayBuffer()), ref }
}
