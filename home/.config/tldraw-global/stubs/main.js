// Global tldraw behavior from dotfiles (tldraw-global). Add this board's own
// script after runGlobal.
import runGlobal from './_global/main.js'

/** @param {import('../.script-workspace/script-context').MainScriptContext} ctx */
export default function (ctx) {
	runGlobal(ctx)
}
