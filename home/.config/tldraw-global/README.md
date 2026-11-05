# tldraw-global

One board script for every tldraw Desktop board.

tldraw Desktop has no app-wide script. Each board carries its own `script/`
directory, and a board can't load files from outside it: the app rejects
symlinks, and its security policy blocks URL imports. So `sync.mjs` copies
`global/` into each open board as `script/_global/`. The copy travels with the
`.tldraw` file, so the features also work on a shared board.

| Path | Is |
|---|---|
| `global/settings.js` | The values to change: stroke limit, grid, big sizes |
| `global/config.js` | Editor construction: shape utils, grid, keys |
| `global/main.js` | Run-on-open behavior (empty for now) |
| `stubs/` | A board's `config.js`/`main.js` that load `_global/` |
| `sync.mjs` | The sync (`tldraw-sync`) |

## Features

- **No stroke limit.** One pen stroke stays one shape.
- **Dot grid.** Always behind the canvas, with no snapping. Option+G toggles
  it. The state is remembered per machine.
- **Sizes past XL.** Option+= and Option+- step selected text, geo, note and
  arrow labels through s, m, l, xl, 2xl, 3xl, 4xl, 5xl. A big size is stored
  as `props.size: 'xl'` plus `meta.size`. Picking a size in the style panel
  clears it.
- **Send to agent.** A button at the bottom right sends the selection (or the
  visible canvas) to a Claude Code session that has `/tldraw-listen` on. See
  `agents/mods/tldraw-agent`.

## Sync

The `tldraw-sync` launchd agent (`modules/home/desktop.nix`) runs
`sync.mjs --watch`. It syncs each local board when it opens and again when
anything here changes, then saves boards that have a file. Its log is
`~/Library/Logs/tldraw-sync.log`.

- A board with no script gets both stubs.
- A board with its own `main.js` or `config.js` keeps it. The log names the
  import line to add.
- An empty `script/.no-global` file opts a board out.
- A change to `config.js` or `settings.js` rebuilds each open editor once,
  which resets its undo history.

Run it by hand with `tldraw-sync [--dry-run] [--only BOARD_NAME]`.
