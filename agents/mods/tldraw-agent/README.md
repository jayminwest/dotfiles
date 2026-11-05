# tldraw-agent

A Claude Code mod: the session side of the tldraw "Send to agent" button
(`home/.config/tldraw-global`).

1. In a Claude Code session, run `/tldraw-listen` (toggle; `on`/`off` also
   work). The status line shows `tldraw: listening`.
2. On any open tldraw board, select some ink (or nothing, for the whole view)
   and press **Send to agent**, bottom right.
3. The button turns green once a session takes the press. The session gets a
   prompt with a screenshot of the region, the shape ids and any typed text.
   It replies on the canvas beside the region.

Why it polls: the board's renderer can't reach the network, so the button
queues on `window.__tldrawAgent`. The mod drains that queue every 1.5 s through
tldraw Desktop's local HTTP API (`server.json` port and token). Only sessions
with `/tldraw-listen` on drain it, so each press reaches one session. Presses
older than 5 minutes are dropped.

Loaded in every session through `CLAUDE_CODE_PLUGIN_DIRS`
(`modules/home/desktop.nix`).
