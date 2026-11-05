// Global run-on-open behavior, called from every board's script/main.js stub:
//   import runGlobal from './_global/main.js'
//   export default (ctx) => runGlobal(ctx)
// Source of truth: ~/.dotfiles/home/.config/tldraw-global/global.

/** @param {import('../../.script-workspace/script-context').MainScriptContext} _ctx */
export default function runGlobal(_ctx) {
	// Nothing yet. Editor construction (shapes, grid, sizes) lives in config.js.
}
