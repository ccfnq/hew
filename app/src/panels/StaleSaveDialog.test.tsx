import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StaleSaveDialog } from './StaleSaveDialog'
import { StaleSaveError } from '../locus/api'

afterEach(() => {
  vi.restoreAllMocks()
})

// 2:15 pm today, on the reader's clock.
const savedAt = new Date(new Date().setHours(14, 15, 0, 0)).toISOString()
const stale = (openUrl: string | null = 'https://locus.test/3d/open/n1'): StaleSaveError =>
  new StaleSaveError('The file has moved on.', 'r5', savedAt, 'Chloe Collins', openUrl)

describe('StaleSaveDialog', () => {
  it('says who saved and when, in the reader\'s own time', () => {
    render(<StaleSaveDialog error={stale()} onSaveCopy={vi.fn()} onCancel={vi.fn()} />)
    const time = new Date(savedAt).toLocaleTimeString(undefined, { timeStyle: 'short' })
    expect(screen.getByText(`Chloe Collins saved this model at ${time} since you opened it.`)).toBeInTheDocument()
  })

  it('gives the date as well when the save was not today', () => {
    const earlier = '2025-03-04T05:06:00Z'
    render(
      <StaleSaveDialog
        error={new StaleSaveError('The file has moved on.', 'r5', earlier, 'Chloe Collins', null)}
        onSaveCopy={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const when = new Date(earlier).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
    expect(screen.getByText(`Chloe Collins saved this model at ${when} since you opened it.`)).toBeInTheDocument()
  })

  it('opens their version in a new tab', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    render(<StaleSaveDialog error={stale()} onSaveCopy={vi.fn()} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open theirs in a new tab' }))
    expect(open).toHaveBeenCalledWith('https://locus.test/3d/open/n1', '_blank', 'noopener')
  })

  it('disables Open theirs, saying why, when Locus names no place to open it', () => {
    render(<StaleSaveDialog error={stale(null)} onSaveCopy={vi.fn()} onCancel={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Open theirs in a new tab' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', 'Locus did not say where their version is.')
  })

  it('saves mine as a copy, or cancels', () => {
    const onSaveCopy = vi.fn()
    const onCancel = vi.fn()
    render(<StaleSaveDialog error={stale()} onSaveCopy={onSaveCopy} onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save mine as a copy' }))
    expect(onSaveCopy).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('says someone saved it when Locus does not say who or when', () => {
    render(
      <StaleSaveDialog
        error={new StaleSaveError('The file has moved on.', 'r5', null, null, null)}
        onSaveCopy={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByText('Someone else saved this model since you opened it.')).toBeInTheDocument()
  })
})
