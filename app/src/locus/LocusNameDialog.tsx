/**
 * LocusNameDialog — the first Save of a model a Locus `#new=` link started:
 * the folder is the link's, so only the name is asked for. "Choose another
 * folder…" hands the same save to the Locus picker. Escape cancels, Enter
 * saves; styled like the picker.
 */

import { useEffect, useRef, useState } from 'react'
import { Trans, useLingui } from '@lingui/react/macro'
import type { LocusPickResult } from '../io/locusFileHost'
import type { LocusFolderLevel } from './bootEntry'
import { stripKnownExtension } from '../io/docFormat'
import { isComposingKey } from '../input/keyboard'
import { CANCEL_BUTTON_STYLE, CONFIRM_BUTTON_STYLE, DIALOG_STYLE, HEADING_STYLE, OVERLAY_STYLE } from '../panels/ConfirmDialog'

interface LocusNameDialogProps {
  at: LocusFolderLevel
  suggestedName?: string
  onChoose: (result: LocusPickResult) => void
  onBrowse: () => void
  onCancel: () => void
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
  fontSize: 'var(--font-size-menu-item, 13px)',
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

const FOOTER_STYLE: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '16px' }

const BROWSE_STYLE: React.CSSProperties = { ...CANCEL_BUTTON_STYLE, marginRight: 'auto' }

const CONFIRM_DISABLED_STYLE: React.CSSProperties = { ...CONFIRM_BUTTON_STYLE, opacity: 0.5, cursor: 'default' }

export function LocusNameDialog({ at, suggestedName, onChoose, onBrowse, onCancel }: LocusNameDialogProps) {
  const { t } = useLingui()
  const extension = /\.skp$/i.test(suggestedName ?? '') ? '.skp' : '.hew'
  const [name, setName] = useState(() => stripKnownExtension(suggestedName ?? ''))
  const nameRef = useRef<HTMLInputElement>(null)
  const stem = stripKnownExtension(name.trim())

  useEffect(() => {
    nameRef.current?.focus()
    nameRef.current?.select()
  }, [])

  const save = (): void => {
    if (stem !== '') onChoose({ folderId: at.folderId, parentId: at.parentId, name: stem + extension })
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (isComposingKey(e.nativeEvent)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    } else if (e.key === 'Enter' && e.target === nameRef.current) {
      e.preventDefault()
      save()
    }
  }

  const heading = t`Save to Locus`
  return (
    <div style={OVERLAY_STYLE} onClick={onCancel}>
      <div
        style={DIALOG_STYLE}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
      >
        <div style={HEADING_STYLE}>{heading}</div>
        <label style={FIELD_STYLE}>
          <input
            ref={nameRef}
            style={INPUT_STYLE}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label={t`Name`}
          />
          <span>{extension}</span>
        </label>
        <div style={FOOTER_STYLE}>
          <button type="button" style={BROWSE_STYLE} onClick={onBrowse}>
            <Trans>Choose another folder…</Trans>
          </button>
          <button type="button" style={CANCEL_BUTTON_STYLE} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </button>
          <button
            type="button"
            style={stem === '' ? CONFIRM_DISABLED_STYLE : CONFIRM_BUTTON_STYLE}
            disabled={stem === ''}
            title={stem === '' ? t`Name the model` : undefined}
            onClick={save}
          >
            <Trans>Save</Trans>
          </button>
        </div>
      </div>
    </div>
  )
}
