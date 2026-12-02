/**
 * "Sign in to Locus to continue": shown when an open or save needs a sign-in
 * the editor could not start itself (the browser blocks a popup no click
 * opened). Its button opens the sign-in popup from the click; once the
 * person has signed in, `onSignedIn` lets the waiting step run again. A
 * popup closed or blocked again leaves the dialog open, saying so. A sign-in
 * that finishes after Cancel, or after the dialog is gone, answers nothing.
 */

import { useEffect, useRef, useState } from 'react'
import { t } from '@lingui/core/macro'
import { ConfirmDialog } from '../panels/ConfirmDialog'
import { signInToLocus } from './api'

interface SignInDialogProps {
  onSignedIn: () => void
  onCancel: () => void
}

export function SignInDialog({ onSignedIn, onCancel }: SignInDialogProps) {
  const [failed, setFailed] = useState(false)
  const answering = useRef(true)
  useEffect(() => {
    answering.current = true
    return () => {
      answering.current = false
    }
  }, [])
  return (
    <ConfirmDialog
      heading={t`Sign in to Locus to continue`}
      body={
        failed
          ? t`Locus did not finish signing you in. Sign in again, or cancel.`
          : t`Your Locus session has ended. Sign in to carry on where you were.`
      }
      confirmLabel={t`Sign in`}
      onConfirm={() => {
        signInToLocus().then(
          () => {
            if (answering.current) onSignedIn()
          },
          () => {
            if (answering.current) setFailed(true)
          },
        )
      }}
      onCancel={() => {
        answering.current = false
        onCancel()
      }}
    />
  )
}
