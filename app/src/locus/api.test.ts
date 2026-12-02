// @vitest-environment jsdom
/**
 * The Locus API client: sign-in on a 401 through the popup, the chunked
 * upload, and the mapping of Locus's refusals onto typed errors. `fetch`
 * and `window.open` are stubbed; the popup is a stand-in object whose
 * identity the client must check against each message's source.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BusyError,
  ForbiddenError,
  LocusRequestError,
  NameTakenError,
  SignInRequiredError,
  StaleSaveError,
  UPLOAD_PART_BYTES,
  UnavailableError,
  locusFetch,
  uploadModel,
} from './api'

const MiB = 1024 * 1024

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** A fake popup window: `window.open` returns it, and messages name it as their source. */
function fakePopup(): { closed: boolean; close: () => void } {
  const popup = { closed: false, close: () => { popup.closed = true } }
  return popup
}

function postFrom(source: unknown, origin: string, data: unknown = { type: 'hew:signed-in' }): void {
  const event = new MessageEvent('message', { data, origin })
  Object.defineProperty(event, 'source', { value: source })
  window.dispatchEvent(event)
}

let fetchMock: ReturnType<typeof vi.fn>
let openMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  openMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(window, 'open').mockImplementation(openMock as unknown as typeof window.open)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('locusFetch', () => {
  it('prefixes the path and sends the session cookie', async () => {
    fetchMock.mockResolvedValueOnce(json({ ok: true }, 200))
    const res = await locusFetch('/me')
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledWith('/locus/api/me', expect.objectContaining({ credentials: 'same-origin' }))
  })

  it('on a 401 signs in through the popup and retries the request once', async () => {
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockResolvedValueOnce(json({ id: 'f1' }, 200))

    const pending = locusFetch('/files/f1', { method: 'GET' })
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    expect(openMock.mock.calls[0]?.[0]).toBe('/__auth/start?popup=1')
    expect(String(openMock.mock.calls[0]?.[2])).toMatch(/width=480.*height=640/)

    postFrom(popup, location.origin)
    const res = await pending
    expect(await res.json()).toEqual({ id: 'f1' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/locus/api/files/f1')
  })

  it('rejects with SignInRequiredError when the popup is blocked', async () => {
    openMock.mockReturnValue(null)
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
    await expect(locusFetch('/me')).rejects.toBeInstanceOf(SignInRequiredError)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('ignores a sign-in message from another origin or another window', async () => {
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockResolvedValueOnce(json({}, 200))

    let settled = false
    const pending = locusFetch('/me').finally(() => { settled = true })
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())

    postFrom(popup, 'https://evil.example')
    postFrom(window, location.origin)
    postFrom(popup, location.origin, { type: 'something-else' })
    await new Promise((r) => setTimeout(r, 20))
    expect(settled).toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()

    postFrom(popup, location.origin)
    await pending
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects with SignInRequiredError when the popup closes without signing in', async () => {
    vi.useFakeTimers()
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401))

    const pending = locusFetch('/me')
    const outcome = expect(pending).rejects.toBeInstanceOf(SignInRequiredError)
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    popup.close()
    await vi.advanceTimersByTimeAsync(2000)
    await outcome
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('maps a stale save onto StaleSaveError with its fields', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        {
          error: 'stale',
          message: 'The file has moved on to revision 7 since it was opened.',
          revision: 7,
          saved_at: '2026-12-02T10:15:00+10:00',
          saved_by: 'Pelham Collins',
          open_url: '/open?file=f1',
        },
        409,
      ),
    )
    const err = await locusFetch('/files/f1/save', { method: 'POST' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StaleSaveError)
    expect(err).toMatchObject({
      revision: 7,
      savedAt: '2026-12-02T10:15:00+10:00',
      savedBy: 'Pelham Collins',
      openUrl: '/open?file=f1',
      status: 409,
    })
  })

  it('maps the other conflicts onto NameTakenError and BusyError', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'name_taken', message: 'The folder already has a file named a.hew.' }, 409))
    await expect(locusFetch('/files', { method: 'POST' })).rejects.toBeInstanceOf(NameTakenError)
    fetchMock.mockResolvedValueOnce(json({ error: 'busy', message: 'Another save of this file is in progress.' }, 409))
    await expect(locusFetch('/files/f1/save', { method: 'POST' })).rejects.toBeInstanceOf(BusyError)
  })

  it('carries the server sentence on a 403', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'forbidden', message: 'You cannot save into this job.' }, 403))
    const err = await locusFetch('/files', { method: 'POST' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ForbiddenError)
    expect((err as ForbiddenError).message).toBe('You cannot save into this job.')
  })

  it('maps a 503 onto UnavailableError and never retries the write itself', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'unavailable', message: 'Google Drive is not answering.' }, 503))
    const err = await locusFetch('/files/f1/save', { method: 'POST', body: JSON.stringify({ upload: 'u1' }) })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(UnavailableError)
    expect((err as UnavailableError).message).toBe('Google Drive is not answering.')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it("maps the Worker's 502 onto UnavailableError", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'unavailable', message: "Locus can't be reached right now." }, 502))
    await expect(locusFetch('/me')).rejects.toBeInstanceOf(UnavailableError)
  })

  it('carries the server message on a 422 or 404', async () => {
    fetchMock.mockResolvedValueOnce(json({ message: 'Part number is beyond the declared size.' }, 422))
    const err = await locusFetch('/uploads/u1/9', { method: 'PUT' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LocusRequestError)
    expect(err).toMatchObject({ status: 422, message: 'Part number is beyond the declared size.' })
  })
})

describe('uploadModel', () => {
  it('sends 70 MiB as three sequential parts of 32, 32 and 6 MiB', async () => {
    const bytes = new Uint8Array(70 * MiB)
    bytes[0] = 1
    bytes[32 * MiB] = 2
    bytes[64 * MiB] = 3
    fetchMock.mockResolvedValueOnce(json({ id: 'up1' }, 201))
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }))

    const id = await uploadModel(bytes, 'House.hew')
    expect(id).toBe('up1')
    expect(UPLOAD_PART_BYTES).toBe(32 * MiB)

    const [createUrl, createInit] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(createUrl).toBe('/locus/api/uploads')
    expect(createInit.method).toBe('POST')
    expect(JSON.parse(String(createInit.body))).toEqual({ name: 'House.hew', size: 70 * MiB })

    const parts = fetchMock.mock.calls.slice(1) as Array<[string, RequestInit]>
    expect(parts.map(([url]) => url)).toEqual([
      '/locus/api/uploads/up1/0',
      '/locus/api/uploads/up1/1',
      '/locus/api/uploads/up1/2',
    ])
    expect(parts.map(([, init]) => init.method)).toEqual(['PUT', 'PUT', 'PUT'])
    const bodies = parts.map(([, init]) => init.body as Uint8Array)
    expect(bodies.map((b) => b.byteLength)).toEqual([32 * MiB, 32 * MiB, 6 * MiB])
    expect(bodies.map((b) => b[0])).toEqual([1, 2, 3])
  })

  it('retries a part once after a network error or a 5xx', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up2' }, 201))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect(await uploadModel(new Uint8Array(10), 'a.hew')).toBe('up2')
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/locus/api/uploads',
      '/locus/api/uploads/up2/0',
      '/locus/api/uploads/up2/0',
    ])
  })

  it('gives up on a part that fails twice', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up3' }, 201))
      .mockResolvedValueOnce(json({ error: 'unavailable', message: 'down' }, 502))
      .mockResolvedValueOnce(json({ error: 'unavailable', message: 'down' }, 502))
    await expect(uploadModel(new Uint8Array(10), 'a.hew')).rejects.toBeInstanceOf(UnavailableError)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not retry a part the server refused', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up4' }, 201))
      .mockResolvedValueOnce(json({ message: 'Part is empty or exceeds the declared size.' }, 422))
    await expect(uploadModel(new Uint8Array(10), 'a.hew')).rejects.toBeInstanceOf(LocusRequestError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
