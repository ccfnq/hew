/**
 * The handle of a document that lives in Locus. Kept free of imports so code
 * every build carries (documentSession, App) can recognise one without
 * pulling in the Locus client.
 */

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
