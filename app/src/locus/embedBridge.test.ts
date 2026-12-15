import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('../api/liveBridge', () => ({
  beforeDispatch: vi.fn(),
  dispatchFrameNow: vi.fn(),
}))

import { beforeDispatch, dispatchFrameNow } from '../api/liveBridge'
import type { LiveBridgeDeps } from '../api/liveBridge'
import { frameDispatcher, startEmbedBridge, type EmbedBridgeDeps, type EmbedWindow } from './embedBridge'

const LOCUS = 'https://locus.example'

interface Posted { message: unknown; origin: string }

function fakeWindow(): { win: EmbedWindow; parent: { postMessage: (m: unknown, o: string) => void }; posted: Posted[]; send: (data: unknown, origin?: string, source?: unknown) => Promise<void> } {
  const posted: Posted[] = []
  const parent = { postMessage: (message: unknown, origin: string) => posted.push({ message, origin }) }
  let listener: ((e: MessageEvent) => void) | null = null
  const win: EmbedWindow = {
    parent,
    addEventListener: (_type: 'message', fn: (e: MessageEvent) => void) => { listener = fn },
    removeEventListener: () => { listener = null },
  }
  const send = async (data: unknown, origin = LOCUS, source: unknown = parent): Promise<void> => {
    listener?.({ data, origin, source } as unknown as MessageEvent)
    await new Promise((r) => setTimeout(r, 0))
  }
  return { win, parent, posted, send }
}

function deps(overrides: Partial<EmbedBridgeDeps> = {}): EmbedBridgeDeps {
  return {
    dispatch: vi.fn((frame: string) => {
      const { id } = JSON.parse(frame) as { id: number }
      return JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } })
    }),
    save: vi.fn(async () => ({ nodeId: 'n1', revision: 'r2' })),
    current: () => ({ nodeId: 'n1', revision: 'r1', dirty: false }),
    ...overrides,
  }
}

describe('startEmbedBridge', () => {
  it('ignores a message from another origin', async () => {
    const w = fakeWindow()
    const d = deps()
    startEmbedBridge(d, { win: w.win, origin: LOCUS })
    await w.send({ source: 'locus', type: 'dispatch', id: 'a', frames: [{ method: 'hew.query.scene', params: {} }] }, 'https://evil.example')
    expect(d.dispatch).not.toHaveBeenCalled()
    expect(w.posted).toEqual([])
  })

  it('ignores a message whose source is not the parent', async () => {
    const w = fakeWindow()
    const d = deps()
    startEmbedBridge(d, { win: w.win, origin: LOCUS })
    await w.send({ source: 'locus', type: 'dispatch', id: 'a', frames: [{ method: 'hew.query.scene', params: {} }] }, LOCUS, {})
    expect(d.dispatch).not.toHaveBeenCalled()
  })

  it('answers dispatch with each reply in order and what is open', async () => {
    const w = fakeWindow()
    const d = deps({ current: () => ({ nodeId: 'n1', revision: 'r1', dirty: true }) })
    startEmbedBridge(d, { win: w.win, origin: LOCUS })
    await w.send({
      source: 'locus', type: 'dispatch', id: 'a',
      frames: [{ method: 'hew.query.scene', params: {} }, { method: 'hew.doc.transact', params: { label: 'x', commands: [] } }],
    })
    const sent = (d.dispatch as ReturnType<typeof vi.fn>).mock.calls.map((c) => JSON.parse(c[0] as string) as { method: string })
    expect(sent.map((f) => f.method)).toEqual(['hew.query.scene', 'hew.doc.transact'])
    expect(w.posted).toHaveLength(1)
    expect(w.posted[0].origin).toBe(LOCUS)
    expect(w.posted[0].message).toMatchObject({
      source: 'hew', type: 'reply', id: 'a', nodeId: 'n1', revision: 'r1', dirty: true,
      replies: [{ result: { ok: true } }, { result: { ok: true } }],
    })
  })

  it('refuses a request about another model than the one open, running nothing', async () => {
    const w = fakeWindow()
    const d = deps({ current: () => ({ nodeId: 'n2', revision: 'r1', dirty: false }) })
    startEmbedBridge(d, { win: w.win, origin: LOCUS })
    await w.send({ source: 'locus', type: 'dispatch', id: 'a', nodeId: 'n1', frames: [{ method: 'hew.query.scene', params: {} }] })
    await w.send({ source: 'locus', type: 'save', id: 's', nodeId: 'n1' })
    expect(d.dispatch).not.toHaveBeenCalled()
    expect(d.save).not.toHaveBeenCalled()
    expect(w.posted.map((p) => p.message)).toEqual([
      { source: 'hew', type: 'refused', id: 'a', error: { code: 'not_open', message: 'Another model is open.' } },
      { source: 'hew', type: 'refused', id: 's', error: { code: 'not_open', message: 'Another model is open.' } },
    ])
  })

  it('answers a dispatch that throws as refused', async () => {
    const w = fakeWindow()
    startEmbedBridge(deps({ dispatch: () => { throw new Error('boom') } }), { win: w.win, origin: LOCUS })
    await w.send({ source: 'locus', type: 'dispatch', id: 'a', frames: [{ method: 'hew.query.scene', params: {} }] })
    expect(w.posted[0].message).toMatchObject({ source: 'hew', type: 'refused', id: 'a', error: { code: 'internal', message: 'boom' } })
  })

  it('answers save with the saved revision', async () => {
    const w = fakeWindow()
    startEmbedBridge(deps(), { win: w.win, origin: LOCUS })
    await w.send({ source: 'locus', type: 'save', id: 's' })
    expect(w.posted[0].message).toEqual({ source: 'hew', type: 'saved', id: 's', nodeId: 'n1', revision: 'r2' })
  })

  it('answers a refused save with its code', async () => {
    const w = fakeWindow()
    const refusal = { code: 'stale', message: 'moved on', revision: 'r9', saved_by: 'Pat' }
    startEmbedBridge(deps({ save: async () => ({ refused: refusal }) }), { win: w.win, origin: LOCUS })
    await w.send({ source: 'locus', type: 'save', id: 's' })
    expect(w.posted[0].message).toEqual({ source: 'hew', type: 'refused', id: 's', error: refusal })
  })

  it('posts opened and dirty to the parent', () => {
    const w = fakeWindow()
    const bridge = startEmbedBridge(deps(), { win: w.win, origin: LOCUS })
    bridge.opened('n2', 'r5')
    bridge.dirty(true)
    expect(w.posted.map((p) => p.message)).toEqual([
      { source: 'hew', type: 'opened', nodeId: 'n2', revision: 'r5' },
      { source: 'hew', type: 'dirty', dirty: true },
    ])
  })

  it('does nothing when the editor is not framed', async () => {
    const w = fakeWindow()
    const d = deps()
    const self = { ...w.win }
    self.parent = self as unknown as EmbedWindow['parent']
    const bridge = startEmbedBridge(d, { win: self, origin: LOCUS })
    bridge.opened('n2', 'r5')
    expect(w.posted).toEqual([])
  })
})

describe('frameDispatcher', () => {
  beforeEach(() => {
    vi.mocked(dispatchFrameNow).mockReset()
    vi.mocked(beforeDispatch).mockReset()
  })

  it('opens one connection, says hello and attaches before the first frame', () => {
    const scene = { api_connection_open: vi.fn(() => 7) }
    const live = { getScene: () => scene } as unknown as LiveBridgeDeps
    vi.mocked(dispatchFrameNow).mockImplementation((_d, _s, _c, frame) => {
      const { id } = JSON.parse(frame) as { id: number }
      return JSON.stringify({ jsonrpc: '2.0', id, result: {} })
    })
    const dispatch = frameDispatcher(live)
    dispatch(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'hew.query.scene', params: {} }))
    dispatch(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'hew.doc.save', params: {} }))
    expect(scene.api_connection_open).toHaveBeenCalledOnce()
    const methods = vi.mocked(dispatchFrameNow).mock.calls.map((c) => (JSON.parse(c[3]) as { method: string }).method)
    expect(methods).toEqual(['hew.meta.hello', 'hew.doc.attach', 'hew.query.scene', 'hew.doc.save'])
    expect(vi.mocked(dispatchFrameNow).mock.calls.every((c) => c[2] === 7)).toBe(true)
    expect(vi.mocked(beforeDispatch).mock.calls.map((c) => c[2])).toContain('hew.doc.save')
  })

  it('refuses when no document is open', () => {
    const live = { getScene: () => null } as unknown as LiveBridgeDeps
    expect(() => frameDispatcher(live)('{}')).toThrow('No model is open.')
  })
})
