// Global tldraw settings. Edit here; `tldraw-sync` copies this folder into
// every open board's script/_global/. Changing a value rebuilds each open
// editor once (undo history resets).

// Points in one pen/highlighter stroke before tldraw starts a new shape.
// Stock is a few hundred; Infinity keeps one stroke one shape.
export const maxPointsPerShape = Infinity

// Background dot grid. Independent of tldraw's grid mode (no snapping).
// Toggle: Option+G. The on/off state is remembered per machine.
export const dots = {
	enabledByDefault: true,
	spacing: 24, // page units between dots at 100% zoom
	minScreenSpacing: 12, // when zoomed out, skip dots so they never get denser than this (px)
	radius: 1.1, // px
	opacity: 0.55,
}

// "Send to agent" button, bottom right. Sends the selection (or the visible
// canvas when nothing is selected) to a Claude Code session running the
// tldraw-agent mod with /tldraw-listen on.
export const agentButton = {
	enabled: true,
	bottom: 88, // px from the window's bottom edge; clears the toolbar
}
export const agentWait = { ms: 6000 } // then the button says no agent is listening

// Text sizes past XL, as multiples of XL. Option+= / Option+- step the
// selection through s, m, l, xl, then these.
export const bigSizes = {
	'2xl': 1.6,
	'3xl': 2.4,
	'4xl': 3.6,
	'5xl': 5,
}
