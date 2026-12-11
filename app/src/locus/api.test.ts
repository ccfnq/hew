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
  PART_RETRY_BACKOFF_MS,
  PART_THROTTLE_WAITS,
  RateLimitedError,
  SIGN_IN_TIMEOUT_MS,
  SignInRequiredError,
  StaleSaveError,
  UPLOAD_PART_BYTES,
  UnavailableError,
  WRITE_ATTEMPTS,
  WRITE_POLL_FAST_MS,
  WRITE_POLL_FAST_WINDOW_MS,
  WRITE_POLL_SLOW_MS,
  WRITE_POLL_WINDOW_MS,
  WRITE_RETRY_BACKOFF_MS,
  WriteTimedOutError,
  locusFetch,
  locusWrite,
  pendingWriteCount,
  pollWrite,
  retryWrite,
  uploadModel,
} from './api'

const MiB = 1024 * 1024

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function throttled(retryAfter: string | null): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (retryAfter !== null) headers['Retry-After'] = retryAfter
  return new Response(JSON.stringify({ message: 'Too Many Attempts.' }), { status: 429, headers })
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

  it('without a prompt, a 401 rejects with SignInRequiredError and opens no popup', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
    await expect(locusFetch('/library/changes?since=1', {}, { prompt: false })).rejects.toBeInstanceOf(SignInRequiredError)
    expect(openMock).not.toHaveBeenCalled()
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
          message: 'The file has moved on to revision 0B7rev since it was opened.',
          revision: '0B7rev',
          saved_at: '2026-12-02T10:15:00+10:00',
          saved_by: 'Pelham Collins',
          open_url: '/open?file=f1',
        },
        409,
      ),
    )
    const err = await locusFetch('/files/f1', { method: 'PUT' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StaleSaveError)
    expect(err).toMatchObject({
      revision: '0B7rev',
      savedAt: '2026-12-02T10:15:00+10:00',
      savedBy: 'Pelham Collins',
      openUrl: '/open?file=f1',
      status: 409,
    })
  })

  it('maps the other conflicts onto NameTakenError and BusyError', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'name_taken', message: 'The folder already has a file named a.hew.' }, 409))
    await expect(locusFetch('/folders/d1/files', { method: 'POST' })).rejects.toBeInstanceOf(NameTakenError)
    fetchMock.mockResolvedValueOnce(json({ error: 'busy', message: 'Another save of this file is in progress.' }, 409))
    await expect(locusFetch('/files/f1', { method: 'PUT' })).rejects.toBeInstanceOf(BusyError)
  })

  it('carries the server sentence on a 403', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'forbidden', message: 'You cannot save into this job.' }, 403))
    const err = await locusFetch('/folders/d1/files', { method: 'POST' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ForbiddenError)
    expect((err as ForbiddenError).message).toBe('You cannot save into this job.')
  })

  it('maps a 503 onto UnavailableError and never retries the write itself', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'unavailable', message: 'Google Drive is not answering.' }, 503))
    const err = await locusFetch('/files/f1', { method: 'PUT', body: JSON.stringify({ upload: 'u1' }) })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(UnavailableError)
    expect((err as UnavailableError).message).toBe('Google Drive is not answering.')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it("maps the Worker's 502 onto UnavailableError", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'unavailable', message: "Locus can't be reached right now." }, 502))
    await expect(locusFetch('/me')).rejects.toBeInstanceOf(UnavailableError)
  })

  it.each([504, 520, 521, 522, 523, 524, 525, 526, 527])('maps %i onto UnavailableError', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('<html>origin down</html>', { status }))
    await expect(locusFetch('/me')).rejects.toBeInstanceOf(UnavailableError)
  })

  it.each([500, 501, 519, 528])('leaves %i a plain LocusRequestError', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('', { status }))
    const err = await locusFetch('/me').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LocusRequestError)
    expect(err).not.toBeInstanceOf(UnavailableError)
  })

  it('maps a 429 onto RateLimitedError with Retry-After in seconds, defaulting to 5 and capped at 60', async () => {
    fetchMock.mockResolvedValueOnce(throttled('12'))
    await expect(locusFetch('/me')).rejects.toMatchObject({ status: 429, retryAfter: 12 })
    fetchMock.mockResolvedValueOnce(throttled(null))
    const err = await locusFetch('/me').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RateLimitedError)
    expect((err as RateLimitedError).retryAfter).toBe(5)
    fetchMock.mockResolvedValueOnce(throttled('3600'))
    await expect(locusFetch('/me')).rejects.toMatchObject({ retryAfter: 60 })
    fetchMock.mockResolvedValueOnce(throttled(new Date(Date.now() + 30_000).toUTCString()))
    const dated = (await locusFetch('/me').catch((e: unknown) => e)) as RateLimitedError
    expect(dated.retryAfter).toBeGreaterThanOrEqual(28)
    expect(dated.retryAfter).toBeLessThanOrEqual(30)
  })

  it('refuses a path that does not start with a slash', async () => {
    const err = await locusFetch('me').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LocusRequestError)
    expect(err).not.toBeInstanceOf(TypeError)
    expect((err as LocusRequestError).message).toMatch(/start with/)
    expect((err as LocusRequestError).status).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('always asks for JSON, keeping the headers the caller set', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 200))
    await locusFetch('/files/f1', { method: 'PUT', headers: { 'Content-Type': 'application/json', Accept: 'text/html' } })
    const headers = new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers)
    expect(headers.get('Accept')).toBe('application/json')
    expect(headers.get('Content-Type')).toBe('application/json')
  })

  it('always sends the session cookie, whatever init says', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 200))
    await locusFetch('/me', { credentials: 'omit' })
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'same-origin' })
  })

  it('opens one popup for concurrent requests that are both signed out', async () => {
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockResolvedValue(json({}, 200))
    const both = Promise.all([locusFetch('/a'), locusFetch('/b')])
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    postFrom(popup, location.origin)
    await both
    expect(openMock).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('retries without a popup when a sign-in finished after the request was sent', async () => {
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    let answerLate: (res: Response) => void = () => {}
    fetchMock
      .mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
      .mockImplementationOnce(() => new Promise<Response>((r) => { answerLate = r }))
      .mockResolvedValue(json({}, 200))

    const first = locusFetch('/a')
    const late = locusFetch('/b')
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    postFrom(popup, location.origin)
    await first

    answerLate(json({ error: 'signed_out' }, 401))
    await late
    expect(openMock).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('removes its message listener after a sign-in succeeds', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401)).mockResolvedValueOnce(json({}, 200))
    const pending = locusFetch('/me')
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    postFrom(popup, location.origin)
    await pending
    const listener = add.mock.calls.find(([type]) => type === 'message')?.[1]
    expect(listener).toBeDefined()
    expect(remove).toHaveBeenCalledWith('message', listener)
  })

  it('removes its message listener after the popup closes', async () => {
    vi.useFakeTimers()
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
    const outcome = expect(locusFetch('/me')).rejects.toBeInstanceOf(SignInRequiredError)
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    popup.close()
    await vi.advanceTimersByTimeAsync(2000)
    await outcome
    const listener = add.mock.calls.find(([type]) => type === 'message')?.[1]
    expect(remove).toHaveBeenCalledWith('message', listener)
  })

  it('gives up on a popup left open past the sign-in timeout', async () => {
    vi.useFakeTimers()
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const popup = fakePopup()
    openMock.mockReturnValue(popup)
    fetchMock.mockResolvedValueOnce(json({ error: 'signed_out' }, 401))
    let rejected = false
    const outcome = locusFetch('/me').catch((e: unknown) => {
      rejected = true
      return e
    })
    await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS - 1000)
    expect(rejected).toBe(false)
    expect(popup.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await outcome).toBeInstanceOf(SignInRequiredError)
    expect(popup.closed).toBe(true)
    const listener = add.mock.calls.find(([type]) => type === 'message')?.[1]
    expect(remove).toHaveBeenCalledWith('message', listener)
    expect(vi.getTimerCount()).toBe(0)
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

  it('sends exactly 64 MiB as two full parts', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 'up64' }, 201))
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }))
    await uploadModel(new Uint8Array(64 * MiB), 'a.hew')
    const parts = fetchMock.mock.calls.slice(1) as Array<[string, RequestInit]>
    expect(parts.map(([url]) => url)).toEqual(['/locus/api/uploads/up64/0', '/locus/api/uploads/up64/1'])
    expect(parts.map(([, init]) => (init.body as Uint8Array).byteLength)).toEqual([32 * MiB, 32 * MiB])
  })

  it('refuses an empty model before asking Locus for an upload', async () => {
    await expect(uploadModel(new Uint8Array(0), 'a.hew')).rejects.toThrow(/empty/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses an upload answered without an id', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: '' }, 201))
    await expect(uploadModel(new Uint8Array(10), 'a.hew')).rejects.toBeInstanceOf(LocusRequestError)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('retries a part once, a second later, after a network error or a 5xx', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up2' }, 201))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const pending = uploadModel(new Uint8Array(10), 'a.hew')
    await vi.advanceTimersByTimeAsync(PART_RETRY_BACKOFF_MS - 1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe('up2')
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/locus/api/uploads',
      '/locus/api/uploads/up2/0',
      '/locus/api/uploads/up2/0',
    ])
  })

  it('gives up on a part that fails twice', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up3' }, 201))
      .mockResolvedValueOnce(json({ error: 'unavailable', message: 'down' }, 502))
      .mockResolvedValueOnce(json({ error: 'unavailable', message: 'down' }, 502))
    const outcome = expect(uploadModel(new Uint8Array(10), 'a.hew')).rejects.toBeInstanceOf(UnavailableError)
    await vi.runAllTimersAsync()
    await outcome
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('waits out a throttled part for Retry-After and sends it again', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up5' }, 201))
      .mockResolvedValueOnce(throttled('2'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const pending = uploadModel(new Uint8Array(10), 'a.hew')
    await vi.advanceTimersByTimeAsync(1999)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe('up5')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('gives up on a part still throttled after its bounded waits', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(json({ id: 'up6' }, 201))
    fetchMock.mockImplementation(async () => throttled('1'))
    const outcome = expect(uploadModel(new Uint8Array(10), 'a.hew')).rejects.toBeInstanceOf(RateLimitedError)
    await vi.runAllTimersAsync()
    await outcome
    expect(fetchMock).toHaveBeenCalledTimes(2 + PART_THROTTLE_WAITS)
  })

  it('does not retry a part the server refused', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'up4' }, 201))
      .mockResolvedValueOnce(json({ message: 'Part is empty or exceeds the declared size.' }, 422))
    await expect(uploadModel(new Uint8Array(10), 'a.hew')).rejects.toBeInstanceOf(LocusRequestError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('retryWrite', () => {
  it('sends again after busy, a throttle (after its Retry-After) and unavailable, then answers', async () => {
    vi.useFakeTimers()
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new BusyError('busy'))
      .mockRejectedValueOnce(new RateLimitedError('slow down', 7))
      .mockRejectedValueOnce(new UnavailableError(503, 'down'))
      .mockResolvedValueOnce('saved')
    const pending = retryWrite(send)
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_BACKOFF_MS)
    expect(send).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(7000 - 1)
    expect(send).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1 + WRITE_RETRY_BACKOFF_MS)
    expect(await pending).toBe('saved')
    expect(send).toHaveBeenCalledTimes(4)
  })

  it("sends a write again after Cloudflare's 522", async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(new Response('', { status: 522 })).mockResolvedValueOnce(json({ ok: true }, 200))
    const pending = retryWrite(() => locusFetch('/files/f1', { method: 'PUT' }))
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_BACKOFF_MS)
    expect((await pending).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gives up after WRITE_ATTEMPTS sends, and never resends any other refusal', async () => {
    vi.useFakeTimers()
    const down = vi.fn<() => Promise<string>>().mockRejectedValue(new UnavailableError(503, 'down'))
    const outcome = expect(retryWrite(down)).rejects.toBeInstanceOf(UnavailableError)
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_BACKOFF_MS * WRITE_ATTEMPTS)
    await outcome
    expect(down).toHaveBeenCalledTimes(WRITE_ATTEMPTS)

    const stale = vi.fn<() => Promise<string>>().mockRejectedValue(new StaleSaveError('stale', 'r2', null, null, null))
    await expect(retryWrite(stale)).rejects.toBeInstanceOf(StaleSaveError)
    expect(stale).toHaveBeenCalledOnce()
  })
})

function queuedAnswer(): Response {
  return new Response(JSON.stringify({ write: 'w1', state: 'queued' }), {
    status: 202,
    headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
  })
}
const pendingAnswer = (): Response => json({ write: 'w1', state: 'queued' }, 200)

describe('locusWrite', () => {
  it('asks to be answered at once, polls writes/{id} to the outcome and returns it', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(queuedAnswer())
      .mockResolvedValueOnce(pendingAnswer())
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const pending = locusWrite('/files/f1', { method: 'PUT', body: '{}' })
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 2)
    const res = await pending
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ revision: 'r2' })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/locus/api/files/f1')
    expect(new Headers(init.headers).get('Prefer')).toBe('respond-async')
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([
      '/locus/api/files/f1',
      '/locus/api/writes/w1',
      '/locus/api/writes/w1',
    ])
    expect(pendingWriteCount()).toBe(0)
  })

  it('answers an older Locus exactly as it did, with no poll', async () => {
    fetchMock.mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const res = await locusWrite('/files/f1', { method: 'PUT' })
    expect(await res.json()).toEqual({ revision: 'r2' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('treats a 202 without Preference-Applied as the write own answer', async () => {
    fetchMock.mockResolvedValueOnce(json({ write: 'w1', state: 'queued' }, 202))
    const res = await locusWrite('/files/f1', { method: 'PUT' })
    expect(res.status).toBe(202)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('throws the refusal a poll reports, as the synchronous call would have', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(queuedAnswer())
      .mockResolvedValueOnce(json({ error: 'stale', message: 'moved on', revision: 'r5' }, 409))
    const outcome = expect(locusWrite('/files/f1', { method: 'PUT' })).rejects.toBeInstanceOf(StaleSaveError)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS)
    await outcome
  })

  it('throws a busy refusal the poll reports, without sending the write again', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(queuedAnswer())
      .mockResolvedValueOnce(json({ error: 'busy', message: 'busy' }, 409))
    const outcome = expect(locusWrite('/files/f1', { method: 'PUT' })).rejects.toBeInstanceOf(BusyError)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS + WRITE_RETRY_BACKOFF_MS * WRITE_ATTEMPTS)
    await outcome
    expect(fetchMock.mock.calls.filter(([u]) => u === '/locus/api/files/f1')).toHaveLength(1)
  })

  it('polls once a second for 10 s, then every 5 s', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(async () => pendingAnswer())
    const pending = pollWrite('w1')
    pending.catch(() => {})
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_WINDOW_MS)
    expect(fetchMock).toHaveBeenCalledTimes(WRITE_POLL_FAST_WINDOW_MS / WRITE_POLL_FAST_MS)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_SLOW_MS * 2)
    expect(fetchMock).toHaveBeenCalledTimes(WRITE_POLL_FAST_WINDOW_MS / WRITE_POLL_FAST_MS + 2)
    fetchMock.mockImplementation(async () => json({ revision: 'r2' }, 200))
    await vi.advanceTimersByTimeAsync(WRITE_POLL_SLOW_MS)
    await pending
  })

  it('gives up after the window as unavailable, without sending the write again', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/writes/w1') ? pendingAnswer() : queuedAnswer()))
    const outcome = expect(locusWrite('/files/f1', { method: 'PUT' })).rejects.toSatisfy(
      (err: unknown) => err instanceof UnavailableError && err instanceof WriteTimedOutError,
    )
    await vi.advanceTimersByTimeAsync(WRITE_POLL_WINDOW_MS + WRITE_POLL_SLOW_MS)
    await outcome
    expect(fetchMock.mock.calls.filter(([u]) => u === '/locus/api/files/f1')).toHaveLength(1)
    expect(pendingWriteCount()).toBe(0)
  })

  it('keeps polling through a 502 on the poll', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(queuedAnswer())
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const pending = locusWrite('/files/f1', { method: 'PUT' })
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 2)
    expect((await pending).status).toBe(200)
  })

  it('waits out a 429 on the poll and keeps polling, with the write sent once', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(queuedAnswer())
      .mockResolvedValueOnce(throttled('7'))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const pending = locusWrite('/files/f1', { method: 'PUT' })
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS + 7000 + WRITE_POLL_FAST_MS)
    expect((await pending).status).toBe(200)
    expect(fetchMock.mock.calls.filter(([u]) => u === '/locus/api/files/f1')).toHaveLength(1)
  })

  it('keeps polling through any number of 502-504 answers, with the write sent once', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(queuedAnswer())
    for (let n = 0; n < WRITE_ATTEMPTS * 2; n++) fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
    fetchMock.mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const pending = locusWrite('/files/f1', { method: 'PUT' })
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * (WRITE_ATTEMPTS * 2 + 1))
    expect((await pending).status).toBe(200)
    expect(fetchMock.mock.calls.filter(([u]) => u === '/locus/api/files/f1')).toHaveLength(1)
  })

  it('surfaces the 503 unavailable a poll reports as the write outcome, never sending it again', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(queuedAnswer())
      .mockResolvedValueOnce(json({ error: 'unavailable', message: 'Google Drive did not answer.' }, 503))
    const outcome = expect(locusWrite('/files/f1', { method: 'PUT' })).rejects.toBeInstanceOf(UnavailableError)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS + WRITE_RETRY_BACKOFF_MS * WRITE_ATTEMPTS)
    await outcome
    expect(fetchMock.mock.calls.filter(([u]) => u === '/locus/api/files/f1')).toHaveLength(1)
  })

  it('does not count a write polled with track: false as pending', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(pendingAnswer()).mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const pending = pollWrite('w1', locusFetch, { track: false })
    expect(pendingWriteCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 2)
    await pending
  })

  it('counts a write being polled as pending', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(pendingAnswer()).mockResolvedValueOnce(json({ revision: 'r2' }, 200))
    const pending = pollWrite('w1')
    expect(pendingWriteCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(WRITE_POLL_FAST_MS * 2)
    await pending
    expect(pendingWriteCount()).toBe(0)
  })
})

describe('locusWrite poll window', () => {
  function queuedUntil(until: number): Response {
    return new Response(JSON.stringify({ write: 'w1', state: 'queued', poll_until: new Date(until).toISOString() }), {
      status: 202,
      headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
    })
  }
  const pendingUntil = (until: number): Response => json({ write: 'w1', state: 'queued', poll_until: new Date(until).toISOString() }, 200)

  it('polls until the time Locus names, past the fallback window', async () => {
    vi.useFakeTimers()
    const until = Date.now() + WRITE_POLL_WINDOW_MS + 20 * 60 * 1000
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/writes/w1') ? pendingAnswer() : queuedUntil(until)))
    let settled = false
    const outcome = locusWrite('/files/f1', { method: 'PUT' }).then(
      () => (settled = true),
      () => (settled = true),
    )
    await vi.advanceTimersByTimeAsync(WRITE_POLL_WINDOW_MS + WRITE_POLL_SLOW_MS * 2)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000 + WRITE_POLL_SLOW_MS)
    await outcome
    expect(settled).toBe(true)
  })

  it('times out at the time Locus names, before the fallback window', async () => {
    vi.useFakeTimers()
    const until = Date.now() + 2 * 60 * 1000
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/writes/w1') ? pendingAnswer() : queuedUntil(until)))
    const outcome = expect(locusWrite('/files/f1', { method: 'PUT' })).rejects.toBeInstanceOf(WriteTimedOutError)
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + WRITE_POLL_SLOW_MS)
    await outcome
  })

  it('follows the time each queued answer names', async () => {
    vi.useFakeTimers()
    const first = Date.now() + 60 * 1000
    const later = Date.now() + 10 * 60 * 1000
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/writes/w1') ? pendingUntil(later) : queuedUntil(first)))
    let rejected = false
    const outcome = locusWrite('/files/f1', { method: 'PUT' }).catch(() => (rejected = true))
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(rejected).toBe(false)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + WRITE_POLL_SLOW_MS * 2)
    await outcome
    expect(rejected).toBe(true)
  })
})

describe('locusWrite idempotency', () => {
  it('sends one Idempotency-Key for every attempt at a write, and a new one for the next write', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(json({ revision: 'r2' }, 200))
      .mockResolvedValueOnce(json({ revision: 'r3' }, 200))
    const first = locusWrite('/files/f1', { method: 'PUT' })
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_BACKOFF_MS)
    await first
    await locusWrite('/files/f1', { method: 'PUT' })
    const keys = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Idempotency-Key'))
    expect(keys[0]).toMatch(/^[A-Za-z0-9._:-]{1,64}$/)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })
})
