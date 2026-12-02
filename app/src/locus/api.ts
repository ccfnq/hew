/**
 * The editor's client for Locus's modelling API, served same-origin at
 * `/locus/api/*` by the host that serves the editor (LOCUS.md).
 *
 * `locusFetch` sends the session cookie and, when the host answers 401
 * (signed out), signs in through a popup at `/__auth/start?popup=1` and
 * retries the request once. Every other refusal is thrown as a typed error
 * so the caller can choose its wording and retry policy:
 *
 * - `StaleSaveError` (409 `stale`): the file moved on since it was opened.
 * - `NameTakenError` (409 `name_taken`), `BusyError` (409 `busy`, retryable
 *   after a short wait).
 * - `ForbiddenError` (403): its message is Locus's own sentence.
 * - `UnavailableError` (502, 503, 504): Locus or its storage could not be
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

/** A refusal or failure answered by Locus (or the host in front of it). */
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
  readonly revision: number
  /** ISO 8601 time of the newer revision, or null when Locus does not say. */
  readonly savedAt: string | null
  /** Who saved the newer revision, or null when Locus does not say. */
  readonly savedBy: string | null
  /** Where to open the newer revision, when Locus offers one. */
  readonly openUrl: string | null
  constructor(message: string, revision: number, savedAt: string | null, savedBy: string | null, openUrl: string | null) {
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
  constructor(status: number, message: string) {
    super(status, message)
    this.name = 'UnavailableError'
  }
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

/**
 * Opens the sign-in popup and resolves once it reports success. Concurrent
 * callers share one popup. Rejects with `SignInRequiredError` when the
 * browser blocks the popup (it was not opened from a user gesture) or the
 * user closes it without signing in.
 */
export function signInToLocus(): Promise<void> {
  pendingSignIn ??= openSignInPopup().finally(() => {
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
    window.addEventListener('message', onMessage)
  })
}

/**
 * Fetches `LOCUS_API_PREFIX + path` with the session cookie. A 401 signs in
 * through the popup and retries once; any other non-2xx answer is thrown as
 * one of this module's errors. The request is not retried for anything else.
 */
export async function locusFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = (): Promise<Response> => fetch(LOCUS_API_PREFIX + path, { credentials: 'same-origin', ...init })
  let res = await send()
  if (res.status === 401) {
    await signInToLocus()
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
    if (body.error === 'stale' && typeof body.revision === 'number') {
      return new StaleSaveError(message, body.revision, text(body.saved_at), text(body.saved_by), text(body.open_url))
    }
    if (body.error === 'name_taken') return new NameTakenError(message)
    if (body.error === 'busy') return new BusyError(message)
  }
  if (res.status === 403) return new ForbiddenError(message)
  if (res.status === 502 || res.status === 503 || res.status === 504) return new UnavailableError(res.status, message)
  return new LocusRequestError(res.status, message)
}

/** A failure worth one more attempt: the network dropped, or Locus answered 5xx. */
function isTransient(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof LocusRequestError && err.status >= 500)
}

/**
 * Uploads a model's bytes and returns the upload id a save names. The parts
 * go one after another, each retried once on a network error or 5xx.
 */
export async function uploadModel(bytes: Uint8Array<ArrayBuffer>, name: string): Promise<string> {
  const created = await locusFetch('/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name, size: bytes.byteLength }),
  })
  const { id } = (await created.json()) as { id: string }

  const parts = Math.ceil(bytes.byteLength / UPLOAD_PART_BYTES)
  for (let n = 0; n < parts; n++) {
    const part = bytes.subarray(n * UPLOAD_PART_BYTES, (n + 1) * UPLOAD_PART_BYTES)
    const put = (): Promise<Response> =>
      locusFetch(`/uploads/${encodeURIComponent(id)}/${n}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
        body: part,
      })
    try {
      await put()
    } catch (err) {
      if (!isTransient(err)) throw err
      await put()
    }
  }
  return id
}
