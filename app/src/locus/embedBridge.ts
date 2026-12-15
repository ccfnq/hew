/**
 * The editor's side of being framed by a Locus page. The page sends Hew API
 * envelopes; each runs on the document on screen, on the person's own undo
 * history, through the same path as a desktop live connection
 * (`dispatchFrameNow`). The page can also ask for the app's own Save. The
 * editor tells the page which file it has open and whether it is unsaved.
 *
 * Messages are accepted only from the parent window at the one origin the
 * build names (`VITE_HEW_EMBED_ORIGIN`), and answered only to it.
 *
 * In, from the page, each refused `not_open` when its `nodeId` is not the open file:
 * - `{source:'locus', type:'dispatch', id, nodeId?, frames:[{method, params}]}`
 * - `{source:'locus', type:'save', id, nodeId?}`
 *
 * Out, to the page:
 * - `{source:'hew', type:'reply', id, replies, nodeId, revision, dirty}`, where
 *   `replies` holds each frame's JSON-RPC reply in order.
 * - `{source:'hew', type:'saved', id, nodeId, revision}`
 * - `{source:'hew', type:'refused', id, error:{code, message, revision?, saved_by?}}`
 * - `{source:'hew', type:'opened', nodeId, revision}`
 * - `{source:'hew', type:'dirty', dirty}`
 */
import { beforeDispatch, dispatchFrameNow, type LiveBridgeDeps } from '../api/liveBridge'

export interface SaveRefusal {
  code: string
  message: string
  revision?: string
  saved_by?: string | null
}

export interface EmbedBridgeDeps {
  /** Runs one JSON-RPC frame on the open document and returns its reply frame. */
  dispatch: (frame: string) => string | undefined
  /** The app's own Save of the open document. */
  save: () => Promise<{ nodeId: string; revision: string } | { refused: SaveRefusal }>
  current: () => { nodeId: string | null; revision: string | null; dirty: boolean }
}

export interface EmbedWindow {
  parent: { postMessage: (message: unknown, targetOrigin: string) => void }
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void
  removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void
}

export interface EmbedBridge {
  opened: (nodeId: string, revision: string) => void
  dirty: (dirty: boolean) => void
  stop: () => void
}

const INERT: EmbedBridge = { opened: () => {}, dirty: () => {}, stop: () => {} }

interface Frame { method: string; params?: unknown }

/** `nodeId`: the Locus file the request is about; absent, any open document answers. */
type Incoming =
  | { source: 'locus'; type: 'dispatch'; id: string; nodeId?: string; frames: Frame[] }
  | { source: 'locus'; type: 'save'; id: string; nodeId?: string }

function incoming(data: unknown): Incoming | null {
  if (typeof data !== 'object' || data === null) return null
  const m = data as Record<string, unknown>
  if (m.source !== 'locus' || typeof m.id !== 'string') return null
  const about = typeof m.nodeId === 'string' ? { nodeId: m.nodeId } : {}
  if (m.type === 'save') return { source: 'locus', type: 'save', id: m.id, ...about }
  if (m.type === 'dispatch' && Array.isArray(m.frames)) {
    const frames = m.frames.filter(
      (f): f is Frame => typeof f === 'object' && f !== null && typeof (f as Frame).method === 'string',
    )
    if (frames.length !== m.frames.length) return null
    return { source: 'locus', type: 'dispatch', id: m.id, ...about, frames }
  }
  return null
}

/** A request about a Locus file other than the one open, which Locus reads as `not_open`. */
// oxlint-disable-next-line lingui/no-unlocalized-strings -- live-API refusal text, English
const NOT_OPEN = { code: 'not_open', message: 'Another model is open.' }

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Starts the bridge in `win` when it is framed; inert otherwise. */
export function startEmbedBridge(deps: EmbedBridgeDeps, opts: { win: EmbedWindow; origin: string }): EmbedBridge {
  const { win, origin } = opts
  if (origin === '' || (win.parent as unknown) === win) return INERT
  const post = (msg: Record<string, unknown>): void => win.parent.postMessage({ source: 'hew', ...msg }, origin)

  let nextId = 1
  const runFrames = (frames: Frame[]): unknown[] =>
    frames.map((f) => {
      const reply = deps.dispatch(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: f.method, params: f.params ?? {} }))
      return reply === undefined ? null : (JSON.parse(reply) as unknown)
    })

  const listener = (event: MessageEvent): void => {
    if (event.origin !== origin || event.source !== (win.parent as unknown)) return
    const msg = incoming(event.data)
    if (msg === null) return
    if (msg.nodeId !== undefined && msg.nodeId !== deps.current().nodeId) {
      post({ type: 'refused', id: msg.id, error: NOT_OPEN })
      return
    }
    if (msg.type === 'dispatch') {
      try {
        const replies = runFrames(msg.frames)
        post({ type: 'reply', id: msg.id, replies, ...deps.current() })
      } catch (err) {
        post({ type: 'refused', id: msg.id, error: { code: 'internal', message: message(err) } })
      }
      return
    }
    deps.save().then(
      (out) => post('refused' in out ? { type: 'refused', id: msg.id, error: out.refused } : { type: 'saved', id: msg.id, ...out }),
      (err: unknown) => post({ type: 'refused', id: msg.id, error: { code: 'internal', message: message(err) } }),
    )
  }
  win.addEventListener('message', listener)

  return {
    opened: (nodeId, revision) => post({ type: 'opened', nodeId, revision }),
    dirty: (dirty) => post({ type: 'dirty', dirty }),
    stop: () => win.removeEventListener('message', listener),
  }
}

/**
 * Dispatches frames on the open document through one app-grant connection,
 * opened on first use with `hello` and `attach` as a live connection does.
 */
export function frameDispatcher(live: LiveBridgeDeps): (frame: string) => string | undefined {
  let conn: number | null = null
  let sceneOfConn: unknown = null
  return (frame) => {
    const scene = live.getScene()
    if (scene === null) throw new Error('No model is open.')
    const send = (f: string): string | undefined => {
      const method = (JSON.parse(f) as { method?: string }).method
      beforeDispatch(live, scene, method)
      return dispatchFrameNow(live, scene, conn as number, f)
    }
    if (conn === null || sceneOfConn !== scene) {
      conn = scene.api_connection_open()
      sceneOfConn = scene
      send(JSON.stringify({ jsonrpc: '2.0', id: 'hello', method: 'hew.meta.hello', params: { protocol: 1 } }))
      send(JSON.stringify({ jsonrpc: '2.0', id: 'attach', method: 'hew.doc.attach', params: {} }))
    }
    return send(frame)
  }
}
