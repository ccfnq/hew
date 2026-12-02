import type { LocusPickOptions, LocusPickResult } from '../io/locusFileHost'

/**
 * The Locus host's `pick`, answered by the picker App renders. One request is
 * open at a time: a new one answers a still-open request with null (a
 * cancel) before taking its place, and `settle` closes the picker and
 * answers the open request.
 */
export interface PickerRequests {
  /** Shows the picker for `opts` and waits for its answer (null = cancelled). */
  pick: (opts: LocusPickOptions) => Promise<LocusPickResult | null>
  /** Hides the picker and answers the open request. */
  settle: (result: LocusPickResult | null) => void
}

export function pickerRequests(show: (opts: LocusPickOptions | null) => void): PickerRequests {
  let waiting: ((result: LocusPickResult | null) => void) | null = null
  return {
    pick: (opts) =>
      new Promise((resolve) => {
        waiting?.(null)
        waiting = resolve
        show(opts)
      }),
    settle: (result) => {
      const resolve = waiting
      waiting = null
      show(null)
      resolve?.(result)
    },
  }
}
