/**
 * The editor's client for Locus's modelling API, served same-origin at
 * `/locus/api/*` by the host that serves the editor (LOCUS.md).
 *
 * `locusFetch` sends the session cookie and `Accept: application/json` (so
 * Locus answers an error as JSON, never an HTML page), and, when the host answers 401
 * (signed out), signs in through a popup at `/__auth/start?popup=1` and
 * retries the request once. Every other refusal is thrown as a typed error
 * so the caller can choose its wording and retry policy:
 *
 * - `StaleSaveError` (409 `stale`): the file moved on since it was opened.
 * - `NameTakenError` (409 `name_taken`), `BusyError` (409 `busy`, retryable
 *   after a short wait).
 * - `ForbiddenError` (403): its message is Locus's own sentence.
 * - `RateLimitedError` (429): retryable after its `retryAfter` seconds.
 * - `UnavailableError` (502–504, Cloudflare's 520–527): Locus or its storage could not be
 *   reached. An upload id stays valid, so the write is retried with the same
 *   id rather than re-uploading.
 * - `LocusRequestError` (anything else, 422 and 404 included), the base of
 *   all of them, carrying the HTTP status and the server's message.
 *
 * `uploadModel` sends a model's bytes as an upload of `UPLOAD_PART_BYTES`
 * parts and returns its id, which a save then names.
 */

/** Where the host serves Locus's API. */
export const LOCUS_API_PREFIX = '/locus/api'

/** Every upload part is exactly this size except the last; Locus refuses any other split. */
export const UPLOAD_PART_BYTES = 32 * 1024 * 1024

/* oxlint-disable lingui/no-unlocalized-strings -- protocol identifiers */
const SIGN_IN_URL = '/__auth/start?popup=1'
const SIGN_IN_MESSAGE = 'hew:signed-in'
const POPUP_FEATURES = 'popup=yes,width=480,height=640'
/* oxlint-enable lingui/no-unlocalized-strings */
/** How often a pending sign-in checks whether its popup was closed. */
const POPUP_POLL_MS = 500
/** How long a sign-in popup may stay open before the wait gives up. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000

/** The wait before re-sending a part after a network error or a 5xx. */
export const PART_RETRY_BACKOFF_MS = 1000
/** How many times one part waits out a 429 before the upload gives up. */
export const PART_THROTTLE_WAITS = 5
/** The Retry-After assumed when a 429 names none, and the most ever waited, in seconds. */
const RETRY_AFTER_DEFAULT_S = 5
const RETRY_AFTER_MAX_S = 60

/** A refusal or failure answered by Locus (or the host in front of it).
 *  `status` is 0 for a request refused before it was sent. */
export class LocusRequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'LocusRequestError'
    this.status = status
  }
}

/** The file has a newer revision than the one this save started from. */
export class StaleSaveError extends LocusRequestError {
  /** The file's newer revision id. */
  readonly revision: string
  /** ISO 8601 time of the newer revision, or null when Locus does not say. */
  readonly savedAt: string | null
  /** Who saved the newer revision, or null when Locus does not say. */
  readonly savedBy: string | null
  /** Where to open the newer revision, when Locus offers one. */
  readonly openUrl: string | null
  constructor(message: string, revision: string, savedAt: string | null, savedBy: string | null, openUrl: string | null) {
    super(409, message)
    this.name = 'StaleSaveError'
    this.revision = revision
    this.savedAt = savedAt
    this.savedBy = savedBy
    this.openUrl = openUrl
  }
}

/** The folder already holds a file of that name. */
export class NameTakenError extends LocusRequestError {
  constructor(message: string) {
    super(409, message)
    this.name = 'NameTakenError'
  }
}

/** Another save of the same file is in progress; retry after a short wait. */
export class BusyError extends LocusRequestError {
  constructor(message: string) {
    super(409, message)
    this.name = 'BusyError'
  }
}

/** The user may not do this; `message` is Locus's sentence saying why. */
export class ForbiddenError extends LocusRequestError {
  constructor(message: string) {
    super(403, message)
    this.name = 'ForbiddenError'
  }
}

/** Locus or its storage could not be reached; the same request may be retried. */
export class UnavailableError extends LocusRequestError {
  /** Locus's own `error` code (`unavailable`) when the answer came from Locus, null for a proxy's. */
  readonly code: string | null
  constructor(status: number, message: string, code: string | null = null) {
    super(status, message)
    this.code = code
    this.name = 'UnavailableError'
  }
}

/** Locus is throttling this user; the same request may be sent again after `retryAfter` seconds. */
export class RateLimitedError extends LocusRequestError {
  /** Seconds to wait, from Retry-After (at most `RETRY_AFTER_MAX_S`). */
  readonly retryAfter: number
  constructor(message: string, retryAfter: number) {
    super(429, message)
    this.name = 'RateLimitedError'
    this.retryAfter = retryAfter
  }
}

/** Retry-After as seconds: delta-seconds or an HTTP date, defaulted and capped. */
function retryAfterSeconds(header: string | null): number {
  if (header === null || header.trim() === '') return RETRY_AFTER_DEFAULT_S
  const trimmed = header.trim()
  const seconds = /^\d+$/.test(trimmed) ? Number(trimmed) : (Date.parse(trimmed) - Date.now()) / 1000
  if (!Number.isFinite(seconds)) return RETRY_AFTER_DEFAULT_S
  return Math.min(RETRY_AFTER_MAX_S, Math.max(0, Math.ceil(seconds)))
}

/** The user is signed out and the sign-in popup was blocked or closed. Sign in
 *  again from a user gesture with `signInToLocus`. */
export class SignInRequiredError extends Error {
  constructor() {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the prompt wording is chosen by the caller
    super('Sign in to Locus is required')
    this.name = 'SignInRequiredError'
  }
}

let pendingSignIn: Promise<void> | null = null
/** Counts completed sign-ins, so a 401 to a request sent before the latest
 *  one is retried on the new session instead of opening another popup. */
let signInGeneration = 0

/**
 * Opens the sign-in popup and resolves once it reports success. Concurrent
 * callers share one popup. Rejects with `SignInRequiredError` when the
 * browser blocks the popup (it was not opened from a user gesture), the
 * user closes it without signing in, or `SIGN_IN_TIMEOUT_MS` passes (which
 * closes the popup).
 */
export function signInToLocus(): Promise<void> {
  pendingSignIn ??= openSignInPopup()
    .then(() => {
      signInGeneration++
    })
    .finally(() => {
      pendingSignIn = null
    })
  return pendingSignIn
}

function openSignInPopup(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const popup = window.open(SIGN_IN_URL, 'hew-locus-sign-in', POPUP_FEATURES)
    if (popup === null) {
      reject(new SignInRequiredError())
      return
    }
    const finish = (signedIn: boolean): void => {
      window.removeEventListener('message', onMessage)
      clearInterval(poll)
      clearTimeout(timeout)
      if (signedIn) resolve()
      else reject(new SignInRequiredError())
    }
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== location.origin || event.source !== popup) return
      const data: unknown = event.data
      if (typeof data === 'object' && data !== null && (data as { type?: unknown }).type === SIGN_IN_MESSAGE) {
        finish(true)
      }
    }
    // The popup posts its message and then closes, so a closed popup is
    // judged one poll later, after any message it sent has been delivered.
    let seenClosed = false
    const poll = setInterval(() => {
      if (seenClosed) finish(false)
      else seenClosed = popup.closed
    }, POPUP_POLL_MS)
    const timeout = setTimeout(() => {
      popup.close()
      finish(false)
    }, SIGN_IN_TIMEOUT_MS)
    window.addEventListener('message', onMessage)
  })
}

/**
 * Fetches `LOCUS_API_PREFIX + path` with the session cookie. A 401 signs in
 * through the popup (unless a sign-in already finished since the request
 * was sent) and retries once; any other non-2xx answer is thrown as one of
 * this module's errors. The request is not retried for anything else.
 * `prompt: false` is for a request nobody asked for (a background poll): a
 * 401 is thrown as `SignInRequiredError` without opening the popup.
 */
export async function locusFetch(
  path: string,
  init: RequestInit = {},
  { prompt = true }: { prompt?: boolean } = {},
): Promise<Response> {
  if (!path.startsWith('/')) {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error, not shown to users
    throw new LocusRequestError(0, `A Locus API path must start with "/": ${path}`)
  }
  const headers = new Headers(init.headers)
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name and value
  headers.set('Accept', 'application/json')
  const send = (): Promise<Response> => fetch(LOCUS_API_PREFIX + path, { ...init, headers, credentials: 'same-origin' })
  const sentAt = signInGeneration
  let res = await send()
  if (res.status === 401) {
    if (!prompt) throw new SignInRequiredError()
    if (signInGeneration === sentAt) await signInToLocus()
    res = await send()
    if (res.status === 401) throw new SignInRequiredError()
  }
  if (!res.ok) throw await refusal(res)
  return res
}

/** Locus's error body: `{error, message, ...}` from the API, `{message}` from Laravel. */
interface ErrorBody {
  error?: unknown
  message?: unknown
  revision?: unknown
  saved_at?: unknown
  saved_by?: unknown
  open_url?: unknown
}

async function refusal(res: Response): Promise<LocusRequestError> {
  let body: ErrorBody = {}
  try {
    const parsed: unknown = await res.json()
    if (typeof parsed === 'object' && parsed !== null) body = parsed as ErrorBody
  } catch {
    // Not JSON (a proxy's error page): the status alone decides.
  }
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text for a body with no sentence; the caller words the toast
  const message = typeof body.message === 'string' ? body.message : `HTTP ${res.status}`
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null)

  if (res.status === 409) {
    if (body.error === 'stale' && typeof body.revision === 'string') {
      return new StaleSaveError(message, body.revision, text(body.saved_at), text(body.saved_by), text(body.open_url))
    }
    if (body.error === 'name_taken') return new NameTakenError(message)
    if (body.error === 'busy') return new BusyError(message)
  }
  if (res.status === 403) return new ForbiddenError(message)
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name
  if (res.status === 429) return new RateLimitedError(message, retryAfterSeconds(res.headers.get('Retry-After')))
  if (isUnavailableStatus(res.status)) return new UnavailableError(res.status, message, typeof body.error === 'string' ? body.error : null)
  return new LocusRequestError(res.status, message)
}

/** 502–504 from the host or Locus, and Cloudflare's 520–527 for an origin it could not reach. */
function isUnavailableStatus(status: number): boolean {
  return (status >= 502 && status <= 504) || (status >= 520 && status <= 527)
}

/** A failure worth one more attempt: the network dropped, or Locus answered 5xx. */
function isTransient(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof LocusRequestError && err.status >= 500)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** How many times a write is sent before an unavailable, busy or throttling Locus is reported. */
export const WRITE_ATTEMPTS = 4
/** The wait between write attempts after Locus was unavailable or busy. */
export const WRITE_RETRY_BACKOFF_MS = 2000

/**
 * Sends a write, and sends it again while Locus is unavailable, the file is
 * busy, or the user is throttled (after its Retry-After), up to
 * `WRITE_ATTEMPTS` sends in all. `send` names the same upload each time, so
 * nothing is uploaded again. Every other refusal is thrown at once.
 */
export async function retryWrite<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send()
    } catch (err) {
      const retryable = err instanceof UnavailableError || err instanceof BusyError || err instanceof RateLimitedError
      if (!retryable || attempt >= WRITE_ATTEMPTS) throw err
      await sleep(err instanceof RateLimitedError ? err.retryAfter * 1000 : WRITE_RETRY_BACKOFF_MS)
    }
  }
}

/** A queued write was still pending when `WRITE_POLL_WINDOW_MS` ran out. It is
 *  unavailable to the caller, but never sent again: Locus may still make it. */
export class WriteTimedOutError extends UnavailableError {
  constructor() {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
    super(504, 'Locus did not finish the write in time')
    this.name = 'WriteTimedOutError'
  }
}

/** A poll waits this long between checks for the first `WRITE_POLL_FAST_WINDOW_MS`. */
export const WRITE_POLL_FAST_MS = 1000
export const WRITE_POLL_FAST_WINDOW_MS = 10_000
/** ...and this long after that. */
export const WRITE_POLL_SLOW_MS = 5000
/** How long a queued write may stay pending before it is treated as unavailable, when Locus names no `poll_until`. */
export const WRITE_POLL_WINDOW_MS = 30 * 60 * 1000

/** How many writes are waiting on Locus right now, for the document's "Saving…". */
let pendingWrites = 0
const pendingListeners = new Set<() => void>()
const notifyPending = (): void => pendingListeners.forEach((listener) => listener())

/** `useSyncExternalStore` subscription to `pendingWriteCount`. */
export function subscribePendingWrites(listener: () => void): () => void {
  pendingListeners.add(listener)
  return () => {
    pendingListeners.delete(listener)
  }
}

/** The number of queued writes being polled. */
export function pendingWriteCount(): number {
  return pendingWrites
}

type Fetcher = (path: string, init?: RequestInit) => Promise<Response>

/** A write Locus accepted for later: its id, and when Locus stops expecting it to finish (epoch ms), if it says. */
interface QueuedWrite {
  id: string
  pollUntil: number | null
}

/** `poll_until` as epoch milliseconds, or null when Locus sent none or sent something that is not a time. */
function pollUntilOf(body: { poll_until?: unknown } | null): number | null {
  if (typeof body?.poll_until !== 'string') return null
  const until = Date.parse(body.poll_until)
  return Number.isNaN(until) ? null : until
}

/** The queued write when `res` is Locus accepting it for later (202 with `Preference-Applied`). */
async function queuedWrite(res: Response): Promise<QueuedWrite | null> {
  // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name and token
  if (res.status !== 202 || !(res.headers.get('Preference-Applied') ?? '').toLowerCase().includes('respond-async')) {
    return null
  }
  const body = (await res.json().catch(() => null)) as { write?: unknown; poll_until?: unknown } | null
  return typeof body?.write === 'string' && body.write !== '' ? { id: body.write, pollUntil: pollUntilOf(body) } : null
}

/** What a 200 from `GET writes/{id}` says: whether the write is still waiting, and until when to ask. */
async function pendingState(res: Response, id: string): Promise<{ pending: boolean; pollUntil: number | null }> {
  if (res.status !== 200) return { pending: false, pollUntil: null }
  const body = (await res.clone().json().catch(() => null)) as { write?: unknown; state?: unknown; poll_until?: unknown } | null
  const pending = body !== null && typeof body === 'object' && body.write === id && typeof body.state === 'string'
  return { pending, pollUntil: pending ? pollUntilOf(body) : null }
}

/**
 * Polls `GET writes/{id}` until the write is done, every `WRITE_POLL_FAST_MS`
 * for the first `WRITE_POLL_FAST_WINDOW_MS`, then every `WRITE_POLL_SLOW_MS`,
 * until the time Locus names in `poll_until` (the latest answer's), or for up
 * to `WRITE_POLL_WINDOW_MS` when it names none (then `WriteTimedOutError`).
 * Resolves to the response the synchronous call would have given. The write is already
 * recorded, so it is never sent again: a 429 waits its Retry-After and a
 * proxy's 502-504 or 520-527 waits for the next poll, both inside the window;
 * any other refusal, Locus's own 503 `unavailable` included, is thrown as the
 * write's outcome. `track: false` keeps a background write out of
 * `pendingWriteCount`.
 */
export async function pollWrite(
  id: string,
  fetcher: Fetcher = locusFetch,
  { track = true, pollUntil = null }: { track?: boolean; pollUntil?: number | null } = {},
): Promise<Response> {
  let waited = 0
  let until = pollUntil
  if (track) {
    pendingWrites++
    notifyPending()
  }
  try {
    for (;;) {
      const wait = waited < WRITE_POLL_FAST_WINDOW_MS ? WRITE_POLL_FAST_MS : WRITE_POLL_SLOW_MS
      await sleep(wait)
      waited += wait
      try {
        const res = await fetcher(`/writes/${encodeURIComponent(id)}`)
        const state = await pendingState(res, id)
        if (!state.pending) return res
        until = state.pollUntil ?? until
      } catch (err) {
        if (err instanceof RateLimitedError) {
          await sleep(err.retryAfter * 1000)
          waited += err.retryAfter * 1000
        } else if (!(err instanceof UnavailableError) || err.code !== null) {
          throw err
        }
      }
      if (until === null ? waited >= WRITE_POLL_WINDOW_MS : Date.now() >= until) throw new WriteTimedOutError()
    }
  } finally {
    if (track) {
      pendingWrites--
      notifyPending()
    }
  }
}

/**
 * Sends a write asking Locus to answer at once (`Prefer: respond-async`) and
 * to say later how it went. A 202 that names the preference applied is polled
 * to its outcome (`pollWrite`); any other answer is the write's own, as an
 * older Locus gives it. `retryWrite` resends only a refusal of the initial
 * request; once Locus has queued the write it is never sent again. `run` wraps
 * the send and the poll each (a caller's sign-in loop): a sign-in during the
 * poll polls again, and a declined one returns what `run` returns instead.
 */
export async function locusWrite<D = never>(
  path: string,
  init: RequestInit = {},
  fetcher: Fetcher = locusFetch,
  { track, run = (step) => step() }: { track?: boolean; run?: <T>(step: () => Promise<T>) => Promise<T | D> } = {},
): Promise<Response | D> {
  // One key for every send of this write, so a resend after a lost answer is the same write to Locus.
  const key = crypto.randomUUID()
  const sent = await run(() =>
    retryWrite(async (): Promise<{ response: Response } | { queued: QueuedWrite }> => {
      const headers = new Headers(init.headers)
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name and value
      headers.set('Prefer', 'respond-async')
      // oxlint-disable-next-line lingui/no-unlocalized-strings -- header name
      headers.set('Idempotency-Key', key)
      const res = await fetcher(path, { ...init, headers })
      const queued = await queuedWrite(res.clone())
      return queued === null ? { response: res } : { queued }
    }),
  )
  if (typeof sent !== 'object' || sent === null || !('queued' in sent || 'response' in sent)) return sent as D
  if ('response' in sent) return sent.response
  const polled = await run(() => pollWrite(sent.queued.id, fetcher, { track, pollUntil: sent.queued.pollUntil }))
  return polled
}

/**
 * Uploads a model's bytes and returns the upload id a save names. The parts
 * go one after another. A part is re-sent once, `PART_RETRY_BACKOFF_MS`
 * later, after a network error or 5xx, and waits out up to
 * `PART_THROTTLE_WAITS` 429s for their Retry-After.
 */
export async function uploadModel(bytes: Uint8Array<ArrayBuffer>, name: string): Promise<string> {
  if (bytes.byteLength === 0) {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- programming error: a saved model is never empty
    throw new RangeError(`Cannot upload ${name}: the model is empty`)
  }
  const created = await locusFetch('/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, size: bytes.byteLength }),
  })
  const { id } = (await created.json()) as { id?: unknown }
  if (typeof id !== 'string' || id === '') {
    // oxlint-disable-next-line lingui/no-unlocalized-strings -- log text; the caller words the toast
    throw new LocusRequestError(created.status, 'Locus answered the upload without an id')
  }

  const parts = Math.ceil(bytes.byteLength / UPLOAD_PART_BYTES)
  for (let n = 0; n < parts; n++) {
    const part = bytes.subarray(n * UPLOAD_PART_BYTES, (n + 1) * UPLOAD_PART_BYTES)
    const put = (): Promise<Response> =>
      locusFetch(`/uploads/${encodeURIComponent(id)}/${n}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: part,
      })
    let retried = false
    let throttleWaits = 0
    for (;;) {
      try {
        await put()
        break
      } catch (err) {
        if (err instanceof RateLimitedError && throttleWaits < PART_THROTTLE_WAITS) {
          throttleWaits++
          await sleep(err.retryAfter * 1000)
        } else if (isTransient(err) && !retried) {
          retried = true
          await sleep(PART_RETRY_BACKOFF_MS)
        } else {
          throw err
        }
      }
    }
  }
  return id
}
