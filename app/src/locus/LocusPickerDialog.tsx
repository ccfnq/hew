/**
 * LocusPickerDialog — where the Locus build's Open and Save As point: a job,
 * opportunity or variation, one of its folders (Client Files, Course of
 * Construction) and a place in that folder's tree. Open lists folders and
 * the model files Locus serves and answers the file picked; Save lists
 * folders only, with a name field, and answers the folder and the name.
 *
 * The owner list is Locus's `GET owners`, searched as the person types
 * (`SEARCH_DEBOUNCE_MS` after the last key); an empty search lists the
 * newest. A folder level is `GET folders/{id}/nodes`. A listing that needs a
 * sign-in asks through `requestSignIn` (the "Sign in to Locus" prompt) and
 * lists again once the person has signed in.
 *
 * The last folder chosen is remembered (`RECENT_FOLDER_KEY`) and the picker
 * opens there next time, falling back to the owner list when that folder no
 * longer lists.
 *
 * Escape cancels; Enter opens the selected row (or, in Save, saves) once the
 * list on screen answers what was typed; the arrow keys move the selection;
 * the breadcrumbs go back up. Focus starts in the search, the name (Save) or
 * the list (a restored folder), Tab stays inside the dialog, and focus goes
 * back where it was on close. Styled like ConfirmDialog.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Trans, useLingui } from '@lingui/react/macro'
import type { LocusPickOptions, LocusPickResult } from '../io/locusFileHost'
import { stripKnownExtension } from '../io/docFormat'
import { formatRelativeTime, intlLocale } from '../i18n/format'
import { isComposingKey } from '../input/keyboard'
import { CubeGlyph, FolderGlyph, SearchGlyph } from '../panels/library/icons'
import {
  CANCEL_BUTTON_STYLE,
  CONFIRM_BUTTON_STYLE,
  DIALOG_STYLE as CONFIRM_DIALOG_STYLE,
  HEADING_STYLE,
  OVERLAY_STYLE,
} from '../panels/ConfirmDialog'
import { ForbiddenError, LocusRequestError, SignInRequiredError, locusFetch } from './api'

/** How long the owner search waits after the last key before asking Locus. */
export const SEARCH_DEBOUNCE_MS = 250
/** Where the last folder chosen is remembered. */
export const RECENT_FOLDER_KEY = 'hew.locus.recentFolder'

/** A job, opportunity or variation and the folders the user may see, from `GET owners`. */
export interface LocusOwner {
  type: string
  id: string | number
  label: string
  folders: Array<{ id: string; scope: string }>
}

/** One entry of a folder level, from `GET folders/{id}/nodes`. */
export interface LocusNode {
  id: string
  name: string
  is_folder: boolean
  modified_at: string | null
}

interface Crumb {
  id: string
  name: string
}

/** Where the picker is: the owner list (null), or a level of one owner's folder. */
type Place = { owner: LocusOwner; folderId: string; trail: Crumb[]; recent?: boolean } | null

type Row = { kind: 'owner'; owner: LocusOwner } | { kind: 'node'; node: LocusNode }

type Listing =
  | { state: 'loading' }
  | { state: 'ready'; rows: Row[] }
  | { state: 'error'; error: unknown }

interface LocusPickerDialogProps extends LocusPickOptions {
  onChoose: (result: LocusPickResult) => void
  onCancel: () => void
  /** The "Sign in to Locus" prompt: true once the person has signed in. */
  requestSignIn: () => Promise<boolean>
}

/** The folder level a place lists: its last breadcrumb, or the folder's root (null). */
function parentOf(place: NonNullable<Place>): string | null {
  return place.trail.length === 0 ? null : place.trail[place.trail.length - 1].id
}

/* oxlint-disable lingui/no-unlocalized-strings -- API paths */
async function listOwners(search: string): Promise<LocusOwner[]> {
  const query = search === '' ? '' : `?search=${encodeURIComponent(search)}`
  const res = await locusFetch(`/owners${query}`, { headers: { Accept: 'application/json' } })
  return (await res.json()) as LocusOwner[]
}

async function listNodes(folderId: string, parentId: string | null): Promise<LocusNode[]> {
  const query = parentId === null ? '' : `?parent=${encodeURIComponent(parentId)}`
  const res = await locusFetch(`/folders/${encodeURIComponent(folderId)}/nodes${query}`, {
    headers: { Accept: 'application/json' },
  })
  return (await res.json()) as LocusNode[]
}
/* oxlint-enable lingui/no-unlocalized-strings */

function readRecent(): Place {
  try {
    const raw = localStorage.getItem(RECENT_FOLDER_KEY)
    if (raw === null) return null
    const saved = JSON.parse(raw) as { owner?: LocusOwner; folderId?: unknown; trail?: unknown }
    const owner = saved.owner
    if (
      owner === undefined ||
      typeof owner.label !== 'string' ||
      !Array.isArray(owner.folders) ||
      typeof saved.folderId !== 'string' ||
      !Array.isArray(saved.trail)
    ) {
      return null
    }
    return { owner, folderId: saved.folderId, trail: saved.trail as Crumb[], recent: true }
  } catch {
    return null
  }
}

function writeRecent(place: Place): void {
  try {
    if (place === null) localStorage.removeItem(RECENT_FOLDER_KEY)
    else localStorage.setItem(RECENT_FOLDER_KEY, JSON.stringify({ owner: place.owner, folderId: place.folderId, trail: place.trail }))
  } catch {
    /* storage unavailable: the picker opens on the owner list next time */
  }
}

/** `.hew` or `.skp`: the extension Save As already chose, carried by the suggested name. */
export function saveExtension(suggestedName: string | undefined): string {
  return /\.skp$/i.test(suggestedName ?? '') ? '.skp' : '.hew'
}

/** The file name a typed name saves as, with `extension`; null when nothing was typed. */
export function savedName(typed: string, extension: string): string | null {
  const stem = stripKnownExtension(typed.trim())
  return stem === '' ? null : stem + extension
}

const DAY_MS = 24 * 3600 * 1000

/** A row's modified time: "3 hours ago" within a day, else the day it was. */
function modifiedLabel(atMs: number, now: number): string {
  if (now - atMs < DAY_MS) return formatRelativeTime(atMs, now)
  return new Date(atMs).toLocaleDateString(intlLocale(), { day: 'numeric', month: 'short', year: 'numeric' })
}

/** What Tab moves between inside the dialog, in document order. */
// oxlint-disable-next-line lingui/no-unlocalized-strings -- CSS selector
const TABBABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** ConfirmDialog's card, wide enough for a folder listing. */
const DIALOG_STYLE: React.CSSProperties = {
  ...CONFIRM_DIALOG_STYLE,
  width: '560px',
  minWidth: 0,
  maxWidth: 'calc(100vw - 32px)',
}

const FIELD_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  padding: '4px 8px',
  background: 'var(--surface-input, #444)',
  border: '1px solid var(--border-strong, transparent)',
  borderRadius: 'var(--radius-control, 4px)',
  color: 'var(--text-tertiary, #ccc)',
}

const INPUT_STYLE: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  background: 'transparent',
  border: 'none',
  outline: 'none',
  color: 'var(--text-primary, #eee)',
  fontSize: 'var(--font-size-menu-item, 13px)',
  fontFamily: 'var(--font-family-ui, system-ui, sans-serif)',
  padding: '2px 0',
}

const GLYPH_STYLE: React.CSSProperties = { width: '14px', height: '14px', flex: 'none', display: 'inline-flex' }

const CRUMBS_STYLE: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '4px',
  fontSize: 'var(--font-size-body, 13px)',
  marginBottom: '8px',
}

const CRUMB_STYLE: React.CSSProperties = {
  background: 'none',
  border: 'none',
  padding: '2px 4px',
  color: 'var(--accent-base, #6a8ece)',
  fontSize: 'inherit',
  fontFamily: 'inherit',
  cursor: 'pointer',
}

const CRUMB_HERE_STYLE: React.CSSProperties = { padding: '2px 4px', color: 'var(--text-primary, #eee)' }

const TABS_STYLE: React.CSSProperties = { display: 'flex', gap: '6px', marginBottom: '8px' }

const TAB_STYLE: React.CSSProperties = { ...CANCEL_BUTTON_STYLE, padding: '4px 12px' }

const TAB_ON_STYLE: React.CSSProperties = { ...CONFIRM_BUTTON_STYLE, padding: '4px 12px', border: '1px solid transparent' }

const LIST_STYLE: React.CSSProperties = {
  height: '280px',
  overflowY: 'auto',
  border: '1px solid var(--border-strong, #4a4a4a)',
  borderRadius: 'var(--radius-control, 4px)',
  background: 'var(--surface-input, #333)',
}

const ROW_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  padding: '6px 10px',
  fontSize: 'var(--font-size-menu-item, 13px)',
  color: 'var(--text-primary, #eee)',
  cursor: 'pointer',
}

const ROW_SELECTED_STYLE: React.CSSProperties = {
  ...ROW_STYLE,
  background: 'var(--accent-base, #3a5e9e)',
  color: 'var(--accent-text-strong, #fff)',
}

const ROW_NAME_STYLE: React.CSSProperties = { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

const ROW_META_STYLE: React.CSSProperties = { flex: 'none', fontSize: 'var(--font-size-body, 12px)', opacity: 0.75 }

const NOTICE_STYLE: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '10px',
  height: '100%',
  padding: '0 24px',
  textAlign: 'center',
  fontSize: 'var(--font-size-body, 13px)',
  color: 'var(--text-tertiary, #ccc)',
}

const NAME_ROW_STYLE: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '12px' }

const NAME_LABEL_STYLE: React.CSSProperties = { fontSize: 'var(--font-size-menu-item, 13px)', color: 'var(--text-primary, #eee)' }

const FOOTER_STYLE: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '16px' }

const HINT_STYLE: React.CSSProperties = { flex: 1, fontSize: 'var(--font-size-body, 12px)', color: 'var(--text-tertiary, #ccc)' }

const CONFIRM_DISABLED_STYLE: React.CSSProperties = { ...CONFIRM_BUTTON_STYLE, opacity: 0.5, cursor: 'default' }

/** The name a model saves under, with its extension beside it; shared by every Locus save prompt. */
export function LocusNameField({
  inputRef,
  value,
  onChange,
  extension,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  value: string
  onChange: (value: string) => void
  extension: string
}) {
  const { t } = useLingui()
  return (
    <label style={NAME_ROW_STYLE}>
      <span style={NAME_LABEL_STYLE}>
        <Trans>Name</Trans>
      </span>
      <span style={{ ...FIELD_STYLE, flex: 1 }}>
        <input
          ref={inputRef}
          style={INPUT_STYLE}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          data-locus-name=""
          aria-label={t`Name`}
        />
        <span style={{ fontSize: 'var(--font-size-menu-item, 13px)' }}>{extension}</span>
      </span>
    </label>
  )
}

export function LocusPickerDialog({ mode, suggestedName, onChoose, onCancel, requestSignIn }: LocusPickerDialogProps) {
  const { t } = useLingui()
  const saving = mode === 'save'
  const extension = saveExtension(suggestedName)

  const [place, setPlace] = useState<Place>(readRecent)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [name, setName] = useState(() => stripKnownExtension(suggestedName ?? ''))
  const [listing, setListing] = useState<Listing>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [selected, setSelected] = useState<number | null>(null)
  /** The sign-in prompt is up over the picker: its keys are the prompt's. */
  const signingInRef = useRef(false)
  // Read during the first render, before anything in the dialog takes focus.
  const [returnFocus] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null))
  const dialogRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const uid = useId()
  const optionId = (i: number): string => `${uid}-option-${i}`
  const panelId = `${uid}-panel`

  useEffect(() => {
    if (search === query) return
    const timer = setTimeout(() => setQuery(search), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [search, query])

  const parentId = place === null ? null : parentOf(place)
  const listingKey = place === null ? `owners:${query}` : `nodes:${place.folderId}:${parentId ?? ''}`

  // What the listing reads, as of the render that changed `listingKey`.
  const latest = useRef({ place, query, saving, requestSignIn })
  latest.current = { place, query, saving, requestSignIn }

  useEffect(() => {
    let live = true
    const { place: here, query: search, saving: foldersOnly } = latest.current
    setListing({ state: 'loading' })
    setSelected(here === null ? 0 : null)
    const load = async (): Promise<Row[]> => {
      if (here === null) return (await listOwners(search)).map((owner) => ({ kind: 'owner', owner }))
      const nodes = await listNodes(here.folderId, parentOf(here))
      return nodes.filter((node) => !foldersOnly || node.is_folder).map((node) => ({ kind: 'node', node }))
    }
    load().then(
      (rows) => {
        if (live) setListing({ state: 'ready', rows })
      },
      async (error: unknown) => {
        if (!live) return
        if (error instanceof SignInRequiredError) {
          signingInRef.current = true
          const signedIn = await latest.current.requestSignIn()
          signingInRef.current = false
          if (!live) return
          if (signedIn) setAttempt((n) => n + 1)
          else setListing({ state: 'error', error })
          return
        }
        if (here?.recent === true) {
          // The remembered folder no longer lists: start from the owners.
          writeRecent(null)
          setPlace(null)
          return
        }
        setListing({ state: 'error', error })
      },
    )
    return () => {
      live = false
    }
    // `listingKey` names what is listed; `attempt` lists it again.
  }, [listingKey, attempt])

  useEffect(() => () => returnFocus?.focus(), [returnFocus])

  // Focus starts where the person types or reads: the search on the owner
  // list, the name when saving, else the list. Moving between the owner list
  // and a folder moves it there again, as does a level change that took the
  // focused control away (a breadcrumb that is now the current place).
  const atOwners = place === null
  const wasAtOwners = useRef<boolean | null>(null)
  useEffect(() => {
    const moved = wasAtOwners.current !== atOwners
    wasAtOwners.current = atOwners
    const active = document.activeElement
    if (!moved && active !== null && active !== document.body && dialogRef.current?.contains(active)) return
    const target = atOwners ? searchRef.current : saving ? nameRef.current : listRef.current
    target?.focus()
  }, [listingKey, atOwners, saving])

  const rows = listing.state === 'ready' ? listing.rows : []
  /** The rows on screen answer what was typed: Enter may act on them. */
  const listed = listing.state === 'ready' && (place !== null || query === search)
  const inFolder = place !== null
  const fileName = savedName(name, extension)

  const choose = useCallback(
    (result: LocusPickResult, at: Place) => {
      writeRecent(at)
      onChoose(result)
    },
    [onChoose],
  )

  const save = useCallback(() => {
    if (place === null || fileName === null) return
    choose({ folderId: place.folderId, parentId, name: fileName }, place)
  }, [place, parentId, fileName, choose])

  const activate = useCallback(
    (row: Row) => {
      if (row.kind === 'owner') {
        const first = row.owner.folders[0]
        if (first !== undefined) setPlace({ owner: row.owner, folderId: first.id, trail: [] })
        return
      }
      if (place === null) return
      const { node } = row
      if (node.is_folder) {
        setPlace({ owner: place.owner, folderId: place.folderId, trail: [...place.trail, { id: node.id, name: node.name }] })
      } else if (!saving) {
        choose({ folderId: place.folderId, parentId, nodeId: node.id, name: node.name }, place)
      }
    },
    [place, parentId, saving, choose],
  )

  const selectedRow = selected === null ? undefined : rows[selected]
  const pickedFile = !saving && selectedRow?.kind === 'node' && !selectedRow.node.is_folder ? selectedRow : undefined

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (signingInRef.current || isComposingKey(e)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (rows.length === 0) return
        e.preventDefault()
        const step = e.key === 'ArrowDown' ? 1 : -1
        setSelected((at) => (at === null ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + step))))
      } else if (e.key === 'Enter') {
        // A focused button (a breadcrumb, Cancel, Open) handles its own Enter.
        if (e.target instanceof HTMLButtonElement) return
        e.preventDefault()
        e.stopPropagation()
        const naming = e.target instanceof HTMLElement && e.target.dataset.locusName !== undefined
        if (saving && naming) save()
        else if (!listed) return
        else if (selectedRow !== undefined) activate(selectedRow)
        else if (saving) save()
      }
    },
    [onCancel, rows.length, saving, selectedRow, save, activate, listed],
  )

  const trapTab = (e: React.KeyboardEvent): void => {
    if (e.key !== 'Tab' || dialogRef.current === null) return
    const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(TABBABLE))
    if (items.length === 0) return
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  useEffect(() => {
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [handleKeyDown])

  const scopeLabel = (scope: string): string => {
    switch (scope) {
      case 'clients':
        return t`Client Files`
      case 'coc':
        return t`Course of Construction`
      default:
        return scope
    }
  }

  const ownerKind = (type: string): string => {
    switch (type) {
      case 'job':
        return t`Job`
      case 'opportunity':
        return t`Opportunity`
      case 'variation':
        return t`Variation`
      default:
        return type
    }
  }

  const errorText = (error: unknown): string => {
    if (error instanceof SignInRequiredError) return t`Sign in to Locus to see its folders.`
    if (error instanceof ForbiddenError) return error.message
    if (error instanceof LocusRequestError) {
      const reason = error.message
      return t`Locus could not list this: ${reason}`
    }
    return t`Locus could not be reached.`
  }

  const emptyText = (): string => {
    if (place === null) return query === '' ? t`You have no jobs with folders yet` : t`No jobs match`
    return saving ? t`This folder has no subfolders` : t`This folder has no models`
  }

  const now = Date.now()
  const hasTabs = place !== null && place.owner.folders.length > 1
  const currentScope = place?.owner.folders.find((folder) => folder.id === place.folderId)?.scope
  const currentScopeLabel = currentScope === undefined ? undefined : scopeLabel(currentScope)
  const heading = saving ? t`Save to Locus` : t`Open from Locus`
  const confirmDisabled = saving ? !inFolder || fileName === null : pickedFile === undefined
  const confirmReason = saving
    ? !inFolder
      ? t`Choose a job folder to save in`
      : t`Name the model`
    : t`Choose a model to open`

  return (
    <div style={OVERLAY_STYLE} onClick={onCancel}>
      <div
        ref={dialogRef}
        style={DIALOG_STYLE}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={trapTab}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
      >
        <div style={HEADING_STYLE}>{heading}</div>

        <nav style={CRUMBS_STYLE} aria-label={t`Location`}>
          {place === null ? (
            <span style={CRUMB_HERE_STYLE}>
              <Trans>Jobs</Trans>
            </span>
          ) : (
            <>
              <button type="button" style={CRUMB_STYLE} onClick={() => setPlace(null)}>
                <Trans>Jobs</Trans>
              </button>
              <span aria-hidden="true">›</span>
              {place.trail.length === 0 ? (
                <span style={CRUMB_HERE_STYLE}>{place.owner.label}</span>
              ) : (
                <button
                  type="button"
                  style={CRUMB_STYLE}
                  onClick={() => setPlace({ owner: place.owner, folderId: place.folderId, trail: [] })}
                >
                  {place.owner.label}
                </button>
              )}
              {place.trail.map((crumb, i) => (
                <span key={crumb.id} style={{ display: 'contents' }}>
                  <span aria-hidden="true">›</span>
                  {i === place.trail.length - 1 ? (
                    <span style={CRUMB_HERE_STYLE}>{crumb.name}</span>
                  ) : (
                    <button
                      type="button"
                      style={CRUMB_STYLE}
                      onClick={() => setPlace({ owner: place.owner, folderId: place.folderId, trail: place.trail.slice(0, i + 1) })}
                    >
                      {crumb.name}
                    </button>
                  )}
                </span>
              ))}
            </>
          )}
        </nav>

        {place === null && (
          <label style={{ ...FIELD_STYLE, marginBottom: '8px' }}>
            <span style={GLYPH_STYLE}>
              <SearchGlyph />
            </span>
            <input
              ref={searchRef}
              style={INPUT_STYLE}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t`Search jobs, opportunities and variations`}
              aria-label={t`Search jobs`}
            />
          </label>
        )}

        {hasTabs && (
          <div style={TABS_STYLE} role="tablist" aria-label={t`Folder`}>
            {place.owner.folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                role="tab"
                aria-selected={folder.id === place.folderId}
                aria-controls={panelId}
                style={folder.id === place.folderId ? TAB_ON_STYLE : TAB_STYLE}
                onClick={() => setPlace({ owner: place.owner, folderId: folder.id, trail: [] })}
              >
                {scopeLabel(folder.scope)}
              </button>
            ))}
          </div>
        )}

        {/* The panel the folder tabs control; a plain wrapper when there are none. */}
        <div id={panelId} role={hasTabs ? 'tabpanel' : undefined} aria-label={hasTabs ? currentScopeLabel : undefined}>
          <div
            ref={listRef}
            style={LIST_STYLE}
            role="listbox"
            tabIndex={0}
            aria-label={heading}
            aria-busy={listing.state === 'loading'}
            aria-activedescendant={selectedRow === undefined || selected === null ? undefined : optionId(selected)}
          >
            {listing.state === 'loading' && (
              <div style={NOTICE_STYLE}>
                <Trans>Loading…</Trans>
              </div>
            )}
            {listing.state === 'error' && (
              <div style={NOTICE_STYLE} role="alert">
                <span>{errorText(listing.error)}</span>
                <button type="button" style={CANCEL_BUTTON_STYLE} onClick={() => setAttempt((n) => n + 1)}>
                  <Trans>Try again</Trans>
                </button>
              </div>
            )}
            {listing.state === 'ready' && rows.length === 0 && <div style={NOTICE_STYLE}>{emptyText()}</div>}
            {rows.map((row, i) => {
              const key = row.kind === 'owner' ? `${row.owner.type}:${row.owner.id}` : row.node.id
              const label = row.kind === 'owner' ? row.owner.label : row.node.name
              const folder = row.kind === 'owner' || row.node.is_folder
              const modified = row.kind === 'node' && row.node.modified_at !== null ? Date.parse(row.node.modified_at) : NaN
              return (
                <div
                  key={key}
                  id={optionId(i)}
                  role="option"
                  aria-selected={selected === i}
                  ref={selected === i ? (el) => el?.scrollIntoView?.({ block: 'nearest' }) : undefined}
                  style={selected === i ? ROW_SELECTED_STYLE : ROW_STYLE}
                  onClick={() => (folder ? activate(row) : setSelected(i))}
                  onDoubleClick={() => activate(row)}
                >
                  <span style={GLYPH_STYLE}>{folder ? <FolderGlyph /> : <CubeGlyph />}</span>
                  <span style={ROW_NAME_STYLE}>{label}</span>
                  {row.kind === 'owner' && <span style={ROW_META_STYLE}>{ownerKind(row.owner.type)}</span>}
                  {Number.isFinite(modified) && <span style={ROW_META_STYLE}>{modifiedLabel(modified, now)}</span>}
                </div>
              )
            })}
          </div>
        </div>

        {saving && <LocusNameField inputRef={nameRef} value={name} onChange={setName} extension={extension} />}

        <div style={FOOTER_STYLE}>
          <span style={HINT_STYLE}>{confirmDisabled ? confirmReason : ''}</span>
          <button type="button" style={CANCEL_BUTTON_STYLE} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </button>
          <button
            type="button"
            style={confirmDisabled ? CONFIRM_DISABLED_STYLE : CONFIRM_BUTTON_STYLE}
            disabled={confirmDisabled}
            title={confirmDisabled ? confirmReason : undefined}
            onClick={() => {
              if (saving) save()
              else if (pickedFile !== undefined) activate(pickedFile)
            }}
          >
            {saving ? t`Save` : t`Open`}
          </button>
        </div>
      </div>
    </div>
  )
}
