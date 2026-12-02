/**
 * StaleSaveDialog — a Save that Locus refused because someone else saved the
 * model since this window opened it (`StaleSaveError`). Nothing is
 * overwritten: the person opens their version in a new tab, saves this one
 * as a copy beside it, or cancels and keeps editing.
 *
 * Escape cancels, as in ConfirmDialog, whose look it shares.
 */

import { useCallback, useEffect } from 'react'
import { t } from '@lingui/core/macro'
import { Trans } from '@lingui/react/macro'
import { isComposingKey } from '../input/keyboard'
import type { StaleSaveError } from '../locus/api'
import {
  BODY_STYLE,
  BUTTON_ROW_STYLE,
  CANCEL_BUTTON_STYLE,
  CONFIRM_BUTTON_STYLE,
  DIALOG_STYLE,
  HEADING_STYLE,
  OVERLAY_STYLE,
} from './ConfirmDialog'

interface StaleSaveDialogProps {
  error: StaleSaveError
  onSaveCopy: () => void
  onCancel: () => void
}

/** When the newer revision was saved, in the reader's locale: the time today, else the date and time. */
function savedWhen(iso: string): string | null {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return null
  const today = at.toDateString() === new Date().toDateString()
  return today
    ? at.toLocaleTimeString(undefined, { timeStyle: 'short' })
    : at.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
}

export function StaleSaveDialog({ error, onSaveCopy, onCancel }: StaleSaveDialogProps) {
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (isComposingKey(e)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }
    },
    [onCancel],
  )
  useEffect(() => {
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [handleKeyDown])

  const who = error.savedBy
  const time = error.savedAt === null ? null : savedWhen(error.savedAt)
  const body =
    who === null
      ? time === null
        ? t`Someone else saved this model since you opened it.`
        : t`Someone else saved this model at ${time} since you opened it.`
      : time === null
        ? t`${who} saved this model since you opened it.`
        : t`${who} saved this model at ${time} since you opened it.`
  const heading = t`This model was saved by someone else`
  const openUrl = error.openUrl

  return (
    <div style={OVERLAY_STYLE} onClick={onCancel}>
      <div style={DIALOG_STYLE} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={heading}>
        <div style={HEADING_STYLE}>{heading}</div>
        <div style={BODY_STYLE}>{body}</div>
        <div style={BUTTON_ROW_STYLE}>
          <button style={CANCEL_BUTTON_STYLE} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </button>
          <button
            style={CANCEL_BUTTON_STYLE}
            disabled={openUrl === null}
            title={openUrl === null ? t`Locus did not say where their version is.` : undefined}
            onClick={() => {
              // oxlint-disable-next-line lingui/no-unlocalized-strings -- window target and features
              if (openUrl !== null) window.open(openUrl, '_blank', 'noopener')
            }}
          >
            <Trans>Open theirs in a new tab</Trans>
          </button>
          <button style={CONFIRM_BUTTON_STYLE} onClick={onSaveCopy} autoFocus>
            <Trans>Save mine as a copy</Trans>
          </button>
        </div>
      </div>
    </div>
  )
}
