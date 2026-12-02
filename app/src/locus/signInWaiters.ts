/**
 * The callers waiting on the "Sign in to Locus" prompt. Every `request` while
 * the prompt is open joins it rather than opening another, and one `settle`
 * (signed in, or cancelled) answers them all.
 */
export interface SignInWaiters {
  /** Shows the prompt (if it is not already showing) and waits for its answer. */
  request: () => Promise<boolean>
  /** Hides the prompt and answers every waiting caller. */
  settle: (signedIn: boolean) => void
}

export function signInWaiters(show: (open: boolean) => void): SignInWaiters {
  let waiting: Array<(signedIn: boolean) => void> = []
  return {
    request: () =>
      new Promise<boolean>((resolve) => {
        waiting.push(resolve)
        show(true)
      }),
    settle: (signedIn) => {
      const answered = waiting
      waiting = []
      show(false)
      for (const resolve of answered) resolve(signedIn)
    },
  }
}
