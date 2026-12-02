/**
 * The links Locus opens the editor with, read from the address's fragment:
 * `#open=<node id>` opens that model, and `#new=<folder id>/<node id>` starts
 * a new one whose first Save goes to that folder level (an empty node id is
 * the folder's top). An id outside `LOCUS_ID` is not a link.
 *
 * The host's sign-in round trip loses the fragment, so it stashes it in
 * `sessionStorage[STASHED_HASH_KEY]`; `restoreStashedHash` puts it back in
 * the address before anything reads it. The host's cookies-blocked loop
 * guard, `sessionStorage[SIGN_IN_ATTEMPT_KEY]`, is spent once the editor is
 * served: `restoreStashedHash` removes it too.
 */

/* oxlint-disable lingui/no-unlocalized-strings -- storage keys and URL syntax */
export const STASHED_HASH_KEY = 'hew:hash'
export const SIGN_IN_ATTEMPT_KEY = 'hew:attempt'
/* oxlint-enable lingui/no-unlocalized-strings */

/** A Locus folder or file id. */
export const LOCUS_ID = /^[0-9A-Za-z_-]{1,64}$/

/** Where a new model's first Save goes: a folder and the level in it (null = its top). */
export interface LocusFolderLevel {
  folderId: string
  parentId: string | null
}

export type BootEntry = { kind: 'open'; nodeId: string } | ({ kind: 'new' } & LocusFolderLevel)

/** The Locus link a fragment carries, or null. */
export function parseBootEntry(hash: string): BootEntry | null {
  const open = /^#open=([^&/]*)$/.exec(hash)
  if (open !== null) return LOCUS_ID.test(open[1]) ? { kind: 'open', nodeId: open[1] } : null
  const created = /^#new=([^&/]*)\/([^&/]*)$/.exec(hash)
  if (created === null || !LOCUS_ID.test(created[1])) return null
  if (created[2] !== '' && !LOCUS_ID.test(created[2])) return null
  return { kind: 'new', folderId: created[1], parentId: created[2] === '' ? null : created[2] }
}

/**
 * Puts a fragment stashed by the host's sign-in back in the address, in
 * preference to the one there, and spends the sign-in loop guard. Storage
 * that throws (blocked, private mode) leaves the address as it is.
 */
export function restoreStashedHash(win: Pick<Window, 'location' | 'history' | 'sessionStorage'>): void {
  let stashed: string | null = null
  try {
    const storage = win.sessionStorage
    stashed = storage.getItem(STASHED_HASH_KEY)
    storage.removeItem(STASHED_HASH_KEY)
    storage.removeItem(SIGN_IN_ATTEMPT_KEY)
  } catch {
    return
  }
  if (stashed === null || stashed === '') return
  const hash = stashed.startsWith('#') ? stashed : `#${stashed}`
  win.history.replaceState(win.history.state, '', `${win.location.pathname}${win.location.search}${hash}`)
}

/** Takes the link out of the address, so a reload does not follow it again. */
export function clearBootHash(win: Pick<Window, 'location' | 'history'>): void {
  win.history.replaceState(win.history.state, '', `${win.location.pathname}${win.location.search}`)
}
