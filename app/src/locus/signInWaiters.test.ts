import { describe, expect, it, vi } from 'vitest'
import { signInWaiters } from './signInWaiters'

describe('signInWaiters', () => {
  it('answers two callers waiting on one prompt with one sign-in', async () => {
    const show = vi.fn()
    const waiters = signInWaiters(show)
    const first = waiters.request()
    const second = waiters.request()
    expect(show).toHaveBeenLastCalledWith(true)

    waiters.settle(true)
    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(show).toHaveBeenLastCalledWith(false)
  })

  it('answers both with a cancel, and a later request waits on a new prompt', async () => {
    const waiters = signInWaiters(vi.fn())
    const both = Promise.all([waiters.request(), waiters.request()])
    waiters.settle(false)
    expect(await both).toEqual([false, false])

    let later: boolean | undefined
    void waiters.request().then((v) => { later = v })
    await Promise.resolve()
    expect(later).toBeUndefined()
    waiters.settle(true)
    await vi.waitFor(() => expect(later).toBe(true))
  })
})
