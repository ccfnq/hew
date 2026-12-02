import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LocusNameDialog } from './LocusNameDialog'

const at = { folderId: 'f1', parentId: null }

function setup(suggestedName = 'Untitled.hew') {
  const onChoose = vi.fn()
  const onBrowse = vi.fn()
  const onCancel = vi.fn()
  render(<LocusNameDialog at={at} suggestedName={suggestedName} onChoose={onChoose} onBrowse={onBrowse} onCancel={onCancel} />)
  return { onChoose, onBrowse, onCancel, name: screen.getByRole('textbox', { name: 'Name' }) }
}

describe('LocusNameDialog', () => {
  it('saves under the name typed, in the link\'s folder, with the extension', () => {
    const { onChoose, name } = setup()
    expect(name).toHaveValue('Untitled')
    expect(name).toHaveFocus()
    fireEvent.change(name, { target: { value: 'Shed' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledWith({ folderId: 'f1', parentId: null, name: 'Shed.hew' })
  })

  it('will not save without a name', () => {
    const { onChoose, name } = setup()
    fireEvent.change(name, { target: { value: '  ' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('hands the save to the picker, or cancels on Escape', () => {
    const { onBrowse, onCancel, name } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Choose another folder…' }))
    expect(onBrowse).toHaveBeenCalledOnce()
    fireEvent.keyDown(name, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledOnce()
  })
})
