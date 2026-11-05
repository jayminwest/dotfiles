// Global tldraw config from dotfiles (tldraw-global). Add board-specific
// config after applyGlobal.
import applyGlobal from './_global/config.js'

/** @param {import('../.script-workspace/script-context').ConfigScriptContext} ctx */
export default function ({ config }) {
	return applyGlobal(config)
}
