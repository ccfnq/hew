import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SignInDialog } from './SignInDialog'

function fakePopup(): { closed: boolean; close: () => void } {
  const popup = { closed: false, close: () => { popup.closed = true } }
  return popup
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SignInDialog', () => {
  it('opens the sign-in popup from the click and reports the sign-in', async () => {
    const popup = fakePopup()
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    const onSignedIn = vi.fn()
    render(<SignInDialog onSignedIn={onSignedIn} onCancel={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(open).toHaveBeenCalledOnce()

    await act(async () => {
      const event = new MessageEvent('message', { data: { type: 'hew:signed-in' }, origin: location.origin })
      Object.defineProperty(event, 'source', { value: popup })
      window.dispatchEvent(event)
    })
    await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledOnce())
  })

  it('stays open and says so when the popup is blocked', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const onSignedIn = vi.fn()
    render(<SignInDialog onSignedIn={onSignedIn} onCancel={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText(/did not finish signing you in/)).toBeInTheDocument()
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('cancels', () => {
    const onCancel = vi.fn()
    render(<SignInDialog onSignedIn={vi.fn()} onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledOnce()
  })
})
