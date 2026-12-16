/**
 * 5-Primitive Observability Overlay (`/inspect [context|model|trigger|tools|harness]`)
 * covering Context, Model, Trigger, Tools, and Harness.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentLog } from "./log.ts";
import { formatAbsolute, formatBytes, formatRelative, formatTimeWithRel } from "./timefmt.ts";
import { getAgentGrantsSummary, loadToolsCatalog } from "./tools-store.ts";
import type {
  AgentDefinition,
  AgentMode,
  GateHookDef,
  PayloadSnapshot,
  PendingNotice,
  TriggerRecord,
} from "./types.ts";

export type InspectTab = "context" | "model" | "trigger" | "tools" | "harness";
const TABS: InspectTab[] = ["context", "model", "trigger", "tools", "harness"];

export interface InspectSnapshot {
  mode: AgentMode;
  agentName: string;
  def: AgentDefinition | null;
  sessionFile: string | undefined;
  stateFilePath: string | null;
  stateBytes: number;
  stateSnapshotHash: string;
  cwd: string;
  modelLabel: string;
  thinkingLevel: string;
  contextTokens: number | null;
  contextWindow: number | null;
  contextPercent: number | null;
  allToolNames: string[];
  activeToolNames: string[];
  hooksLoadedFrom: string | null;
  hooks: {
    pre_step: GateHookDef[];
    post_step: GateHookDef[];
    on_idle: GateHookDef[];
    idleMaxContinues: number;
  };
  pendingNotices: PendingNotice[];
  recentTriggers: TriggerRecord[];
  lastPayload: PayloadSnapshot | null;
  recentWarmingDecisions: Array<{ ts: number; shouldWarm: boolean; reason: string }>;
  recentModelSwitches: Array<{ ts: number; from: string; to: string; source: string }>;
  log: AgentLog;
}

function padRight(s: string, width: number): string {
  const w = visibleWidth(s);
  return w >= width ? truncateToWidth(s, width) : s + " ".repeat(width - w);
}

function formatNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function renderContextLines(snap: InspectSnapshot): string[] {
  const tz = snap.def?.timezone;
  const now = Date.now();
  const lines: string[] = [];
  const stateLimit = snap.def?.compaction.stateBytes ?? 24 * 1024;
  const stateCount = snap.log.getStateVersionCount();
  const archiveCount = snap.log.getArchiveCount();
  const lastHandoff = snap.log.getMeta("last_handoff") ?? "";

  lines.push("IDENTITY & STATE");
  lines.push(`  Mode:             ${snap.mode === "durable" ? `durable (${snap.agentName})` : "one-off (ephemeral)"}`);
  lines.push(`  Session file:     ${snap.sessionFile ?? "(in-memory)"}`);
  lines.push(`  Working dir:      ${snap.cwd}`);
  if (snap.stateFilePath) {
    const pct = Math.round((snap.stateBytes / Math.max(1, stateLimit)) * 100);
    lines.push(
      `  state.md:         ${snap.stateFilePath} (${formatBytes(snap.stateBytes)} / ${formatBytes(stateLimit)}, ${pct}%)`,
    );
    lines.push(
      `  Memory log:       ${stateCount} state version(s) · ${archiveCount} archive item(s)`,
    );
    lines.push(`  State prefix:     ${snap.stateSnapshotHash.slice(0, 20)} (refreshed on compaction)`);
  } else {
    lines.push(`  state.md:         disabled in one-off mode`);
  }

  lines.push("");
  lines.push("CONTEXT WINDOW & PAYLOAD");
  if (snap.contextWindow) {
    const used = snap.contextTokens ?? 0;
    const pct = snap.contextPercent !== null ? `${snap.contextPercent.toFixed(1)}%` : "?";
    lines.push(`  Window:           ${formatNum(used)} / ${formatNum(snap.contextWindow)} tokens (${pct})`);
  } else {
    lines.push(`  Window:           unavailable`);
  }
  if (snap.lastPayload) {
    const lp = snap.lastPayload;
    lines.push(
      `  Last payload:     ${formatBytes(lp.totalBytes)} total · sys ${formatBytes(lp.systemBytes)} · tools ${lp.toolsCount} (${formatBytes(lp.toolsBytes)}) · ${lp.messagesCount} msgs`,
    );
    lines.push(
      `  Prefix hash:      ${lp.prefixHash.slice(0, 18)}${lp.prefixChanged ? "  [CHANGED on last call!]" : "  [stable]"}${lp.ttlPatched ? ` · TTL=${lp.ttlPatched}` : ""}`,
    );
  } else {
    lines.push(`  Last payload:     no provider request observed yet`);
  }

  lines.push("");
  const tracked = snap.log.getTrackedFiles();
  lines.push(`TRACKED FILES IN CURRENT CONTEXT (${tracked.length})`);
  if (tracked.length === 0) {
    lines.push("  (none viewed since last compaction)");
  } else {
    for (const f of tracked.slice(0, 18)) {
      const stale = f.change_seq !== null && (f.view_seq === null || f.change_seq > f.view_seq);
      const gitStr = f.git_commit ? ` git:${f.git_commit}${f.git_dirty ? "*" : ""}` : "";
      const when = f.viewed_at ? formatRelative(f.viewed_at, now) : "not viewed";
      const tag = stale ? "[STALE] " : "";
      lines.push(`  ${tag}${f.path}  (${when}${gitStr})`);
    }
    if (tracked.length > 18) lines.push(`  … and ${tracked.length - 18} more`);
  }

  lines.push("");
  lines.push("LAST COMPACTION HANDOFF (generated, short-term)");
  if (lastHandoff) {
    for (const l of lastHandoff.split("\n").slice(0, 8)) {
      lines.push(`  ${l}`);
    }
  } else {
    lines.push("  (no compaction yet)");
  }

  const recentStates = snap.log.getRecentStateVersions(5);
  if (recentStates.length > 0) {
    lines.push("");
    lines.push("RECENT STATE VERSIONS");
    for (const sv of recentStates) {
      lines.push(
        `  #${sv.version_seq}  ${formatAbsolute(sv.ts, tz)}  ${padRight(sv.cause, 11)} ${formatBytes(sv.size)}  ${sv.hash.slice(0, 18)}`,
      );
    }
  }

  return lines;
}

function renderModelLines(snap: InspectSnapshot): string[] {
  const tz = snap.def?.timezone;
  const stats = snap.log.getRecentCacheStats(20);
  const lines: string[] = [];

  lines.push("ACTIVE MODEL & CACHE POLICY");
  lines.push(`  Model:            ${snap.modelLabel}  (thinking: ${snap.thinkingLevel})`);
  lines.push(
    `  Cache policy:     TTL=${snap.def?.cache.ttl ?? "default"} · warn below ${Math.round((snap.def?.cache.warnBelowHitRate ?? 0.4) * 100)}% hit rate`,
  );

  let sumIn = 0;
  let sumOut = 0;
  let sumRead = 0;
  let sumWrite = 0;
  let sumCost = 0;
  for (const s of stats) {
    sumIn += s.input;
    sumOut += s.output;
    sumRead += s.cache_read;
    sumWrite += s.cache_write;
    sumCost += s.cost_total;
  }
  const denom = sumIn + sumRead + sumWrite;
  const aggHit = denom > 0 ? Math.round((sumRead / denom) * 100) : 0;

  lines.push("");
  lines.push(`ROLLING TOTALS (last ${stats.length} turn(s))`);
  lines.push(
    `  Tokens:           in=${formatNum(sumIn)} · cache_read=${formatNum(sumRead)} · cache_write=${formatNum(sumWrite)} · out=${formatNum(sumOut)}`,
  );
  lines.push(`  Aggregate cache:  ${aggHit}% hit rate · est cost $${sumCost.toFixed(4)}`);

  lines.push("");
  lines.push("PER-TURN USAGE & CACHE HIT SERIES");
  if (stats.length === 0) {
    lines.push("  (no turns recorded yet)");
  } else {
    lines.push(
      `  ${padRight("TIME", 17)} ${padRight("MODEL", 24)} ${padRight("HIT%", 6)} ${padRight("READ", 7)} ${padRight("WRITE", 7)} ${padRight("IN", 6)} ${padRight("OUT", 6)} ${padRight("PFX", 4)} COST`,
    );
    for (const s of stats.slice(0, 15)) {
      const t = formatAbsolute(s.ts, tz).slice(5, 16);
      const hitStr = `${Math.round(s.hit_rate * 100)}%`;
      const pfx = s.prefix_changed ? "Δ" : "=";
      lines.push(
        `  ${padRight(t, 17)} ${padRight(s.model, 24)} ${padRight(hitStr, 6)} ${padRight(formatNum(s.cache_read), 7)} ${padRight(formatNum(s.cache_write), 7)} ${padRight(formatNum(s.input), 6)} ${padRight(formatNum(s.output), 6)} ${padRight(pfx, 4)} $${s.cost_total.toFixed(4)}`,
      );
    }
  }

  if (snap.recentModelSwitches.length > 0) {
    lines.push("");
    lines.push("MODEL SWITCHES");
    for (const sw of snap.recentModelSwitches.slice(0, 8)) {
      lines.push(`  ${formatAbsolute(sw.ts, tz)}  ${sw.from} -> ${sw.to} (${sw.source})`);
    }
  }

  if (snap.recentWarmingDecisions.length > 0) {
    lines.push("");
    lines.push("CACHE WARMING DECISIONS");
    for (const w of snap.recentWarmingDecisions.slice(0, 8)) {
      lines.push(
        `  ${formatAbsolute(w.ts, tz)}  ${w.shouldWarm ? "WARM" : "SKIP"}  ${w.reason}`,
      );
    }
  }

  return lines;
}

function renderTriggerLines(snap: InspectSnapshot): string[] {
  const tz = snap.def?.timezone;
  const now = Date.now();
  const lastTs = snap.log.getLastEventTs();
  const lines: string[] = [];

  lines.push("TEMPORAL STATE");
  lines.push(`  Now:              ${formatAbsolute(now, tz, true)}`);
  lines.push(`  Timezone:         ${tz || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"}`);
  lines.push(
    `  Last activity:    ${lastTs ? formatTimeWithRel(lastTs, now, tz) : "(first turn)"}`,
  );

  lines.push("");
  lines.push(`QUEUED NOTICES FOR NEXT TURN (${snap.pendingNotices.length})`);
  if (snap.pendingNotices.length === 0) {
    lines.push("  (none queued)");
  } else {
    for (const n of snap.pendingNotices) {
      lines.push(`  [${n.kind}] ${formatTimeWithRel(n.ts, now, tz)}: ${n.text}`);
    }
  }

  lines.push("");
  lines.push(`RECENT TURN ENVELOPES (${snap.recentTriggers.length})`);
  if (snap.recentTriggers.length === 0) {
    lines.push("  (no user turns recorded yet in this process)");
  } else {
    for (const tr of snap.recentTriggers.slice(0, 12)) {
      const act = tr.lastActivity ? ` · last_activity=${tr.lastActivity}` : "";
      const nCount = tr.notices.length > 0 ? ` · ${tr.notices.length} notice(s)` : "";
      lines.push(`  ${tr.nowFormatted}${act}${nCount}`);
      lines.push(`    prompt: ${tr.promptPreview}`);
      for (const n of tr.notices) {
        lines.push(`    notice[${n.kind}]: ${n.text}`);
      }
    }
  }

  const extEvents = snap.log.getEventsRange({ kind: "file_changed", limit: 10 });
  if (extEvents.length > 0) {
    lines.push("");
    lines.push("RECENT FILE CHANGE EVENTS");
    for (const ev of extEvents) {
      try {
        const p = JSON.parse(ev.payload) as { path?: string; cause?: string; tool?: string };
        lines.push(
          `  #${ev.seq}  ${formatAbsolute(ev.ts, tz)}  [${p.cause ?? "?"}${p.tool ? `:${p.tool}` : ""}] ${p.path ?? ""}`,
        );
      } catch {
        // skip
      }
    }
  }

  return lines;
}

function renderToolsLines(snap: InspectSnapshot): string[] {
  const catalog = loadToolsCatalog();
  const grants = getAgentGrantsSummary(snap.agentName);
  const metrics = snap.log.getToolMetrics();
  const lines: string[] = [];

  lines.push("DECLARED & CENTRALIZED TOOLS");
  lines.push(
    `  Active Pi tools:  ${snap.activeToolNames.length} / ${snap.allToolNames.length} registered`,
  );
  lines.push(
    `  Catalog store:    ${catalog.length} tool(s) (${catalog.filter((t) => t.exposure === "direct").length} direct, ${catalog.filter((t) => t.exposure !== "direct").length} codemode/on-demand)`,
  );
  lines.push(
    `  Agent grants:     allowlistOnly=${grants.allowlistOnly} · revoked=${grants.revoked.length} · explicitGrants=${grants.granted.length}`,
  );
  if (grants.revoked.length > 0) {
    for (const r of grants.revoked) {
      lines.push(`    REVOKED: ${r.tool}${r.reason ? ` (${r.reason})` : ""}`);
    }
  }

  if (catalog.length > 0) {
    lines.push("");
    lines.push("CATALOG STORE DEFINITIONS");
    for (const t of catalog) {
      lines.push(
        `  ${padRight(t.name, 22)} ${padRight(t.exposure ?? "codemode", 10)} ${t.readOnly ? "ro  " : "rw  "}${t.description}`,
      );
    }
  }

  lines.push("");
  lines.push("TOOL CALL METRICS (durable log)");
  if (metrics.length === 0) {
    lines.push("  (no tool calls recorded yet)");
  } else {
    lines.push(
      `  ${padRight("TOOL", 24)} ${padRight("CALLS", 7)} ${padRight("ERR", 5)} ${padRight("BLK", 5)} ${padRight("CUT", 5)} AVG_MS`,
    );
    for (const m of metrics.slice(0, 20)) {
      lines.push(
        `  ${padRight(m.toolName, 24)} ${padRight(String(m.calls), 7)} ${padRight(String(m.errors), 5)} ${padRight(String(m.blocked), 5)} ${padRight(String(m.truncated), 5)} ${m.avgDurationMs}ms`,
      );
    }
  }

  return lines;
}

function renderHarnessLines(snap: InspectSnapshot): string[] {
  const tz = snap.def?.timezone;
  const lines: string[] = [];
  const totalEvents = snap.log.getEventCount();
  const verdicts = snap.log.getRecentHookVerdicts(15);
  const compactions = snap.log.getCompactionHistory(10);
  const alerts = snap.log.getRecentAlerts(10);

  lines.push("HARNESS & LOG");
  lines.push(`  Agent:            ${snap.agentName} (${snap.mode})`);
  if (snap.def) {
    lines.push(`  Role:             ${snap.def.role}`);
    lines.push(`  Definition ver:   v${snap.def.version} · updated ${snap.def.updatedAt}`);
  }
  lines.push(`  Event log:        ${snap.log.dbPath} (${totalEvents} total events)`);

  lines.push("");
  lines.push(`ACTIVE GATE HOOKS (${snap.hooksLoadedFrom ?? "none"})`);
  lines.push(
    `  pre_step (${snap.hooks.pre_step.length}):  ${snap.hooks.pre_step.map((h) => h.name).join(", ") || "(none)"}`,
  );
  lines.push(
    `  post_step (${snap.hooks.post_step.length}): ${snap.hooks.post_step.map((h) => h.name).join(", ") || "(none)"}`,
  );
  lines.push(
    `  on_idle (${snap.hooks.on_idle.length}):   ${snap.hooks.on_idle.map((h) => h.name).join(", ") || "(none)"}  (max continues: ${snap.hooks.idleMaxContinues})`,
  );

  lines.push("");
  lines.push(`RECENT HOOK VERDICTS (${verdicts.length})`);
  if (verdicts.length === 0) {
    lines.push("  (no hook evaluations recorded yet)");
  } else {
    for (const v of verdicts.slice(0, 12)) {
      const t = formatAbsolute(v.ts, tz).slice(5, 16);
      const why = v.reason || v.error || "";
      lines.push(
        `  ${t}  ${padRight(v.point, 10)} ${padRight(v.hook, 20)} ${padRight(v.verdict.toUpperCase(), 8)} ${v.tool_name ?? "-"} ${why}`,
      );
    }
  }

  lines.push("");
  lines.push(`COMPACTION HISTORY (${compactions.length})`);
  if (compactions.length === 0) {
    lines.push("  (no structured compactions recorded yet)");
  } else {
    for (const c of compactions) {
      lines.push(
        `  #${c.seq}  ${formatAbsolute(c.ts, tz)}  ${padRight(c.reason, 10)} ${formatNum(c.tokensBefore)} tok -> state ${formatBytes(c.stateBytes)}, +${c.archiveCount} archive`,
      );
    }
  }

  lines.push("");
  lines.push(`ALERTS (${alerts.length})`);
  if (alerts.length === 0) {
    lines.push("  (none)");
  } else {
    for (const a of alerts) {
      lines.push(`  #${a.seq}  ${formatAbsolute(a.ts, tz)}  [${a.code}] ${a.text}`);
    }
  }

  return lines;
}

export function renderTabPlainText(tab: InspectTab, snap: InspectSnapshot): string {
  const lines =
    tab === "context"
      ? renderContextLines(snap)
      : tab === "model"
        ? renderModelLines(snap)
        : tab === "trigger"
          ? renderTriggerLines(snap)
          : tab === "tools"
            ? renderToolsLines(snap)
            : renderHarnessLines(snap);
  return [`=== INSPECT: ${tab.toUpperCase()} ===`, "", ...lines].join("\n");
}

export async function openInspectOverlay(
  ctx: ExtensionContext,
  snap: InspectSnapshot,
  initialTab: InspectTab = "context",
): Promise<void> {
  if (!ctx.hasUI) return;

  await ctx.ui.custom<void>(
    (tui, theme, _kb, done) => {
      let activeTab: InspectTab = initialTab;
      let scroll = 0;

      const getBodyLines = (): string[] => {
        switch (activeTab) {
          case "context":
            return renderContextLines(snap);
          case "model":
            return renderModelLines(snap);
          case "trigger":
            return renderTriggerLines(snap);
          case "tools":
            return renderToolsLines(snap);
          case "harness":
            return renderHarnessLines(snap);
        }
      };

      return {
        render(width: number): string[] {
          const innerWidth = Math.max(40, width - 4);
          const body = getBodyLines();
          const viewportRows = 22;
          const maxScroll = Math.max(0, body.length - viewportRows);
          if (scroll > maxScroll) scroll = maxScroll;

          const tabBar = TABS.map((t, i) => {
            const label = ` ${i + 1}:${t.toUpperCase()} `;
            return t === activeTab
              ? theme.fg("accent", theme.bold(`[${label.trim()}]`))
              : theme.fg("muted", label);
          }).join(" ");

          const border = theme.fg("border", "─".repeat(innerWidth));
          const title = theme.fg(
            "accent",
            theme.bold(` DAFFY HARNESS INSPECT · ${snap.mode}:${snap.agentName} `),
          );

          const out: string[] = [];
          out.push(truncateToWidth(title, width));
          out.push(truncateToWidth(tabBar, width));
          out.push(truncateToWidth(border, width));

          const slice = body.slice(scroll, scroll + viewportRows);
          for (const line of slice) {
            const styled = /^[A-Z0-9 &/()_-]+$/.test(line.trim()) && !line.startsWith(" ")
              ? theme.fg("accent", theme.bold(line))
              : line.includes("BLOCK") || line.includes("[STALE]") || line.includes("REVOKED")
                ? theme.fg("warning", line)
                : line.includes("[CHANGED")
                  ? theme.fg("error", line)
                  : line;
            out.push(truncateToWidth(styled, width));
          }
          for (let i = slice.length; i < viewportRows; i++) {
            out.push("");
          }

          out.push(truncateToWidth(border, width));
          const pos =
            body.length > viewportRows
              ? `lines ${scroll + 1}-${Math.min(body.length, scroll + viewportRows)}/${body.length} · `
              : "";
          const hint = theme.fg(
            "dim",
            `${pos}[1-5 / Tab / ←→] switch primitive · [↑↓ / j k] scroll · [Esc / q] close`,
          );
          out.push(truncateToWidth(hint, width));
          return out;
        },

        handleInput(data: string): void {
          if (matchesKey(data, Key.escape) || data === "q" || data === "Q") {
            done();
            return;
          }
          if (matchesKey(data, Key.tab) || matchesKey(data, Key.right) || data === "l") {
            const idx = (TABS.indexOf(activeTab) + 1) % TABS.length;
            activeTab = TABS[idx];
            scroll = 0;
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left) || data === "h") {
            const idx = (TABS.indexOf(activeTab) - 1 + TABS.length) % TABS.length;
            activeTab = TABS[idx];
            scroll = 0;
            tui.requestRender();
            return;
          }
          if (data >= "1" && data <= "5") {
            activeTab = TABS[Number(data) - 1];
            scroll = 0;
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.down) || data === "j") {
            scroll += 1;
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.up) || data === "k") {
            scroll = Math.max(0, scroll - 1);
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.pageDown) || data === " ") {
            scroll += 10;
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.pageUp)) {
            scroll = Math.max(0, scroll - 10);
            tui.requestRender();
          }
        },

        invalidate(): void {
          // stateless layout
        },
      };
    },
    {
      overlay: true,
      overlayOptions: {
        width: "92%",
        maxHeight: "90%",
        anchor: "center",
      },
    },
  );
}
