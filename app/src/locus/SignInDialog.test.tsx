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

  it('answers nothing when the sign-in finishes after Cancel or after it is gone', async () => {
    const popup = fakePopup()
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    const onSignedIn = vi.fn()
    const signedIn = (): void => {
      const event = new MessageEvent('message', { data: { type: 'hew:signed-in' }, origin: location.origin })
      Object.defineProperty(event, 'source', { value: popup })
      window.dispatchEvent(event)
    }

    render(<SignInDialog onSignedIn={onSignedIn} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await act(async () => signedIn())

    const { unmount } = render(<SignInDialog onSignedIn={onSignedIn} onCancel={vi.fn()} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Sign in' }).at(-1) as HTMLElement)
    unmount()
    await act(async () => signedIn())

    await new Promise((r) => setTimeout(r, 10))
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('cancels', () => {
    const onCancel = vi.fn()
    render(<SignInDialog onSignedIn={vi.fn()} onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledOnce()
  })
})
