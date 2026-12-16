/**
 * Daffy-style append-only SQLite Event Log + FTS5/BM25 + Projection Tables.
 * Uses Node's built-in `node:sqlite` (Node 24+, zero external dependencies).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AlertRecord,
  ArchiveRow,
  CacheStatRow,
  EventLabel,
  FileChangeCause,
  FileView,
  HookEvalResult,
  HookVerdictRow,
  LogEventRow,
  SearchHit,
  StateVersionRow,
} from "./types.ts";

export interface SearchOptions {
  query: string;
  sinceMs?: number;
  untilMs?: number;
  labels?: EventLabel[];
  includeGenerated?: boolean;
  limit?: number;
}

export interface ToolMetricsRow {
  toolName: string;
  calls: number;
  errors: number;
  blocked: number;
  truncated: number;
  avgDurationMs: number;
  lastTs: number;
}

export interface CompactionHistoryRow {
  seq: number;
  ts: number;
  reason: string;
  tokensBefore: number;
  archiveCount: number;
  stateBytes: number;
  handoffPreview: string;
}

export interface TrackedFileRow {
  path: string;
  hash: string | null;
  size: number | null;
  mtime_ns: string | null;
  git_commit: string | null;
  git_dirty: number | null;
  view_seq: number | null;
  change_seq: number | null;
  viewed_at: number | null;
  last_step_id: string | null;
  last_tool_name: string | null;
}

/**
 * Convert an arbitrary search string into a safe FTS5 query.
 * Preserves quoted phrases and turns bare terms into safely quoted tokens so
 * characters like `-`, `:`, `/`, `.` never trigger FTS5 syntax errors.
 */
function buildFtsQuery(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const tokens: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const term = (m[1] ?? m[2] ?? "").trim();
    if (!term) continue;
    const escaped = term.replaceAll('"', '""');
    tokens.push(`"${escaped}"`);
  }
  return tokens.join(" ");
}

export class AgentLog {
  private db: DatabaseSync;
  public readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS events (
        seq          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts           INTEGER NOT NULL,
        kind         TEXT    NOT NULL,
        source       TEXT    NOT NULL,
        turn_id      INTEGER,
        tool_call_id TEXT,
        payload      TEXT    NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_kind_ts ON events(kind, ts);
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        body,
        kind   UNINDEXED,
        label  UNINDEXED,
        source UNINDEXED,
        ts     UNINDEXED,
        seq    UNINDEXED
      );

      CREATE TABLE IF NOT EXISTS state_versions (
        version_seq INTEGER PRIMARY KEY REFERENCES events(seq),
        ts          INTEGER NOT NULL,
        hash        TEXT    NOT NULL,
        size        INTEGER NOT NULL,
        cause       TEXT    NOT NULL,
        text        TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_state_hash ON state_versions(hash);

      CREATE TABLE IF NOT EXISTS archive (
        item_seq     INTEGER PRIMARY KEY REFERENCES events(seq),
        about_ts     INTEGER,
        added_at     INTEGER NOT NULL,
        from_version INTEGER,
        text         TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS files (
        path           TEXT PRIMARY KEY,
        hash           TEXT,
        size           INTEGER,
        mtime_ns       TEXT,
        git_commit     TEXT,
        git_dirty      INTEGER,
        view_seq       INTEGER,
        change_seq     INTEGER,
        viewed_at      INTEGER,
        last_step_id   TEXT,
        last_tool_name TEXT
      );

      CREATE TABLE IF NOT EXISTS hook_verdicts (
        seq           INTEGER PRIMARY KEY REFERENCES events(seq),
        ts            INTEGER NOT NULL,
        point         TEXT    NOT NULL,
        hook          TEXT    NOT NULL,
        tool_name     TEXT,
        verdict       TEXT    NOT NULL,
        reason        TEXT    NOT NULL,
        replaced_hash TEXT,
        duration_ms   INTEGER NOT NULL,
        error         TEXT
      );

      CREATE TABLE IF NOT EXISTS cache_stats (
        seq            INTEGER PRIMARY KEY REFERENCES events(seq),
        ts             INTEGER NOT NULL,
        provider       TEXT    NOT NULL,
        model          TEXT    NOT NULL,
        input          INTEGER NOT NULL,
        output         INTEGER NOT NULL,
        cache_read     INTEGER NOT NULL,
        cache_write    INTEGER NOT NULL,
        total_tokens   INTEGER NOT NULL,
        cost_total     REAL    NOT NULL,
        hit_rate       REAL    NOT NULL,
        prefix_hash    TEXT    NOT NULL,
        prefix_changed INTEGER NOT NULL,
        stop_reason    TEXT    NOT NULL,
        duration_ms    INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS alerts (
        seq  INTEGER PRIMARY KEY REFERENCES events(seq),
        ts   INTEGER NOT NULL,
        code TEXT    NOT NULL,
        text TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
  }

  public inTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  public getMeta(key: string): string | null {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  public setMeta(key: string, value: string): void {
    if (this.closed) return;
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  public append(opts: {
    kind: string;
    source: string;
    payload: Record<string, unknown>;
    ts?: number;
    turnId?: number | null;
    toolCallId?: string | null;
    ftsBody?: string;
    ftsLabel?: EventLabel;
  }): number {
    if (this.closed) return 0;
    const ts = opts.ts ?? Date.now();
    const json = JSON.stringify(opts.payload);
    const res = this.db
      .prepare(
        "INSERT INTO events (ts, kind, source, turn_id, tool_call_id, payload) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(ts, opts.kind, opts.source, opts.turnId ?? null, opts.toolCallId ?? null, json);
    const seq = Number(res.lastInsertRowid);

    if (opts.ftsBody && opts.ftsBody.trim()) {
      const body = opts.ftsBody.length > 64_000 ? opts.ftsBody.slice(0, 64_000) : opts.ftsBody;
      this.db
        .prepare(
          "INSERT INTO events_fts (body, kind, label, source, ts, seq) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(body, opts.kind, opts.ftsLabel ?? "event", opts.source, ts, seq);
    }

    return seq;
  }

  public recordStateChange(opts: {
    hash: string;
    text: string;
    cause: FileChangeCause;
    toolCallId?: string;
    ts?: number;
  }): { seq: number; changed: boolean } {
    if (this.closed) return { seq: 0, changed: false };
    const ts = opts.ts ?? Date.now();
    const latest = this.getLatestStateVersion();
    if (latest && latest.hash === opts.hash) {
      return { seq: latest.version_seq, changed: false };
    }

    const size = Buffer.byteLength(opts.text, "utf8");
    return this.inTransaction(() => {
      const priorWithHash = this.db
        .prepare("SELECT version_seq FROM state_versions WHERE hash = ? LIMIT 1")
        .get(opts.hash) as { version_seq: number } | undefined;

      const storeText = priorWithHash ? null : opts.text;
      const seq = this.append({
        kind: "state_changed",
        source: opts.cause === "external" ? "external" : opts.cause === "compaction" ? "compaction" : "step",
        ts,
        toolCallId: opts.toolCallId ?? null,
        payload: {
          hash: opts.hash,
          size,
          cause: opts.cause,
          deduped: Boolean(priorWithHash),
        },
        ftsBody: opts.text,
        ftsLabel: "state",
      });

      this.db
        .prepare(
          "INSERT INTO state_versions (version_seq, ts, hash, size, cause, text) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(seq, ts, opts.hash, size, opts.cause, storeText);

      return { seq, changed: true };
    });
  }

  public getLatestStateVersion(): StateVersionRow | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        "SELECT version_seq, ts, hash, size, cause, text FROM state_versions ORDER BY version_seq DESC LIMIT 1",
      )
      .get() as StateVersionRow | undefined;
    if (!row) return null;
    if (row.text === null) {
      const origin = this.db
        .prepare(
          "SELECT text FROM state_versions WHERE hash = ? AND text IS NOT NULL ORDER BY version_seq ASC LIMIT 1",
        )
        .get(row.hash) as { text: string } | undefined;
      row.text = origin?.text ?? "";
    }
    return row;
  }

  public getStateVersionCount(): number {
    if (this.closed) return 0;
    const row = this.db.prepare("SELECT COUNT(*) as c FROM state_versions").get() as { c: number };
    return row.c;
  }

  public getRecentStateVersions(limit = 10): StateVersionRow[] {
    if (this.closed) return [];
    return this.db
      .prepare(
        "SELECT version_seq, ts, hash, size, cause, NULL as text FROM state_versions ORDER BY version_seq DESC LIMIT ?",
      )
      .all(limit) as unknown as StateVersionRow[];
  }

  public recordFileView(view: FileView): number {
    if (this.closed) return 0;
    return this.inTransaction(() => {
      const seq = this.append({
        kind: "file_viewed",
        source: view.toolName ?? "read",
        ts: view.viewedAt,
        toolCallId: view.stepId ?? null,
        payload: {
          path: view.path,
          hash: view.hash,
          size: view.size,
          mtimeNs: view.mtimeNs,
          git: view.git ?? null,
          tool: view.toolName ?? "read",
        },
        ftsBody: `${view.toolName ?? "read"} ${view.path}${view.git ? ` git:${view.git.commit}` : ""}`,
        ftsLabel: "event",
      });

      this.db
        .prepare(
          `INSERT INTO files (path, hash, size, mtime_ns, git_commit, git_dirty, view_seq, change_seq, viewed_at, last_step_id, last_tool_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             hash = excluded.hash,
             size = excluded.size,
             mtime_ns = excluded.mtime_ns,
             git_commit = excluded.git_commit,
             git_dirty = excluded.git_dirty,
             view_seq = excluded.view_seq,
             change_seq = NULL,
             viewed_at = excluded.viewed_at,
             last_step_id = excluded.last_step_id,
             last_tool_name = excluded.last_tool_name`,
        )
        .run(
          view.path,
          view.hash,
          view.size,
          view.mtimeNs,
          view.git?.commit ?? null,
          view.git ? (view.git.dirty ? 1 : 0) : null,
          seq,
          view.viewedAt,
          view.stepId ?? null,
          view.toolName ?? null,
        );
      return seq;
    });
  }

  public recordFileChange(opts: {
    filePath: string;
    oldHash: string | null;
    newHash: string | null;
    size: number | null;
    mtimeNs: string | null;
    cause: FileChangeCause;
    stepId?: string;
    toolName?: string;
    ts?: number;
  }): number {
    if (this.closed) return 0;
    const ts = opts.ts ?? Date.now();
    return this.inTransaction(() => {
      const seq = this.append({
        kind: "file_changed",
        source: opts.cause,
        ts,
        toolCallId: opts.stepId ?? null,
        payload: {
          path: opts.filePath,
          oldHash: opts.oldHash,
          newHash: opts.newHash,
          size: opts.size,
          mtimeNs: opts.mtimeNs,
          cause: opts.cause,
          tool: opts.toolName ?? null,
        },
        ftsBody: `file_changed (${opts.cause}) ${opts.filePath}`,
        ftsLabel: "event",
      });

      this.db
        .prepare(
          `UPDATE files
           SET hash = ?, size = ?, mtime_ns = ?, change_seq = ?, last_step_id = ?, last_tool_name = ?
           WHERE path = ?`,
        )
        .run(
          opts.newHash,
          opts.size,
          opts.mtimeNs,
          seq,
          opts.stepId ?? null,
          opts.toolName ?? (opts.cause === "external" ? "external" : null),
          opts.filePath,
        );
      return seq;
    });
  }

  public getTrackedFiles(): TrackedFileRow[] {
    if (this.closed) return [];
    return this.db
      .prepare("SELECT * FROM files ORDER BY COALESCE(viewed_at, 0) DESC")
      .all() as unknown as TrackedFileRow[];
  }

  public getTrackedFile(filePath: string): TrackedFileRow | null {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT * FROM files WHERE path = ?").get(filePath) as
      | TrackedFileRow
      | undefined;
    return row ?? null;
  }

  public clearTrackedFilesAfterCompaction(keepPaths: string[] = []): void {
    if (this.closed) return;
    if (keepPaths.length === 0) {
      this.db.exec("DELETE FROM files");
      return;
    }
    const placeholders = keepPaths.map(() => "?").join(", ");
    this.db.prepare(`DELETE FROM files WHERE path NOT IN (${placeholders})`).run(...keepPaths);
  }

  public recordCompaction(opts: {
    reason: string;
    tokensBefore: number;
    firstKeptEntryId: string;
    handoff: string;
    archiveItems: Array<{ text: string; aboutMs: number | null }>;
    stateHash?: string;
    stateText?: string;
    stateBytes: number;
    keepTrackedPaths?: string[];
    ts?: number;
  }): { compactionSeq: number; archiveSeqs: number[] } {
    if (this.closed) return { compactionSeq: 0, archiveSeqs: [] };
    const ts = opts.ts ?? Date.now();
    return this.inTransaction(() => {
      let stateVersionSeq: number | null = this.getLatestStateVersion()?.version_seq ?? null;

      if (opts.stateHash !== undefined && opts.stateText !== undefined) {
        const latest = this.getLatestStateVersion();
        if (!latest || latest.hash !== opts.stateHash) {
          const priorWithHash = this.db
            .prepare("SELECT version_seq FROM state_versions WHERE hash = ? LIMIT 1")
            .get(opts.stateHash) as { version_seq: number } | undefined;
          const sSeq = this.append({
            kind: "state_changed",
            source: "compaction",
            ts,
            payload: { hash: opts.stateHash, size: opts.stateBytes, cause: "compaction" },
            ftsBody: opts.stateText,
            ftsLabel: "state",
          });
          this.db
            .prepare(
              "INSERT INTO state_versions (version_seq, ts, hash, size, cause, text) VALUES (?, ?, ?, ?, 'compaction', ?)",
            )
            .run(sSeq, ts, opts.stateHash, opts.stateBytes, priorWithHash ? null : opts.stateText);
          stateVersionSeq = sSeq;
        }
      }

      const archiveSeqs: number[] = [];
      for (const item of opts.archiveItems) {
        const aSeq = this.append({
          kind: "archive_added",
          source: "compaction",
          ts,
          payload: {
            text: item.text,
            about: item.aboutMs,
            fromVersion: stateVersionSeq,
          },
          ftsBody: item.text,
          ftsLabel: "archive",
        });
        this.db
          .prepare(
            "INSERT INTO archive (item_seq, about_ts, added_at, from_version, text) VALUES (?, ?, ?, ?, ?)",
          )
          .run(aSeq, item.aboutMs, ts, stateVersionSeq, item.text);
        archiveSeqs.push(aSeq);
      }

      const compactionSeq = this.append({
        kind: "compaction_completed",
        source: "compaction",
        ts,
        payload: {
          reason: opts.reason,
          tokensBefore: opts.tokensBefore,
          firstKeptEntryId: opts.firstKeptEntryId,
          handoff: opts.handoff,
          archiveCount: archiveSeqs.length,
          stateVersion: stateVersionSeq,
          stateBytes: opts.stateBytes,
        },
        // Marked as generated (Daffy R16): excluded from default search!
        ftsBody: opts.handoff,
        ftsLabel: "generated",
      });

      this.setMeta("last_compaction_seq", String(compactionSeq));
      this.setMeta("last_handoff", opts.handoff);
      this.clearTrackedFilesAfterCompaction(opts.keepTrackedPaths ?? []);

      return { compactionSeq, archiveSeqs };
    });
  }

  public recordHookVerdict(res: HookEvalResult, toolName?: string, toolCallId?: string): number {
    if (this.closed) return 0;
    const ts = Date.now();
    return this.inTransaction(() => {
      const seq = this.append({
        kind: "hook_verdict",
        source: `hook:${res.point}`,
        ts,
        toolCallId: toolCallId ?? null,
        payload: {
          point: res.point,
          hook: res.hook,
          toolName: toolName ?? null,
          verdict: res.verdict,
          reason: res.reason,
          replacedHash: res.replacedHash ?? null,
          durationMs: res.durationMs,
          error: res.error ?? null,
        },
        ftsBody:
          res.verdict !== "allow"
            ? `hook ${res.point} ${res.hook} ${res.verdict} ${toolName ?? ""}: ${res.reason}`
            : undefined,
        ftsLabel: "event",
      });

      this.db
        .prepare(
          `INSERT INTO hook_verdicts (seq, ts, point, hook, tool_name, verdict, reason, replaced_hash, duration_ms, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          seq,
          ts,
          res.point,
          res.hook,
          toolName ?? null,
          res.verdict,
          res.reason,
          res.replacedHash ?? null,
          res.durationMs,
          res.error ?? null,
        );
      return seq;
    });
  }

  public recordCacheStat(opts: {
    provider: string;
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    costTotal: number;
    hitRate: number;
    prefixHash: string;
    prefixChanged: boolean;
    stopReason: string;
    durationMs: number;
    turnId?: number;
    ts?: number;
  }): number {
    if (this.closed) return 0;
    const ts = opts.ts ?? Date.now();
    return this.inTransaction(() => {
      const seq = this.append({
        kind: "turn_usage",
        source: "model",
        ts,
        turnId: opts.turnId ?? null,
        payload: {
          provider: opts.provider,
          model: opts.model,
          input: opts.input,
          output: opts.output,
          cacheRead: opts.cacheRead,
          cacheWrite: opts.cacheWrite,
          totalTokens: opts.totalTokens,
          costTotal: opts.costTotal,
          hitRate: opts.hitRate,
          prefixHash: opts.prefixHash,
          prefixChanged: opts.prefixChanged,
          stopReason: opts.stopReason,
          durationMs: opts.durationMs,
        },
      });
      this.db
        .prepare(
          `INSERT INTO cache_stats (seq, ts, provider, model, input, output, cache_read, cache_write, total_tokens, cost_total, hit_rate, prefix_hash, prefix_changed, stop_reason, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          seq,
          ts,
          opts.provider,
          opts.model,
          opts.input,
          opts.output,
          opts.cacheRead,
          opts.cacheWrite,
          opts.totalTokens,
          opts.costTotal,
          opts.hitRate,
          opts.prefixHash,
          opts.prefixChanged ? 1 : 0,
          opts.stopReason,
          opts.durationMs,
        );
      this.setMeta("last_activity_ts", String(ts));
      return seq;
    });
  }

  public recordAlert(code: string, text: string, ts?: number): AlertRecord {
    const now = ts ?? Date.now();
    if (this.closed) return { seq: 0, ts: now, code, text };
    return this.inTransaction(() => {
      const seq = this.append({
        kind: "alert_raised",
        source: "harness",
        ts: now,
        payload: { code, text },
        ftsBody: `alert ${code}: ${text}`,
        ftsLabel: "event",
      });
      this.db
        .prepare("INSERT INTO alerts (seq, ts, code, text) VALUES (?, ?, ?, ?)")
        .run(seq, now, code, text);
      return { seq, ts: now, code, text };
    });
  }

  /**
   * BM25 full-text search over events, archive, and state versions (`spec/core/state.md`).
   * - Excludes `generated` items unless `includeGenerated: true`.
   * - Deduplicates `state` hits to the newest matching version, annotating how many
   *   earlier versions also matched and the timestamp of the first match.
   */
  public search(opts: SearchOptions): SearchHit[] {
    if (this.closed) return [];
    const ftsQuery = buildFtsQuery(opts.query);
    if (!ftsQuery) return [];

    const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
    const where: string[] = ["events_fts MATCH ?"];
    const params: Array<string | number> = [ftsQuery];

    if (!opts.includeGenerated) {
      where.push("label != 'generated'");
    }
    if (opts.labels && opts.labels.length > 0) {
      const allowed = opts.labels.filter((l) => opts.includeGenerated || l !== "generated");
      if (allowed.length === 0) return [];
      where.push(`label IN (${allowed.map(() => "?").join(", ")})`);
      params.push(...allowed);
    }
    if (opts.sinceMs !== undefined) {
      where.push("ts >= ?");
      params.push(opts.sinceMs);
    }
    if (opts.untilMs !== undefined) {
      where.push("ts <= ?");
      params.push(opts.untilMs);
    }

    // Fetch extra rows so state deduplication still leaves enough results
    const fetchLimit = Math.min(200, limit * 6);
    const sql = `
      SELECT
        seq,
        ts,
        kind,
        label,
        source,
        snippet(events_fts, 0, '«', '»', '…', 32) AS excerpt,
        bm25(events_fts) AS rank
      FROM events_fts
      WHERE ${where.join(" AND ")}
      ORDER BY rank ASC, seq DESC
      LIMIT ?
    `;

    let rows: Array<{
      seq: number;
      ts: number;
      kind: string;
      label: EventLabel;
      source: string;
      excerpt: string;
      rank: number;
    }>;

    try {
      rows = this.db.prepare(sql).all(...params, fetchLimit) as unknown as typeof rows;
    } catch {
      return [];
    }

    // Dedupe `state` hits: keep the newest matching version, count earlier versions
    const stateRows = rows.filter((r) => r.label === "state");
    const nonStateRows = rows.filter((r) => r.label !== "state");

    const hits: SearchHit[] = nonStateRows.map((r) => ({
      seq: r.seq,
      ts: r.ts,
      label: r.label,
      kind: r.kind,
      source: r.source,
      excerpt: r.excerpt,
      rank: r.rank,
    }));

    if (stateRows.length > 0) {
      stateRows.sort((a, b) => b.seq - a.seq);
      const newest = stateRows[0];
      const oldest = stateRows[stateRows.length - 1];
      const bestRank = Math.min(...stateRows.map((r) => r.rank));
      hits.push({
        seq: newest.seq,
        ts: newest.ts,
        label: "state",
        kind: newest.kind,
        source: newest.source,
        excerpt: newest.excerpt,
        rank: bestRank,
        earlierVersions: stateRows.length > 1 ? stateRows.length - 1 : undefined,
        firstTs: stateRows.length > 1 ? oldest.ts : undefined,
      });
    }

    hits.sort((a, b) => a.rank - b.rank || b.seq - a.seq);
    return hits.slice(0, limit);
  }

  public getEventsRange(opts: { fromSeq?: number; toSeq?: number; kind?: string; limit?: number }): LogEventRow[] {
    if (this.closed) return [];
    const limit = Math.max(1, Math.min(200, opts.limit ?? 30));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (opts.fromSeq !== undefined) {
      where.push("seq >= ?");
      params.push(opts.fromSeq);
    }
    if (opts.toSeq !== undefined) {
      where.push("seq <= ?");
      params.push(opts.toSeq);
    }
    if (opts.kind) {
      where.push("kind = ?");
      params.push(opts.kind);
    }

    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const order = opts.fromSeq !== undefined && opts.toSeq === undefined ? "ASC" : "DESC";
    const rows = this.db
      .prepare(`SELECT seq, ts, kind, source, turn_id, tool_call_id, payload FROM events ${clause} ORDER BY seq ${order} LIMIT ?`)
      .all(...params, limit) as unknown as LogEventRow[];
    return order === "DESC" ? rows : rows;
  }

  public getEventCount(): number {
    if (this.closed) return 0;
    const row = this.db.prepare("SELECT COUNT(*) as c FROM events").get() as { c: number };
    return row.c;
  }

  public getLastEventTs(): number | null {
    if (this.closed) return null;
    const metaTs = this.getMeta("last_activity_ts");
    if (metaTs) {
      const n = Number(metaTs);
      if (Number.isFinite(n) && n > 0) return n;
    }
    const row = this.db.prepare("SELECT MAX(ts) as t FROM events").get() as { t: number | null };
    return row.t ?? null;
  }

  public getRecentCacheStats(limit = 20): CacheStatRow[] {
    if (this.closed) return [];
    return this.db
      .prepare("SELECT * FROM cache_stats ORDER BY seq DESC LIMIT ?")
      .all(limit) as unknown as CacheStatRow[];
  }

  public getRecentHookVerdicts(limit = 30): HookVerdictRow[] {
    if (this.closed) return [];
    return this.db
      .prepare("SELECT * FROM hook_verdicts ORDER BY seq DESC LIMIT ?")
      .all(limit) as unknown as HookVerdictRow[];
  }

  public getRecentAlerts(limit = 20): AlertRecord[] {
    if (this.closed) return [];
    return this.db
      .prepare("SELECT seq, ts, code, text FROM alerts ORDER BY seq DESC LIMIT ?")
      .all(limit) as unknown as AlertRecord[];
  }

  public getArchiveItems(limit = 25): ArchiveRow[] {
    if (this.closed) return [];
    return this.db
      .prepare("SELECT * FROM archive ORDER BY item_seq DESC LIMIT ?")
      .all(limit) as unknown as ArchiveRow[];
  }

  public getArchiveCount(): number {
    if (this.closed) return 0;
    const row = this.db.prepare("SELECT COUNT(*) as c FROM archive").get() as { c: number };
    return row.c;
  }

  public getCompactionHistory(limit = 15): CompactionHistoryRow[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare("SELECT seq, ts, payload FROM events WHERE kind = 'compaction_completed' ORDER BY seq DESC LIMIT ?")
      .all(limit) as unknown as Array<{ seq: number; ts: number; payload: string }>;
    return rows.map((r) => {
      try {
        const p = JSON.parse(r.payload) as Record<string, unknown>;
        const handoff = String(p.handoff ?? "");
        return {
          seq: r.seq,
          ts: r.ts,
          reason: String(p.reason ?? "unknown"),
          tokensBefore: Number(p.tokensBefore ?? 0),
          archiveCount: Number(p.archiveCount ?? 0),
          stateBytes: Number(p.stateBytes ?? 0),
          handoffPreview: handoff.replace(/\s+/g, " ").slice(0, 90),
        };
      } catch {
        return {
          seq: r.seq,
          ts: r.ts,
          reason: "unknown",
          tokensBefore: 0,
          archiveCount: 0,
          stateBytes: 0,
          handoffPreview: "",
        };
      }
    });
  }

  public getToolMetrics(): ToolMetricsRow[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare("SELECT ts, payload FROM events WHERE kind = 'tool_completed'")
      .all() as unknown as Array<{ ts: number; payload: string }>;
    const byTool = new Map<
      string,
      { calls: number; errors: number; blocked: number; truncated: number; totalDur: number; durCount: number; lastTs: number }
    >();

    for (const r of rows) {
      try {
        const p = JSON.parse(r.payload) as Record<string, unknown>;
        const name = String(p.toolName ?? "unknown");
        const cur = byTool.get(name) ?? {
          calls: 0,
          errors: 0,
          blocked: 0,
          truncated: 0,
          totalDur: 0,
          durCount: 0,
          lastTs: 0,
        };
        cur.calls += 1;
        if (p.isError) cur.errors += 1;
        if (p.blocked) cur.blocked += 1;
        if (p.truncated) cur.truncated += 1;
        if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs)) {
          cur.totalDur += p.durationMs;
          cur.durCount += 1;
        }
        if (r.ts > cur.lastTs) cur.lastTs = r.ts;
        byTool.set(name, cur);
      } catch {
        // skip malformed
      }
    }

    return [...byTool.entries()]
      .map(([toolName, v]) => ({
        toolName,
        calls: v.calls,
        errors: v.errors,
        blocked: v.blocked,
        truncated: v.truncated,
        avgDurationMs: v.durCount > 0 ? Math.round(v.totalDur / v.durCount) : 0,
        lastTs: v.lastTs,
      }))
      .sort((a, b) => b.calls - a.calls);
  }
}
