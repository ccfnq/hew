import { describe, expect, it, vi } from 'vitest'
import { SIGN_IN_ATTEMPT_KEY, STASHED_HASH_KEY, clearBootHash, parseBootEntry, restoreStashedHash } from './bootEntry'

const ULID = '01JABCDEFGHJKMNPQRSTVWXYZ0'

describe('parseBootEntry', () => {
  it('reads #open=<node>', () => {
    expect(parseBootEntry(`#open=${ULID}`)).toEqual({ kind: 'open', nodeId: ULID })
  })

  it('reads #new=<folder>/<node>, and an empty node as the folder top', () => {
    expect(parseBootEntry('#new=f1/p_2')).toEqual({ kind: 'new', folderId: 'f1', parentId: 'p_2' })
    expect(parseBootEntry('#new=f1/')).toEqual({ kind: 'new', folderId: 'f1', parentId: null })
  })

  it.each([
    '',
    '#open=',
    '#open=../x',
    '#open=a%2Fb',
    `#open=${'a'.repeat(65)}`,
    '#open=a b',
    '#new=f1',
    '#new=/p1',
    '#new=f1/p 1',
    '#new=f1/p1/x',
    '#shop',
    '#recv=abc',
  ])('ignores %j', (hash) => {
    expect(parseBootEntry(hash)).toBeNull()
  })
})

function fakeWindow(hash: string, stash: Record<string, string>, opts: { throwing?: boolean } = {}) {
  const store = new Map(Object.entries(stash))
  const replaceState = vi.fn()
  const storage = {
    getItem: (k: string) => {
      if (opts.throwing === true) throw new Error('blocked')
      return store.get(k) ?? null
    },
    removeItem: (k: string) => {
      if (opts.throwing === true) throw new Error('blocked')
      store.delete(k)
    },
  }
  return {
    win: {
      location: { pathname: '/', search: '', hash } as Location,
      history: { state: null, replaceState } as unknown as History,
      sessionStorage: storage as unknown as Storage,
    },
    store,
    replaceState,
  }
}

describe('restoreStashedHash', () => {
  it('puts the stashed fragment in the address in preference to the one there, and removes it', () => {
    const { win, store, replaceState } = fakeWindow('#open=other', { [STASHED_HASH_KEY]: '#open=n1' })
    restoreStashedHash(win)
    expect(replaceState).toHaveBeenCalledWith(null, '', '/#open=n1')
    expect(store.has(STASHED_HASH_KEY)).toBe(false)
  })

  it('spends the sign-in loop guard', () => {
    const { win, store, replaceState } = fakeWindow('', { [SIGN_IN_ATTEMPT_KEY]: '1' })
    restoreStashedHash(win)
    expect(store.has(SIGN_IN_ATTEMPT_KEY)).toBe(false)
    expect(replaceState).not.toHaveBeenCalled()
  })

  it('leaves the address alone when storage throws', () => {
    const { win, replaceState } = fakeWindow('#open=n1', {}, { throwing: true })
    expect(() => restoreStashedHash(win)).not.toThrow()
    expect(replaceState).not.toHaveBeenCalled()
  })
})

describe('clearBootHash', () => {
  it('drops the fragment and keeps the path and query', () => {
    const { win, replaceState } = fakeWindow('#open=n1', {})
    ;(win.location as { search: string }).search = '?x=1'
    clearBootHash(win)
    expect(replaceState).toHaveBeenCalledWith(null, '', '/?x=1')
  })
})
