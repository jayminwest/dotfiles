# daffy-harness (Pi Extension)

Daffy-inspired durable agent harness and 5-primitive observability suite for `pi`, managed via `~/.dotfiles`.

## Startup & Lifecycle

Sourced via `home/.pi/agent/shell/pi-durable.zsh`:

- `pi` / `pi --once` / `pi-once` — starts a fresh non-durable session
- `pi --durable` / `pi-durable` — boots the default durable agent (`main` by default, stored under `~/.pi/agent/durable/agents/<name>/`)
- `pi --agent <name>` / `pi-agent <name>` — boots (or creates) a named durable agent
- Explicit session flags (`--session`, `-c`, `-r`, `--no-session`, `--fork`), headless flags (`-p`, `--mode`), and subcommands (`install`, `update`, `list`, `config`) pass through untouched.

## Capabilities

1. **Durable working memory & anti-drift compaction**
   - Each durable agent owns `agent.json`, `state.md`, `agent.db` (SQLite + FTS5/BM25), `session.jsonl`, and `outputs/`.
   - Compaction (`session_before_compact`) updates `state.md` (with size budget & dated entries), appends durable historical facts to `<archive>`, writes a short-term `<handoff>` labeled as generated text (excluded from default search), validates with 1 retry, and commits atomically in SQLite.
   - Tools: `state_read`, `state_write`, `log_search`, `log_tail`.
2. **Temporal context**
   - Each turn appends a cache-safe tail `<envelope now="..." last_activity="..." agent="...">` plus queued `<notice>` items (external file changes, model switches, alerts) without mutating earlier turns.
3. **File provenance & stale-write guard**
   - `read` results prepend `<path> · modified <abs> (<rel>) · git <sha> (dirty)` and record a file view hash.
   - `write` / `edit` on existing files require a view in the current context and block stale edits with the cause (`by step <id>` or `outside your steps`).
   - External modifications to tracked files or `state.md` are detected before each turn and delivered as `<notice kind="file_changed">`.
4. **Prompt cache discipline & 5-primitive observability**
   - Static system prompt sections (`daffy_identity`, `daffy_state`) stay frozen between compactions so prompt cache prefixes do not drift.
   - Tracks per-turn input/output/cache-read/cache-write tokens, hit rate, prefix hash stability, cost, model switches, and cache warming decisions.
   - `/inspect [context|model|trigger|tools|harness]` opens an interactive 5-tab overlay covering all five primitives.
5. **Centralized tools store, codemode & output hygiene**
   - Declarative tools live in `~/.pi/agent/tools-catalog.json` (plus optional untracked `~/.pi/agent/tools-catalog.local.json`), with per-agent grants/revocations in `~/.pi/agent/durable/grants.json`.
   - Tools: `catalog_search`, `catalog_run` (plus `exposure: "direct"` tools registered natively for LLM + Pi codemode).
   - Oversized non-`read` tool outputs spill to `outputs/` with a head+tail cut marker.
6. **Gate hooks**
   - Configured in `~/.pi/agent/hooks.json` with per-agent overrides: `pre_step` (block destructive shell actions), `post_step` (built-in secret redaction), and `on_idle` (bounded verification continues).

## Slash Commands

- `/inspect [context|model|trigger|tools|harness]`
- `/agent [list | switch <name> | new <name> [role] | default <name> | once | info]`
- `/state [show | path | history | archive]`
- `/log <query> | tail [N]`
- `/tools [list | grant <tool> | revoke <tool> [reason] | clear <tool>]`
- `/hooks [list | verdicts | reload]`
- `/cache [status | ttl default|5m|1h]`
