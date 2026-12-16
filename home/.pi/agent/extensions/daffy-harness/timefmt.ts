/**
 * Daffy-style temporal formatting & XML envelope hygiene (`spec/core/context.md`, `spec/core/inbox.md`).
 *
 * Rules:
 * - Absolute: `YYYY-MM-DD HH:MM ±HH:MM` (with optional weekday `(Tue)` on envelopes).
 * - Relative: two largest units from `d`, `h`, `m` (`3d 4h`, `2h 10m`, `5m`, `<1m`) + `ago` / `in ...`.
 * - Combined: `<absolute> (<relative>)`.
 * - Rendered once when appended so historical turns remain byte-identical (cache-safe).
 */

import type { PendingNotice } from "./types.ts";

export function resolveTimezone(tz?: string): string {
  if (tz && tz.trim()) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() }).format(new Date());
      return tz.trim();
    } catch {
      // Fall back to system timezone if invalid
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function getParts(ms: number, tz: string): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  weekday: string;
  offset: string;
} {
  const date = new Date(ms);
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = dtf.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  let hour = get("hour");
  if (hour === "24") hour = "00";

  // Compute ±HH:MM offset accurately for the given instant in `tz`
  let offset = "+00:00";
  try {
    const tzNameDtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "longOffset",
    });
    const tzPart = tzNameDtf.formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? "";
    // Example: "GMT-08:00" or "GMT+05:30" or "GMT"
    const m = tzPart.match(/GMT([+-]\d{2}:\d{2})/);
    if (m) {
      offset = m[1];
    } else if (tzPart === "GMT" || tzPart === "UTC") {
      offset = "+00:00";
    }
  } catch {
    offset = "+00:00";
  }

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour,
    minute: get("minute"),
    weekday: get("weekday"),
    offset,
  };
}

export function formatAbsolute(ms: number, tz?: string, withWeekday = false): string {
  const zone = resolveTimezone(tz);
  const p = getParts(ms, zone);
  const base = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.offset}`;
  return withWeekday ? `${base} (${p.weekday})` : base;
}

export function formatDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 60_000) return "<1m";
  const totalMinutes = Math.floor(abs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  const units: string[] = [];
  if (days > 0) units.push(`${days}d`);
  if (hours > 0) units.push(`${hours}h`);
  if (minutes > 0 && units.length < 2) units.push(`${minutes}m`);
  if (units.length === 0) return "<1m";
  return units.slice(0, 2).join(" ");
}

export function formatRelative(targetMs: number, refMs: number): string {
  const diff = targetMs - refMs;
  if (Math.abs(diff) < 60_000) {
    return diff <= 0 ? "<1m ago" : "in <1m";
  }
  const dur = formatDuration(diff);
  return diff <= 0 ? `${dur} ago` : `in ${dur}`;
}

export function formatTimeWithRel(targetMs: number, refMs: number, tz?: string): string {
  return `${formatAbsolute(targetMs, tz, false)} (${formatRelative(targetMs, refMs)})`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

export function escapeXmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replaceAll('"', "&quot;");
}

export function renderEnvelope(opts: {
  nowMs: number;
  tz?: string;
  lastActivityMs?: number;
  agentName?: string;
  mode: "durable" | "once";
  launchCwd?: string;
  sessionCwd?: string;
  notices: PendingNotice[];
}): { text: string; nowFormatted: string; lastActivity?: string } {
  const nowFormatted = formatAbsolute(opts.nowMs, opts.tz, true);
  const attrs: string[] = [`now="${escapeXmlAttr(nowFormatted)}"`];
  let lastActivity: string | undefined;

  if (opts.lastActivityMs && opts.lastActivityMs > 0 && opts.lastActivityMs <= opts.nowMs) {
    lastActivity = formatRelative(opts.lastActivityMs, opts.nowMs);
    attrs.push(`last_activity="${escapeXmlAttr(lastActivity)}"`);
  }
  if (opts.mode === "durable" && opts.agentName) {
    attrs.push(`agent="${escapeXmlAttr(opts.agentName)}"`);
  } else {
    attrs.push(`mode="once"`);
  }
  if (opts.launchCwd && opts.sessionCwd && opts.launchCwd !== opts.sessionCwd) {
    attrs.push(`launched_from="${escapeXmlAttr(opts.launchCwd)}"`);
  }

  const lines: string[] = [`<envelope ${attrs.join(" ")}>`];
  for (const n of opts.notices) {
    const sent = formatTimeWithRel(n.ts, opts.nowMs, opts.tz);
    lines.push(
      `<notice kind="${escapeXmlAttr(n.kind)}" at="${escapeXmlAttr(sent)}">${escapeXmlText(n.text)}</notice>`,
    );
  }
  lines.push("</envelope>");
  return { text: lines.join("\n"), nowFormatted, lastActivity };
}

/**
 * Parse an ISO 8601 date (`YYYY-MM-DD`) or full ISO date-time into unix ms.
 * Returns null if invalid.
 */
export function parseIsoDate(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const ms = Date.parse(s.replace(" ", "T"));
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}
