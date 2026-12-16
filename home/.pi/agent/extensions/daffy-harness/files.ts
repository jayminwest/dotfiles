/**
 * File provenance, read headers, stale-write guard, and external-change detection
 * (`spec/agentd/files.md`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile, sha256Text } from "./agents.ts";
import type { AgentLog, TrackedFileRow } from "./log.ts";
import { formatTimeWithRel } from "./timefmt.ts";
import type { FileView, GitInfo } from "./types.ts";

interface GitDirCacheEntry {
  at: number;
  root: string | null;
  commit: string | null;
}

const gitDirCache = new Map<string, GitDirCacheEntry>();
const GIT_CACHE_TTL_MS = 2000;

export function normalizeToolPath(rawPath: string, cwd: string): string {
  let cleaned = rawPath.trim();
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1);
  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }
  const abs = path.resolve(cwd, cleaned);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function displayPath(absPath: string, cwd: string): string {
  const rel = path.relative(cwd, absPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel;
  }
  const home = os.homedir();
  if (absPath.startsWith(`${home}${path.sep}`)) {
    return `~/${absPath.slice(home.length + 1)}`;
  }
  return absPath;
}

export function statRegularFile(absPath: string): fs.BigIntStats | null {
  try {
    const st = fs.statSync(absPath, { bigint: true });
    if (!st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

export function hashRegularFile(absPath: string, st: fs.BigIntStats, maxHashBytes: number): string {
  const size = Number(st.size);
  const mtimeNs = st.mtimeNs.toString();
  if (size > maxHashBytes) {
    return `size:${size}:mtime:${mtimeNs}`;
  }
  const buf = fs.readFileSync(absPath);
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}

export function getGitInfo(absPath: string): GitInfo | undefined {
  const dir = path.dirname(absPath);
  const now = Date.now();
  let cached = gitDirCache.get(dir);
  if (!cached || now - cached.at > GIT_CACHE_TTL_MS) {
    try {
      const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: dir,
        encoding: "utf8",
        timeout: 800,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        timeout: 800,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      cached = { at: now, root: root || null, commit: commit || null };
    } catch {
      cached = { at: now, root: null, commit: null };
    }
    gitDirCache.set(dir, cached);
  }

  if (!cached.root || !cached.commit) return undefined;

  let dirty = false;
  try {
    const rel = path.relative(cached.root, absPath);
    const out = execFileSync("git", ["status", "--porcelain", "--", rel], {
      cwd: cached.root,
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    dirty = out.length > 0;
  } catch {
    dirty = false;
  }

  return { commit: cached.commit, dirty };
}

export function buildFileView(opts: {
  absPath: string;
  includeGit: boolean;
  maxHashBytes: number;
  stepId?: string;
  toolName?: string;
  nowMs?: number;
}): { view: FileView; mtimeMs: number } | null {
  let canonical = opts.absPath;
  try {
    canonical = fs.realpathSync(opts.absPath);
  } catch {
    canonical = opts.absPath;
  }
  const st = statRegularFile(canonical);
  if (!st) return null;
  const hash = hashRegularFile(canonical, st, opts.maxHashBytes);
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  const git = opts.includeGit ? getGitInfo(canonical) : undefined;
  return {
    view: {
      path: canonical,
      hash,
      size: Number(st.size),
      mtimeNs: st.mtimeNs.toString(),
      git,
      viewedAt: opts.nowMs ?? Date.now(),
      stepId: opts.stepId,
      toolName: opts.toolName,
    },
    mtimeMs,
  };
}

export function formatReadHeader(opts: {
  absPath: string;
  cwd: string;
  mtimeMs: number;
  refMs: number;
  git?: GitInfo;
  tz?: string;
}): string {
  const disp = displayPath(opts.absPath, opts.cwd);
  const when = formatTimeWithRel(opts.mtimeMs, opts.refMs, opts.tz);
  const gitPart = opts.git
    ? ` · git ${opts.git.commit}${opts.git.dirty ? " (dirty)" : ""}`
    : "";
  return `${disp} · modified ${when}${gitPart}`;
}

export function checkWriteGuard(opts: {
  log: AgentLog;
  absPath: string;
  cwd: string;
  toolName: "write" | "edit";
  requireView: boolean;
  maxHashBytes: number;
  newContent?: string;
  tz?: string;
}): string | null {
  if (!opts.requireView) return null;

  let canonical = opts.absPath;
  try {
    canonical = fs.realpathSync(opts.absPath);
  } catch {
    canonical = opts.absPath;
  }

  const st = statRegularFile(canonical);
  if (!st) {
    // File does not exist yet: new file needs no prior view
    return null;
  }

  const currentHash = hashRegularFile(canonical, st, opts.maxHashBytes);

  // Idempotent write rerun check
  if (opts.toolName === "write" && typeof opts.newContent === "string") {
    if (sha256Text(opts.newContent) === currentHash) {
      return null;
    }
  }

  const disp = displayPath(canonical, opts.cwd);
  const tracked = opts.log.getTrackedFile(canonical);
  if (!tracked || tracked.view_seq === null) {
    return `you have not read ${disp} in this context. Read it, then try again.`;
  }

  const nowMs = Date.now();
  const changedAfterView =
    (tracked.change_seq !== null && tracked.change_seq > tracked.view_seq) ||
    tracked.hash !== currentHash;

  if (changedAfterView) {
    const viewedWhen = tracked.viewed_at
      ? formatTimeWithRel(tracked.viewed_at, nowMs, opts.tz)
      : "earlier";
    const by =
      tracked.change_seq !== null &&
      tracked.change_seq > tracked.view_seq &&
      tracked.last_tool_name &&
      tracked.last_tool_name !== "external"
        ? `by step ${tracked.last_step_id ?? "?"} (${tracked.last_tool_name})`
        : "outside your steps";
    return `${disp} changed since you last read it at ${viewedWhen} (${by}). Read it again, then try again.`;
  }

  return null;
}

export interface DetectedChange {
  path: string;
  mtimeMs: number;
  deleted: boolean;
}

function inspectTrackedRow(
  row: TrackedFileRow,
  maxHashBytes: number,
): { changed: boolean; deleted: boolean; newHash: string | null; size: number | null; mtimeNs: string | null; mtimeMs: number } {
  const st = statRegularFile(row.path);
  if (!st) {
    if (row.hash === null) {
      return { changed: false, deleted: true, newHash: null, size: null, mtimeNs: null, mtimeMs: Date.now() };
    }
    return { changed: true, deleted: true, newHash: null, size: null, mtimeNs: null, mtimeMs: Date.now() };
  }
  const size = Number(st.size);
  const mtimeNs = st.mtimeNs.toString();
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  if (row.size === size && row.mtime_ns === mtimeNs && row.hash !== null) {
    return { changed: false, deleted: false, newHash: row.hash, size, mtimeNs, mtimeMs };
  }
  const newHash = hashRegularFile(row.path, st, maxHashBytes);
  return {
    changed: newHash !== row.hash,
    deleted: false,
    newHash,
    size,
    mtimeNs,
    mtimeMs,
  };
}

/**
 * Called after a mutating tool step (e.g. bash) to observe tracked files + state.md.
 */
export function observeStepFileChanges(opts: {
  log: AgentLog;
  statePath: string | null;
  stepId: string;
  toolName: string;
  maxHashBytes: number;
  skipPath?: string;
}): void {
  const nowMs = Date.now();
  const tracked = opts.log.getTrackedFiles();

  for (const row of tracked) {
    if (opts.skipPath && row.path === opts.skipPath) continue;
    if (opts.statePath && row.path === opts.statePath) continue;
    const res = inspectTrackedRow(row, opts.maxHashBytes);
    if (res.changed) {
      opts.log.recordFileChange({
        filePath: row.path,
        oldHash: row.hash,
        newHash: res.newHash,
        size: res.size,
        mtimeNs: res.mtimeNs,
        cause: "step",
        stepId: opts.stepId,
        toolName: opts.toolName,
        ts: nowMs,
      });
    }
  }

  if (opts.statePath) {
    observeStateFile(opts.log, opts.statePath, "step", opts.stepId, nowMs);
  }
}

/**
 * Called at session_start and before_agent_start to detect external edits to tracked files + state.md.
 */
export function checkExternalFileChanges(opts: {
  log: AgentLog;
  statePath: string | null;
  maxHashBytes: number;
  restoreMissingState?: boolean;
}): DetectedChange[] {
  const nowMs = Date.now();
  const changes: DetectedChange[] = [];

  if (opts.statePath) {
    if (!fs.existsSync(opts.statePath) && opts.restoreMissingState) {
      const latest = opts.log.getLatestStateVersion();
      if (latest && latest.text !== null) {
        atomicWriteFile(opts.statePath, latest.text);
      }
    } else {
      const stateChanged = observeStateFile(opts.log, opts.statePath, "external", undefined, nowMs);
      if (stateChanged) {
        const st = statRegularFile(opts.statePath);
        changes.push({
          path: opts.statePath,
          mtimeMs: st ? Number(st.mtimeNs / 1_000_000n) : nowMs,
          deleted: !st,
        });
      }
    }
  }

  const tracked = opts.log.getTrackedFiles();
  for (const row of tracked) {
    if (opts.statePath && row.path === opts.statePath) continue;
    const res = inspectTrackedRow(row, opts.maxHashBytes);
    if (res.changed) {
      opts.log.recordFileChange({
        filePath: row.path,
        oldHash: row.hash,
        newHash: res.newHash,
        size: res.size,
        mtimeNs: res.mtimeNs,
        cause: "external",
        ts: nowMs,
      });
      changes.push({ path: row.path, mtimeMs: res.mtimeMs, deleted: res.deleted });
    }
  }

  return changes;
}

function observeStateFile(
  log: AgentLog,
  statePath: string,
  cause: "step" | "external",
  stepId: string | undefined,
  nowMs: number,
): boolean {
  try {
    if (!fs.existsSync(statePath)) return false;
    const text = fs.readFileSync(statePath, "utf8");
    const hash = sha256Text(text);
    const res = log.recordStateChange({ hash, text, cause, toolCallId: stepId, ts: nowMs });
    return res.changed;
  } catch {
    return false;
  }
}
