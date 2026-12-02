import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocusPickerDialog, RECENT_FOLDER_KEY, SEARCH_DEBOUNCE_MS, type LocusNode, type LocusOwner } from './LocusPickerDialog'

const DECK: LocusOwner = { type: 'job', id: 'j1', label: 'J0042 Smith deck', folders: [{ id: 'fc', scope: 'clients' }] }
const SHED: LocusOwner = {
  type: 'job',
  id: 'j2',
  label: 'J0043 Brown shed',
  folders: [
    { id: 'fa', scope: 'clients' },
    { id: 'fb', scope: 'coc' },
  ],
}

const DRAWINGS: LocusNode = { id: 'n-dir', name: 'Drawings', is_folder: true, modified_at: null }
const MODEL: LocusNode = { id: 'n-hew', name: 'Deck.hew', is_folder: false, modified_at: '2026-11-30T01:00:00Z' }

type Answer = { status: number; body: unknown }
const json = ({ status, body }: Answer): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A fake `/locus/api`: each path answers from `routes` (a function may vary by call). */
function serve(routes: Record<string, Answer | (() => Answer)>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input).replace('/locus/api', '')
    const route = routes[url]
    if (route === undefined) return json({ status: 404, body: { message: `no route ${url}` } })
    return json(typeof route === 'function' ? route() : route)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function renderPicker(props: Partial<React.ComponentProps<typeof LocusPickerDialog>> = {}) {
  const onChoose = vi.fn()
  const onCancel = vi.fn()
  const requestSignIn = vi.fn(async () => true)
  render(<LocusPickerDialog mode="open" onChoose={onChoose} onCancel={onCancel} requestSignIn={requestSignIn} {...props} />)
  return { onChoose, onCancel, requestSignIn }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('LocusPickerDialog', () => {
  it('lists the newest owners, then searches after the typing stops', async () => {
    const fetchMock = serve({ '/owners': { status: 200, body: [DECK, SHED] }, '/owners?search=shed': { status: 200, body: [SHED] } })
    renderPicker()

    expect(await screen.findByRole('option', { name: /J0042 Smith deck/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /J0043 Brown shed/ })).toBeInTheDocument()

    vi.useFakeTimers()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search jobs' }), { target: { value: 'sh' } })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search jobs' }), { target: { value: 'shed' } })
    await act(async () => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
    })
    vi.useRealTimers()

    await vi.waitFor(() => expect(screen.queryByRole('option', { name: /Smith deck/ })).toBeNull())
    expect(screen.getByRole('option', { name: /Brown shed/ })).toBeInTheDocument()
    const searched = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('search='))
    expect(searched).toEqual(['/locus/api/owners?search=shed'])
  })

  it('answers the file chosen with its folder, parent and id', async () => {
    serve({
      '/owners': { status: 200, body: [DECK] },
      '/folders/fc/nodes': { status: 200, body: [DRAWINGS] },
      '/folders/fc/nodes?parent=n-dir': { status: 200, body: [MODEL] },
    })
    const { onChoose } = renderPicker()

    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))
    fireEvent.click(await screen.findByRole('option', { name: /Drawings/ }))
    fireEvent.doubleClick(await screen.findByRole('option', { name: /Deck\.hew/ }))

    expect(onChoose).toHaveBeenCalledWith({ folderId: 'fc', parentId: 'n-dir', nodeId: 'n-hew', name: 'Deck.hew' })
  })

  it('opens the selected file with Enter, and goes back up by the breadcrumbs', async () => {
    serve({
      '/owners': { status: 200, body: [DECK] },
      '/folders/fc/nodes': { status: 200, body: [DRAWINGS, MODEL] },
      '/folders/fc/nodes?parent=n-dir': { status: 200, body: [] },
    })
    const { onChoose } = renderPicker()

    fireEvent.keyDown(document, { key: 'Enter' }) // before the owners arrive: nothing
    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))
    fireEvent.click(await screen.findByRole('option', { name: /Drawings/ }))
    expect(await screen.findByText('This folder has no models')).toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'J0042 Smith deck' }))
    await screen.findByRole('option', { name: /Deck\.hew/ })
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'Enter' })

    expect(onChoose).toHaveBeenCalledWith({ folderId: 'fc', parentId: null, nodeId: 'n-hew', name: 'Deck.hew' })
  })

  it('answers nothing on Cancel or Escape', async () => {
    serve({ '/owners': { status: 200, body: [DECK] } })
    const { onChoose, onCancel } = renderPicker()
    await screen.findByRole('option', { name: /Smith deck/ })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('saves under a name, with the extension of the format chosen', async () => {
    serve({
      '/owners': { status: 200, body: [DECK] },
      '/folders/fc/nodes': { status: 200, body: [DRAWINGS, MODEL] },
    })
    const { onChoose } = renderPicker({ mode: 'save', suggestedName: 'Untitled.skp' })

    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))

    // Save lists folders only.
    expect(await screen.findByRole('option', { name: /Drawings/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Deck\.hew/ })).toBeNull()

    const name = screen.getByRole('textbox', { name: 'Name' })
    expect(name).toHaveValue('Untitled')
    fireEvent.change(name, { target: { value: '  ' } })
    expect(save).toBeDisabled()
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(onChoose).not.toHaveBeenCalled()

    fireEvent.change(name, { target: { value: 'Smith deck v2' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledWith({ folderId: 'fc', parentId: null, name: 'Smith deck v2.skp' })
  })

  it('shows the folder switcher only for an owner with two folders', async () => {
    serve({
      '/owners': { status: 200, body: [DECK, SHED] },
      '/folders/fc/nodes': { status: 200, body: [MODEL] },
      '/folders/fa/nodes': { status: 200, body: [] },
      '/folders/fb/nodes': { status: 200, body: [MODEL] },
    })
    const { onChoose } = renderPicker()

    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))
    await screen.findByRole('option', { name: /Deck\.hew/ })
    expect(screen.queryByRole('tablist')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Jobs' }))
    fireEvent.click(await screen.findByRole('option', { name: /Brown shed/ }))
    expect(await screen.findByText('This folder has no models')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Client Files', selected: true })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Course of Construction' }))
    fireEvent.doubleClick(await screen.findByRole('option', { name: /Deck\.hew/ }))
    expect(onChoose).toHaveBeenCalledWith({ folderId: 'fb', parentId: null, nodeId: 'n-hew', name: 'Deck.hew' })
  })

  it('says when no job matches, and when a folder has no subfolders to save in', async () => {
    serve({
      '/owners': { status: 200, body: [DECK] },
      '/owners?search=zzz': { status: 200, body: [] },
      '/folders/fc/nodes': { status: 200, body: [MODEL] },
    })
    renderPicker({ mode: 'save', suggestedName: 'Untitled.hew' })

    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))
    expect(await screen.findByText('This folder has no subfolders')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Jobs' }))
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search jobs' }), { target: { value: 'zzz' } })
    expect(await screen.findByText('No jobs match')).toBeInTheDocument()
  })

  it('asks for a sign-in when a listing needs one, then lists again', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null) // the popup a listing would open is blocked
    let calls = 0
    serve({
      '/owners': () => (++calls === 1 ? { status: 401, body: {} } : { status: 200, body: [DECK] }),
    })
    const { requestSignIn } = renderPicker()

    expect(await screen.findByRole('option', { name: /Smith deck/ })).toBeInTheDocument()
    expect(requestSignIn).toHaveBeenCalledOnce()
  })

  it('shows a listing error with a way to try again', async () => {
    let calls = 0
    serve({ '/owners': () => (++calls === 1 ? { status: 500, body: { message: 'Server Error' } } : { status: 200, body: [DECK] }) })
    renderPicker()

    expect(await screen.findByRole('alert')).toHaveTextContent('Server Error')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('option', { name: /Smith deck/ })).toBeInTheDocument()
  })

  it('keeps Enter from opening a row until the typed search has listed', async () => {
    const fetchMock = serve({ '/owners': { status: 200, body: [DECK, SHED] }, '/owners?search=shed': { status: 200, body: [SHED] } })
    renderPicker()
    await screen.findByRole('option', { name: /Smith deck/ })

    vi.useFakeTimers()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search jobs' }), { target: { value: 'shed' } })
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search jobs' }), { key: 'Enter' })
    vi.useRealTimers()

    expect(screen.getByRole('searchbox', { name: 'Search jobs' })).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/folders/'))).toBe(false)
  })

  it('shows the answer to the latest search when answers arrive out of order', async () => {
    const pending = new Map<string, (r: Response) => void>()
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input).replace('/locus/api', '')
        if (url === '/owners') return Promise.resolve(json({ status: 200, body: [DECK, SHED] }))
        return new Promise<Response>((resolve) => pending.set(url, resolve))
      }),
    )
    renderPicker()
    await screen.findByRole('option', { name: /Smith deck/ })

    vi.useFakeTimers()
    const box = screen.getByRole('searchbox', { name: 'Search jobs' })
    fireEvent.change(box, { target: { value: 'smith' } })
    await act(async () => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
    })
    fireEvent.change(box, { target: { value: 'shed' } })
    await act(async () => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
    })
    vi.useRealTimers()
    expect([...pending.keys()]).toEqual(['/owners?search=smith', '/owners?search=shed'])

    await act(async () => {
      pending.get('/owners?search=shed')?.(json({ status: 200, body: [SHED] }))
    })
    await act(async () => {
      pending.get('/owners?search=smith')?.(json({ status: 200, body: [DECK] }))
    })

    expect(screen.getByRole('option', { name: /Brown shed/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Smith deck/ })).toBeNull()
  })

  it('dates an older file by its day, never a timestamp', async () => {
    const old: LocusNode = { ...MODEL, modified_at: '2025-03-04T01:00:00Z' }
    serve({ '/owners': { status: 200, body: [DECK] }, '/folders/fc/nodes': { status: 200, body: [old] } })
    renderPicker()
    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))

    const row = await screen.findByRole('option', { name: /Deck\.hew/ })
    expect(row).toHaveTextContent(/2025/)
    expect(row.textContent).not.toMatch(/\d:\d\d/)
  })

  describe('focus', () => {
    it('starts in the search, in the list of a restored folder, and in the name when saving', async () => {
      serve({ '/owners': { status: 200, body: [DECK] }, '/folders/fc/nodes': { status: 200, body: [MODEL] } })
      renderPicker()
      expect(screen.getByRole('searchbox', { name: 'Search jobs' })).toHaveFocus()
      fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))
      fireEvent.doubleClick(await screen.findByRole('option', { name: /Deck\.hew/ }))
      cleanup()

      renderPicker()
      await screen.findByRole('option', { name: /Deck\.hew/ })
      expect(screen.getByRole('listbox')).toHaveFocus()
      cleanup()

      renderPicker({ mode: 'save', suggestedName: 'Untitled.hew' })
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
    })

    it('keeps Tab inside the dialog, and gives focus back on close', async () => {
      serve({ '/owners': { status: 200, body: [DECK] } })
      const before = document.createElement('button')
      document.body.appendChild(before)
      before.focus()
      const { unmount } = render(
        <LocusPickerDialog mode="open" onChoose={vi.fn()} onCancel={vi.fn()} requestSignIn={vi.fn(async () => true)} />,
      )
      await screen.findByRole('option', { name: /Smith deck/ })

      const search = screen.getByRole('searchbox', { name: 'Search jobs' })
      const cancel = screen.getByRole('button', { name: 'Cancel' }) // Open is disabled: Cancel is last
      cancel.focus()
      fireEvent.keyDown(cancel, { key: 'Tab' })
      expect(search).toHaveFocus()
      fireEvent.keyDown(search, { key: 'Tab', shiftKey: true })
      expect(cancel).toHaveFocus()

      unmount()
      expect(before).toHaveFocus()
      before.remove()
    })

    it('names the selected row as the list’s active descendant', async () => {
      serve({ '/owners': { status: 200, body: [DECK, SHED] } })
      renderPicker()
      await screen.findByRole('option', { name: /Smith deck/ })
      fireEvent.keyDown(document, { key: 'ArrowDown' })

      const active = screen.getByRole('listbox').getAttribute('aria-activedescendant')
      expect(active).toBe(screen.getByRole('option', { name: /Brown shed/ }).id)
      expect(screen.getByRole('listbox')).toHaveAttribute('tabindex', '0')
    })

    it('ties the folder tabs to the panel holding the list', async () => {
      serve({ '/owners': { status: 200, body: [SHED] }, '/folders/fa/nodes': { status: 200, body: [] } })
      renderPicker()
      fireEvent.click(await screen.findByRole('option', { name: /Brown shed/ }))

      const tab = await screen.findByRole('tab', { name: 'Client Files' })
      const panel = document.getElementById(tab.getAttribute('aria-controls') ?? '')
      expect(panel).toHaveAttribute('role', 'tabpanel')
      expect(within(panel as HTMLElement).getByRole('listbox')).toBeInTheDocument()
    })
  })

  it('opens on the last folder chosen, or on the owners when it no longer lists', async () => {
    serve({
      '/owners': { status: 200, body: [DECK] },
      '/folders/fc/nodes': { status: 200, body: [DRAWINGS, MODEL] },
    })
    const first = renderPicker()
    fireEvent.click(await screen.findByRole('option', { name: /Smith deck/ }))
    fireEvent.doubleClick(await screen.findByRole('option', { name: /Deck\.hew/ }))
    expect(first.onChoose).toHaveBeenCalledOnce()
    expect(localStorage.getItem(RECENT_FOLDER_KEY)).not.toBeNull()

    cleanup()
    renderPicker()
    expect(await screen.findByRole('option', { name: /Deck\.hew/ })).toBeInTheDocument()

    cleanup()
    serve({ '/owners': { status: 200, body: [DECK] }, '/folders/fc/nodes': { status: 403, body: { message: 'No access' } } })
    renderPicker()
    expect(await screen.findByRole('option', { name: /Smith deck/ })).toBeInTheDocument()
    expect(localStorage.getItem(RECENT_FOLDER_KEY)).toBeNull()
  })
})
