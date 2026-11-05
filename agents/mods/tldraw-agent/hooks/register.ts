// tldraw-agent: the session side of tldraw Desktop's "Send to agent" button.
//
// The button (tldraw-global, home/.config/tldraw-global) writes a request to
// the page's meta.agentRequest; the renderer can't reach the network. While
// /tldraw-listen is on, this mod polls the boards this Mac owns through the
// app's local HTTP API, marks each request taken (meta.agentTaken; the button
// turns green), screenshots the region and submits a prompt. Only listening
// sessions take requests, so one session gets each press. A board joined
// from another Mac is left to its host, whose copy holds the same request.

import { atom, read, update } from 'claude-code'
import type { Engine, Register, Timer } from 'claude-code'

const listening = atom({ plugin: 'tldraw-agent', key: 'listening' } as const, false, {
  shape: 'listening-1',
})

const POLL_MS = 1500
const STALE_MS = 5 * 60_000 // ignore presses older than this

type Server = { base: string; token: string }
type Doc = { id: string; name: string; ownership: string }
type Request = {
  id: string
  pageName: string
  at: number
  pageId: string
  shapeIds: string[]
  bounds: { x: number; y: number; w: number; h: number }
  texts: { id: string; type: string; text: string }[]
}

// Runs in the board's renderer: take each page's pending request, mark it
// taken (the button turns green, on every client of a shared board), save,
// and add the selection's typed text.
const DRAIN = `
const pending = editor.getPages().filter(p => p.meta?.agentRequest && p.meta.agentRequest.id !== p.meta.agentTaken)
if (!pending.length) return []
editor.run(() => {
  for (const p of pending) editor.updatePage({ id: p.id, meta: { ...p.meta, agentTaken: p.meta.agentRequest.id } })
}, { history: 'ignore' })
try { await helpers.saveDoc() } catch {}
return pending.map(p => {
  const i = p.meta.agentRequest
  return {
    ...i,
    pageName: p.name,
    texts: i.shapeIds
      .map(id => editor.getShape(id))
      .filter(Boolean)
      .map(s => ({ id: s.id, type: s.type, text: helpers.richTextToPlainText(s.props.richText ?? s.props.text ?? '') }))
      .filter(t => t.text.trim()),
  }
})`

let home: string | undefined
let timer: Timer | undefined
let busy = false
let last: { key: string; at: number } | undefined // drops a double press

async function server($: Engine): Promise<Server | undefined> {
  home ??= (await $.process.run(['printenv', 'HOME'])).stdout.trim()
  try {
    const raw = await $.fs.read(`${home}/Library/Application Support/tldraw/server.json`)
    const { port, token } = JSON.parse(raw)
    return { base: `http://127.0.0.1:${port}`, token }
  } catch {
    return undefined // app not running
  }
}

async function api($: Engine, srv: Server, route: string, code: string): Promise<any> {
  const res = await $.http.fetch(srv.base + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  })
  const json = JSON.parse(res.text || '{}')
  if (!res.ok || json.success === false) throw new Error(json.error ?? `HTTP ${res.status}`)
  return json.result
}

function prompt(doc: Doc, r: Request, shot: string | undefined): string {
  const b = r.bounds
  const region = `x ${Math.round(b.x)}, y ${Math.round(b.y)}, w ${Math.round(b.w)}, h ${Math.round(b.h)}`
  const what = r.shapeIds.length
    ? `the selection (${r.shapeIds.length} shapes: ${r.shapeIds.join(', ')})`
    : 'the visible canvas (nothing selected)'
  const typed = r.texts.length
    ? `\nTyped text in it:\n${r.texts.map(t => `- ${t.id} (${t.type}): ${t.text}`).join('\n')}`
    : ''
  return [
    `[tldraw] "Send to agent" from board "${doc.name}" (doc id ${doc.id}, page "${r.pageName}" ${r.pageId}).`,
    `It sent ${what}, page region ${region}.`,
    shot
      ? `Screenshot of the region: ${shot}. Read it first: handwriting is the main input.`
      : 'No screenshot could be taken; read the shapes with the tldraw-offline skill.',
    typed,
    '',
    'Do what the handwriting asks. Answer on the canvas with the tldraw-offline skill: put the reply beside the region (right of it, or below when there is no room), unless the ask says where. Keep any chat reply to one line.',
    `Reply style: a text shape with props { font: 'sans', size: 'l', color: 'light-blue' }, an id starting "agent-reply-", meta { agentReply: true }, clear of the user's ink.`,
  ]
    .filter(Boolean)
    .join('\n')
}

async function poll($: Engine) {
  if (busy) return
  busy = true
  try {
    const srv = await server($)
    if (!srv) return
    const docs: Doc[] = await api(
      $,
      srv,
      '/api/search',
      'return (await api.getDocs()).map(d => ({ id: d.id, name: d.name, ownership: d.ownership }))',
    )
    for (const doc of docs) {
      if (doc.ownership !== 'local') continue // a joined board's host delivers
      let items: Request[]
      try {
        items = await api($, srv, `/api/doc/${doc.id}/exec`, DRAIN)
      } catch {
        continue // window closing or reloading
      }
      for (const r of items) {
        if (Date.now() - r.at > STALE_MS) continue
        const key = `${doc.id} ${r.pageId} ${r.shapeIds.join(',')} ${JSON.stringify(r.bounds)}`
        if (last && last.key === key && r.at - last.at < 2000) continue
        last = { key, at: r.at }
        let shot: string | undefined
        try {
          const s = await api(
            $,
            srv,
            '/api/search',
            `return await api.getScreenshot(${JSON.stringify(doc.id)}, { size: 'large', bounds: ${JSON.stringify(r.bounds)} })`,
          )
          shot = s.filePath
        } catch {}
        $.ui.toast(`tldraw: request from ${doc.name}`)
        await $.prompt.submit({ text: prompt(doc, r, shot) })
      }
    }
  } catch (err) {
    $.ui.log(`tldraw-agent: ${err instanceof Error ? err.message : String(err)}`, { to: 'debug' })
  } finally {
    busy = false
  }
}

function start($: Engine) {
  timer?.cancel()
  timer = $.clock.every(POLL_MS, () => void poll($))
  $.ui.status('tldraw: listening')
}

function stop($: Engine) {
  timer?.cancel()
  timer = undefined
  $.ui.status(undefined)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'tldraw-listen',
      description: 'Toggle receiving tldraw "Send to agent" presses in this session',
      argumentHint: '[on|off]',
      immediate: true,
    })
    if (await read($, listening)) start($) // survives a mod reload
    return next(e)
  })

  on('command.run', { command: 'tldraw-listen' }, async ($, e) => {
    const arg = e.args.trim()
    const now = arg === 'on' ? true : arg === 'off' ? false : !(await read($, listening))
    await update($, listening, () => now)
    if (now) start($)
    else stop($)
    return {
      text: now
        ? 'tldraw: listening. "Send to agent" presses on any open board come to this session.'
        : 'tldraw: stopped listening.',
    }
  })
}
