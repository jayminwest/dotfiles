// Global editor config, applied to every board by its script/config.js stub:
//   import applyGlobal from './_global/config.js'
//   export default ({ config }) => applyGlobal(config)
// Source of truth: ~/.dotfiles/home/.config/tldraw-global/global. Do not edit
// a board's _global/ copy; `tldraw-sync` overwrites it.

import { createElement, Fragment, useEffect, useState } from 'react'
import {
	ArrowShapeUtil,
	DrawShapeUtil,
	GeoShapeUtil,
	HighlightShapeUtil,
	NoteShapeUtil,
	TextShapeUtil,
	atom,
	useEditor,
	useValue,
} from 'tldraw'
import { agentButton, agentWait, bigSizes, dots, maxPointsPerShape } from './settings.js'

const STEPS = ['s', 'm', 'l', 'xl', ...Object.keys(bigSizes)]
const SIZED_TYPES = ['text', 'geo', 'note', 'arrow']
const GRID_KEY = 'tldraw-global.dots'

// ---- dot grid ---------------------------------------------------------------

function readGridPref() {
	try {
		const v = localStorage.getItem(GRID_KEY)
		return v === null ? dots.enabledByDefault : v === '1'
	} catch {
		return dots.enabledByDefault
	}
}
const gridOn = atom('tldraw-global.dots', readGridPref())

function toggleGrid() {
	const next = !gridOn.get()
	gridOn.set(next)
	try {
		localStorage.setItem(GRID_KEY, next ? '1' : '0')
	} catch {}
}

function DotGrid() {
	const editor = useEditor()
	const on = useValue('dots on', () => gridOn.get(), [])
	const cam = useValue('camera', () => editor.getCamera(), [editor])
	if (!on) return null
	let step = dots.spacing * cam.z
	while (step < dots.minScreenSpacing) step *= 2
	const ox = (((cam.x * cam.z) % step) + step) % step
	const oy = (((cam.y * cam.z) % step) + step) % step
	return createElement(
		'svg',
		{
			style: {
				position: 'absolute',
				inset: 0,
				width: '100%',
				height: '100%',
				pointerEvents: 'none',
				opacity: dots.opacity,
			},
		},
		createElement(
			'defs',
			null,
			createElement(
				'pattern',
				{
					id: 'tldraw-global-dots',
					width: step,
					height: step,
					patternUnits: 'userSpaceOnUse',
					x: ox,
					y: oy,
				},
				createElement('circle', {
					cx: dots.radius,
					cy: dots.radius,
					r: dots.radius,
					fill: 'var(--tl-color-grid, var(--color-grid, #888))',
				})
			)
		),
		createElement('rect', { width: '100%', height: '100%', fill: 'url(#tldraw-global-dots)' })
	)
}

// ---- big text sizes -----------------------------------------------------------

function currentStep(shape) {
	const big = shape.meta?.size
	return shape.props.size === 'xl' && big in bigSizes ? big : shape.props.size
}

function stepSelection(editor, dir) {
	const shapes = editor
		.getSelectedShapes()
		.filter((s) => SIZED_TYPES.includes(s.type) && typeof s.props.size === 'string')
	if (!shapes.length) return false
	editor.markHistoryStoppingPoint('tldraw-global size step')
	editor.updateShapes(
		shapes.map((s) => {
			const i = Math.max(0, STEPS.indexOf(currentStep(s)))
			const next = STEPS[Math.min(STEPS.length - 1, Math.max(0, i + dir))]
			const { size: _drop, ...meta } = s.meta ?? {}
			return next in bigSizes
				? { id: s.id, type: s.type, props: { size: 'xl' }, meta: { ...meta, size: next } }
				: { id: s.id, type: s.type, props: { size: next }, meta }
		})
	)
	return true
}

// Scale every *fontSize display value when a shape is xl with a big size in meta.
function bigText(Util) {
	return Util.configure({
		getCustomDisplayValues(editor, shape, theme, colorMode) {
			const factor = shape.props.size === 'xl' ? bigSizes[shape.meta?.size] : undefined
			if (!factor) return {}
			const base = editor.getShapeUtil(shape.type).options.getDefaultDisplayValues(
				editor,
				shape,
				theme,
				colorMode
			)
			const out = {}
			for (const [k, v] of Object.entries(base)) {
				if (typeof v === 'number' && /fontsize$/i.test(k)) out[k] = v * factor
			}
			return out
		},
	})
}

// ---- keyboard + side effects ----------------------------------------------------

function GlobalBehavior() {
	const editor = useEditor()
	useEffect(() => {
		const onEvent = (info) => {
			if (info.type !== 'keyboard' || info.name !== 'key_down') return
			if (!info.altKey || info.metaKey || info.ctrlKey) return
			if (editor.getEditingShapeId()) return
			if (info.code === 'KeyG') toggleGrid()
			else if (info.code === 'Equal') stepSelection(editor, 1)
			else if (info.code === 'Minus') stepSelection(editor, -1)
		}
		editor.on('event', onEvent)
		// Picking a size in the style panel drops a stale big size.
		const off = editor.sideEffects.registerBeforeChangeHandler('shape', (prev, next) => {
			if (prev.props?.size === next.props?.size || !next.meta?.size) return next
			const { size: _drop, ...meta } = next.meta
			return { ...next, meta }
		})
		return () => {
			editor.off('event', onEvent)
			off()
		}
	}, [editor])
	return null
}

// ---- send to agent ----------------------------------------------------------------
// The renderer can't reach the network, so a press writes
// the request into the document: page.meta.agentRequest. The document syncs,
// so a press on a board joined from another Mac reaches the host too. Whoever
// delivers it (the tldraw-agent mod's /tldraw-listen, or a service on the
// host) sets page.meta.agentTaken to the request id; the button turns green.
// One slot per page: a second press before pickup replaces the first.

function requestAgent(editor, req) {
	const page = editor.getCurrentPage()
	editor.run(() => editor.updatePage({ id: page.id, meta: { ...page.meta, agentRequest: req } }), {
		history: 'ignore',
	})
}

const LABEL = {
	idle: 'Send to agent',
	queued: 'Waiting for agent…',
	taken: 'Agent has it ✓',
	none: 'No agent listening',
}

function SendToAgent() {
	const editor = useEditor()
	const [state, setState] = useState('idle')
	const [pending, setPending] = useState(null)
	const count = useValue('selection count', () => editor.getSelectedShapeIds().length, [editor])

	useEffect(() => {
		if (!pending) return
		const started = Date.now()
		const t = setInterval(() => {
			if (editor.getPages().some((p) => p.meta?.agentTaken === pending)) {
				setState('taken')
				setPending(null)
			} else if (Date.now() - started > agentWait.ms) {
				setState('none') // stays queued; a session that starts listening picks it up
				setPending(null)
			}
		}, 250)
		return () => clearInterval(t)
	}, [pending])

	useEffect(() => {
		if (state === 'idle' || state === 'queued') return
		const t = setTimeout(() => setState('idle'), 3000)
		return () => clearTimeout(t)
	}, [state])

	const send = (ev) => {
		ev.stopPropagation()
		const ids = editor.getSelectedShapeIds()
		const b = ids.length ? editor.getSelectionPageBounds() : editor.getViewportPageBounds()
		const id = Math.random().toString(36).slice(2, 10)
		requestAgent(editor, {
			id,
			at: Date.now(),
			pageId: editor.getCurrentPageId(),
			shapeIds: ids,
			bounds: { x: b.x, y: b.y, w: b.w, h: b.h },
		})
		setState('queued')
		setPending(id)
	}

	const stop = (ev) => ev.stopPropagation()
	const label = state === 'idle' ? `${LABEL.idle}${count ? ` (${count})` : ' (view)'}` : LABEL[state]
	return createElement(
		'button',
		{
			onPointerDown: stop,
			onPointerUp: stop,
			onClick: send,
			title: 'Send the selection (or the visible canvas) to a listening Claude Code session',
			style: {
				position: 'absolute',
				right: 12,
				bottom: agentButton.bottom,
				zIndex: 300,
				pointerEvents: 'all',
				padding: '8px 14px',
				borderRadius: 10,
				border: 'none',
				font: '600 13px var(--tl-font-sans, system-ui)',
				color: '#fff',
				background: state === 'none' ? '#8a8f98' : state === 'taken' ? '#2f9e44' : '#d97757',
				boxShadow: '0 2px 8px rgba(0,0,0,.3)',
				cursor: 'pointer',
			},
		},
		label
	)
}

// ---- entry ----------------------------------------------------------------------

function withExtra(Original, Extra) {
	return function Wrapped(props) {
		return createElement(
			Fragment,
			null,
			Original ? createElement(Original, props) : null,
			createElement(Extra)
		)
	}
}

export default function applyGlobal(config) {
	const limit = { maxPointsPerShape }
	config.shapeUtils = [
		...config.shapeUtils,
		DrawShapeUtil.configure(limit),
		HighlightShapeUtil.configure(limit),
		bigText(TextShapeUtil),
		bigText(GeoShapeUtil),
		bigText(NoteShapeUtil),
		bigText(ArrowShapeUtil),
	]
	const c = config.components ?? {}
	config.components = {
		...c,
		Background: withExtra(c.Background, DotGrid),
		InFrontOfTheCanvas: withExtra(c.InFrontOfTheCanvas, function Extras() {
			return createElement(
				Fragment,
				null,
				createElement(GlobalBehavior),
				agentButton.enabled ? createElement(SendToAgent) : null
			)
		}),
	}
	return config
}
