#!/usr/bin/env node
// tldraw-sync: copy the global board script (./global) into every open, locally
// owned tldraw Desktop board as script/_global/, and add the config.js/main.js
// stubs that load it. Boards can't import files from outside their own
// script/ dir (symlinks are rejected, URL imports are blocked), so each board
// gets a real copy. That copy travels with the .tldraw file.
//
//   tldraw-sync            sync open boards once
//   tldraw-sync --watch    keep syncing: new boards, and edits to ./global
//   tldraw-sync --dry-run  report what would change
//   tldraw-sync --only X   only the board named X
//
// A board opts out with an empty script/.no-global file.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GLOBAL_DIR = path.join(HERE, 'global')
const STUB_DIR = path.join(HERE, 'stubs')
const SERVER_JSON = path.join(os.homedir(), 'Library/Application Support/tldraw/server.json')
const POLL_MS = 5000

const argv = process.argv.slice(2)
const args = new Set(argv)
const WATCH = args.has('--watch')
const DRY = args.has('--dry-run')
const ONLY = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null
if (args.has('-h') || args.has('--help')) {
	console.log('usage: tldraw-sync [--watch] [--dry-run] [--only BOARD_NAME]')
	process.exit(0)
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

// ---- app API ------------------------------------------------------------------

function server() {
	try {
		const { port, token } = JSON.parse(fs.readFileSync(SERVER_JSON, 'utf8'))
		return { base: `http://127.0.0.1:${port}`, token }
	} catch {
		return null // app not running
	}
}

async function call(srv, method, route, body) {
	const res = await fetch(srv.base + route, {
		method,
		headers: { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	})
	const json = await res.json().catch(() => ({}))
	if (!res.ok || json.success === false) {
		throw new Error(`${method} ${route}: ${res.status} ${json.error ?? JSON.stringify(json)}`)
	}
	return json.result ?? json
}

const listDocs = (srv) =>
	call(srv, 'POST', '/api/search', {
		code: 'return (await api.getDocs()).map(d => ({ id: d.id, name: d.name, ownership: d.ownership, filePath: d.filePath }))',
	})

// ---- files --------------------------------------------------------------------

function walk(dir, rel = '') {
	if (!fs.existsSync(dir)) return []
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const r = path.join(rel, e.name)
		return e.isDirectory() ? walk(path.join(dir, e.name), r) : [r]
	})
}

function sourceDigest() {
	const h = createHash('sha256')
	for (const dir of [GLOBAL_DIR, STUB_DIR])
		for (const f of walk(dir).sort()) h.update(f).update(fs.readFileSync(path.join(dir, f)))
	return h.digest('hex')
}

const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null)

// Write only when content differs; returns true if it (would have) changed.
function put(p, content) {
	if (read(p) === content) return false
	if (!DRY) {
		fs.mkdirSync(path.dirname(p), { recursive: true })
		fs.writeFileSync(p, content)
	}
	return true
}

// ---- one board ----------------------------------------------------------------

async function syncDoc(srv, doc) {
	const ws = await call(srv, 'POST', `/api/doc/${doc.id}/script-workspace`, {})
	const dir = ws.scriptDir
	if (fs.existsSync(path.join(dir, '.no-global'))) return { skipped: 'opted out' }

	const changed = []
	const warnings = []

	// _global/ mirrors ./global exactly.
	const dest = path.join(dir, '_global')
	const want = new Set(walk(GLOBAL_DIR))
	for (const f of want) if (put(path.join(dest, f), read(path.join(GLOBAL_DIR, f)))) changed.push(`_global/${f}`)
	for (const f of walk(dest))
		if (!want.has(f)) {
			if (!DRY) fs.rmSync(path.join(dest, f))
			changed.push(`-_global/${f}`)
		}

	// Stubs: write only where the board has nothing of its own.
	const cfg = path.join(dir, 'config.js')
	const cfgText = read(cfg)
	if (cfgText === null) {
		put(cfg, read(path.join(STUB_DIR, 'config.js')))
		changed.push('config.js')
	} else if (!cfgText.includes('_global/config.js')) {
		warnings.push("config.js is the board's own; add: import applyGlobal from './_global/config.js'")
	}
	const main = path.join(dir, 'main.js')
	if (ws.isDefaultScript) {
		if (put(main, read(path.join(STUB_DIR, 'main.js')))) changed.push('main.js')
	} else if (!(read(main) ?? '').includes('_global/main.js')) {
		warnings.push("main.js is the board's own; add: import runGlobal from './_global/main.js'")
	}

	if (changed.length && !DRY) await settle(srv, doc)
	return { changed, warnings }
}

// Wait for the app to embed the new files, then save boards that have a file.
async function settle(srv, doc) {
	const id = doc.id
	for (let i = 0; i < 40; i++) {
		const s = await call(srv, 'GET', `/api/doc/${id}/script-status`)
		if (s.state === 'applied') break
		if (s.state === 'error') throw new Error(`script error: ${s.lastApplyError ?? s.errorLogPath}`)
		await new Promise((r) => setTimeout(r, 250))
	}
	if (doc.filePath) await call(srv, 'POST', `/api/doc/${id}/exec`, { code: 'await helpers.saveDoc()' })
}

// ---- loop ---------------------------------------------------------------------

const synced = new Map() // doc id -> source digest it last got

let running = false
async function pass() {
	if (running) return
	running = true
	try {
		await syncOpen()
	} finally {
		running = false
	}
}

async function syncOpen() {
	const srv = server()
	if (!srv) return
	let docs
	try {
		docs = await listDocs(srv)
	} catch {
		return // app quitting or stale server.json
	}
	const digest = sourceDigest()
	const open = new Set(docs.map((d) => d.id))
	for (const id of synced.keys()) if (!open.has(id)) synced.delete(id)

	for (const doc of docs) {
		if (doc.ownership !== 'local' || synced.get(doc.id) === digest) continue
		if (ONLY && doc.name !== ONLY) continue
		try {
			const r = await syncDoc(srv, doc)
			synced.set(doc.id, digest)
			if (r.skipped) continue
			if (r.changed.length) log(`${DRY ? 'would update' : 'updated'} ${doc.name}: ${r.changed.join(', ')}`)
			for (const w of r.warnings) log(`${doc.name}: ${w}`)
			if (r.changed.length && !doc.filePath) log(`${doc.name}: never saved; changes stay unsaved`)
		} catch (e) {
			log(`${doc.name}: ${e.message}`)
		}
	}
}

await pass()
if (WATCH) {
	let timer
	const kick = () => {
		clearTimeout(timer)
		timer = setTimeout(pass, 300)
	}
	fs.watch(HERE, { recursive: true }, kick)
	setInterval(pass, POLL_MS)
}
