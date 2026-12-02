import { describe, expect, it, vi } from 'vitest'
import { pickerRequests } from './pickerRequests'

describe('pickerRequests', () => {
  it('shows the picker and answers the request when settled', async () => {
    const show = vi.fn()
    const picker = pickerRequests(show)
    const answer = picker.pick({ mode: 'open' })
    expect(show).toHaveBeenLastCalledWith({ mode: 'open' })

    picker.settle({ folderId: 'f1', parentId: null, nodeId: 'n1', name: 'Deck.hew' })
    await expect(answer).resolves.toEqual({ folderId: 'f1', parentId: null, nodeId: 'n1', name: 'Deck.hew' })
    expect(show).toHaveBeenLastCalledWith(null)
  })

  it('answers a still-open request with a cancel when a new one arrives', async () => {
    const picker = pickerRequests(vi.fn())
    const first = picker.pick({ mode: 'open' })
    const second = picker.pick({ mode: 'save', suggestedName: 'Deck.hew' })
    await expect(first).resolves.toBeNull()

    picker.settle(null)
    await expect(second).resolves.toBeNull()
  })
})
