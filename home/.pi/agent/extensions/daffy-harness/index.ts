/**
 * Daffy-Inspired Durable Pi Harness Extension
 *
 * Brings Daffy's core primitives to local Pi:
 *   1. Durable agents (default on boot, switchable via /agent, opt-out via --once / pi-once)
 *   2. Anti-drift compaction (state.md + <archive> + short-term <handoff>) & SQLite/FTS5 event log
 *   3. Cache-safe temporal envelopes (<envelope now="..." last_activity="...">)
 *   4. File provenance (read headers, stale-write guard, external change notices)
 *   5. Prompt cache discipline & 5-primitive observability (/inspect: Context, Model, Trigger, Tools, Harness)
 *   6. Centralized tools store + per-agent grants + spillover tool output hygiene
 *   7. Gate hooks (pre_step, post_step secret redaction, on_idle bounded verification)
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
  agentDbPath,
  agentOutputsDir,
  agentSessionPath,
  agentStatePath,
  atomicWriteFile,
  detectDurableAgentFromSessionFile,
  ensureDurableAgent,
  listDurableAgents,
  loadAgentDefinition,
  loadGlobalConfig,
  readStateText,
  saveAgentDefinition,
  saveGlobalConfig,
  sha256Text,
  validateAgentName,
} from "./agents.ts";
import { runDurableCompaction } from "./compaction.ts";
import {
  buildFileView,
  checkExternalFileChanges,
  checkWriteGuard,
  displayPath,
  formatReadHeader,
  normalizeToolPath,
  observeStepFileChanges,
} from "./files.ts";
import {
  loadHooksConfig,
  runOnIdleHooks,
  runPostStepHooks,
  runPreStepHooks,
} from "./hooks.ts";
import {
  type InspectSnapshot,
  type InspectTab,
  openInspectOverlay,
  renderTabPlainText,
} from "./inspect.ts";
import { AgentLog } from "./log.ts";
import {
  formatAbsolute,
  formatBytes,
  formatTimeWithRel,
  parseIsoDate,
  renderEnvelope,
} from "./timefmt.ts";
import {
  boundToolOutput,
  clearToolGrant,
  executeCatalogTool,
  getAgentGrantsSummary,
  isToolGrantedForAgent,
  loadToolsCatalog,
  setToolGrant,
} from "./tools-store.ts";
import type {
  AgentDefinition,
  AgentMode,
  EventLabel,
  GateHookDef,
  PayloadSnapshot,
  PendingNotice,
  TriggerRecord,
} from "./types.ts";

interface RuntimeState {
  mode: AgentMode;
  agentName: string;
  def: AgentDefinition | null;
  stateFilePath: string | null;
  outputsDir: string | null;
  stateSnapshotText: string;
  stateSnapshotHash: string;
  log: AgentLog;
  hooksLoadedFrom: string | null;
  hooks: {
    timeoutMs: number;
    idleMaxContinues: number;
    pre_step: GateHookDef[];
    post_step: GateHookDef[];
    on_idle: GateHookDef[];
  };
  pendingNotices: PendingNotice[];
  recentTriggers: TriggerRecord[];
  recentWarmingDecisions: Array<{ ts: number; shouldWarm: boolean; reason: string }>;
  recentModelSwitches: Array<{ ts: number; from: string; to: string; source: string }>;
  lastPayload: PayloadSnapshot | null;
  lastPrefixHash: string;
  lastTurnHitRate: number | null;
  turnCount: number;
  turnStartedAt: number;
  idleContinuesThisTurn: number;
  toolStartTimes: Map<string, number>;
  lastAssistantText: string;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => Boolean(c && typeof c === "object" && (c as any).type === "text" && typeof (c as any).text === "string"))
    .map((c) => c.text)
    .join("\n");
}

function patchAnthropicCacheTtl(payload: unknown, ttl: "5m" | "1h"): boolean {
  if (!payload || typeof payload !== "object") return false;
  let patched = false;
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.cache_control && typeof obj.cache_control === "object") {
      const cc = obj.cache_control as Record<string, unknown>;
      if (cc.type === "ephemeral") {
        cc.ttl = ttl;
        patched = true;
      }
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(payload);
  return patched;
}

function computePayloadMetrics(payload: unknown): {
  prefixHash: string;
  systemBytes: number;
  toolsCount: number;
  toolsBytes: number;
  messagesCount: number;
  totalBytes: number;
} {
  try {
    const obj = (payload ?? {}) as Record<string, unknown>;
    const sysStr = JSON.stringify(obj.system ?? obj.instructions ?? "");
    const toolsArr = Array.isArray(obj.tools) ? obj.tools : [];
    const toolsStr = JSON.stringify(toolsArr);
    const msgsArr = Array.isArray(obj.messages)
      ? obj.messages
      : Array.isArray(obj.input)
        ? obj.input
        : [];
    const totalStr = JSON.stringify(payload ?? {});
    const prefixHash = `sha256:${createHash("sha256").update(sysStr).update("\0").update(toolsStr).digest("hex")}`;
    return {
      prefixHash,
      systemBytes: Buffer.byteLength(sysStr, "utf8"),
      toolsCount: toolsArr.length,
      toolsBytes: Buffer.byteLength(toolsStr, "utf8"),
      messagesCount: msgsArr.length,
      totalBytes: Buffer.byteLength(totalStr, "utf8"),
    };
  } catch {
    return {
      prefixHash: "sha256:unknown",
      systemBytes: 0,
      toolsCount: 0,
      toolsBytes: 0,
      messagesCount: 0,
      totalBytes: 0,
    };
  }
}

export default function daffyHarnessExtension(pi: ExtensionAPI): void {
  // CLI flags for durable vs one-off mode
  pi.registerFlag("agent", {
    description: "Durable agent name (managed under ~/.pi/agent/durable/agents/<name>)",
    type: "string",
  });
  pi.registerFlag("once", {
    description: "Run a one-off ephemeral session instead of the default durable agent",
    type: "boolean",
    default: false,
  });

  const initialHooks = loadHooksConfig();
  const state: RuntimeState = {
    mode: "once",
    agentName: "once",
    def: null,
    stateFilePath: null,
    outputsDir: null,
    stateSnapshotText: "",
    stateSnapshotHash: "",
    log: new AgentLog(":memory:"),
    hooksLoadedFrom: initialHooks.loadedFrom,
    hooks: {
      timeoutMs: initialHooks.timeoutMs,
      idleMaxContinues: initialHooks.idleMaxContinues,
      pre_step: initialHooks.pre_step,
      post_step: initialHooks.post_step,
      on_idle: initialHooks.on_idle,
    },
    pendingNotices: [],
    recentTriggers: [],
    recentWarmingDecisions: [],
    recentModelSwitches: [],
    lastPayload: null,
    lastPrefixHash: "",
    lastTurnHitRate: null,
    turnCount: 0,
    turnStartedAt: 0,
    idleContinuesThisTurn: 0,
    toolStartTimes: new Map(),
    lastAssistantText: "",
  };

  function reloadHooks(): void {
    const loaded = loadHooksConfig(state.def?.hooks);
    state.hooksLoadedFrom = loaded.loadedFrom;
    state.hooks = {
      timeoutMs: loaded.timeoutMs,
      idleMaxContinues: loaded.idleMaxContinues,
      pre_step: loaded.pre_step,
      post_step: loaded.post_step,
      on_idle: loaded.on_idle,
    };
  }

  function queueNotice(kind: string, text: string, ts = Date.now()): void {
    state.pendingNotices.push({ kind, text, ts });
    if (state.pendingNotices.length > 30) {
      state.pendingNotices = state.pendingNotices.slice(-30);
    }
  }

  function raiseAlert(ctx: ExtensionContext, code: string, text: string): void {
    state.log.recordAlert(code, text);
    queueNotice(code, text);
    if (ctx.hasUI) {
      ctx.ui.notify(`[${code}] ${text}`, "warning");
    }
  }

  function refreshStateSnapshot(): void {
    if (state.mode !== "durable" || !state.stateFilePath) {
      state.stateSnapshotText = "";
      state.stateSnapshotHash = "";
      return;
    }
    const text = readStateText(state.agentName);
    state.stateSnapshotText = text;
    state.stateSnapshotHash = sha256Text(text);
  }

  function updateStatusBar(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const badge = state.mode === "durable" ? `● ${state.agentName}` : "○ once";
    const hit =
      state.lastTurnHitRate !== null ? `cache ${Math.round(state.lastTurnHitRate * 100)}%` : "cache -";
    const trackedCount = state.log.getTrackedFiles().length;
    const parts = [badge, hit];
    if (state.mode === "durable" && state.stateFilePath && state.def) {
      let bytes = 0;
      try {
        bytes = fs.statSync(state.stateFilePath).size;
      } catch {
        // ignore
      }
      parts.push(`state ${formatBytes(bytes)}/${formatBytes(state.def.compaction.stateBytes)}`);
    }
    if (trackedCount > 0) parts.push(`${trackedCount}f`);
    ctx.ui.setStatus("daffy", parts.join(" · "));
  }

  function activateSession(ctx: ExtensionContext, reason: string): void {
    const sessionFile = ctx.sessionManager.getSessionFile();
    const flagOnce = Boolean(pi.getFlag("once")) || process.env.PI_DAFFY_MODE === "once";
    const detectedFromFile = detectDurableAgentFromSessionFile(sessionFile);

    let nextMode: AgentMode = "once";
    let nextAgentName = "once";

    if (detectedFromFile) {
      nextMode = "durable";
      nextAgentName = detectedFromFile;
    } else if (!flagOnce && !sessionFile && process.env.PI_DAFFY_AGENT) {
      nextMode = "durable";
      nextAgentName = process.env.PI_DAFFY_AGENT;
    } else if (flagOnce) {
      nextMode = "once";
      nextAgentName = "once";
    } else {
      // Regular Pi session file outside ~/.pi/agent/durable/agents/ -> one-off mode
      nextMode = "once";
      nextAgentName = "once";
    }

    // Reopen SQLite log cleanly
    state.log.close();
    state.pendingNotices = [];
    state.recentTriggers = [];
    state.lastPayload = null;
    state.lastPrefixHash = "";
    state.lastTurnHitRate = null;
    state.turnCount = 0;
    state.idleContinuesThisTurn = 0;
    state.toolStartTimes.clear();

    state.mode = nextMode;
    state.agentName = nextAgentName;

    if (nextMode === "durable") {
      const ensured = ensureDurableAgent({ name: nextAgentName, workdir: ctx.cwd });
      state.def = ensured.def;
      state.stateFilePath = ensured.stateFile;
      state.outputsDir = agentOutputsDir(nextAgentName);
      state.log = new AgentLog(ensured.dbFile);

      const extChanges = checkExternalFileChanges({
        log: state.log,
        statePath: state.stateFilePath,
        maxHashBytes: ensured.def.files.maxHashBytes,
        restoreMissingState: true,
      });
      for (const ch of extChanges) {
        const disp = displayPath(ch.path, ctx.cwd);
        const when = formatTimeWithRel(ch.mtimeMs, Date.now(), ensured.def.timezone);
        queueNotice(
          "file_changed",
          ch.deleted
            ? `${disp} was deleted outside your steps.`
            : `${disp} was modified outside your steps (${when}).`,
        );
      }
      refreshStateSnapshot();
    } else {
      state.def = null;
      state.stateFilePath = null;
      state.outputsDir = null;
      state.stateSnapshotText = "";
      state.stateSnapshotHash = "";
      state.log = new AgentLog(":memory:");
    }

    reloadHooks();

    state.log.append({
      kind: "session_started",
      source: reason,
      payload: {
        mode: state.mode,
        agent: state.agentName,
        cwd: ctx.cwd,
        sessionFile: sessionFile ?? null,
      },
    });

    updateStatusBar(ctx);
  }

  function buildInspectSnapshot(ctx: ExtensionContext): InspectSnapshot {
    const usage = ctx.getContextUsage();
    let stateBytes = 0;
    if (state.stateFilePath) {
      try {
        stateBytes = fs.statSync(state.stateFilePath).size;
      } catch {
        stateBytes = 0;
      }
    }
    const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(no model)";
    return {
      mode: state.mode,
      agentName: state.agentName,
      def: state.def,
      sessionFile: ctx.sessionManager.getSessionFile(),
      stateFilePath: state.stateFilePath,
      stateBytes,
      stateSnapshotHash: state.stateSnapshotHash,
      cwd: ctx.cwd,
      modelLabel,
      thinkingLevel: pi.getThinkingLevel(),
      contextTokens: usage?.tokens ?? null,
      contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? null,
      contextPercent: usage?.percent ?? null,
      allToolNames: pi.getAllTools().map((t) => t.name),
      activeToolNames: pi.getActiveTools(),
      hooksLoadedFrom: state.hooksLoadedFrom,
      hooks: state.hooks,
      pendingNotices: [...state.pendingNotices],
      recentTriggers: [...state.recentTriggers],
      lastPayload: state.lastPayload,
      recentWarmingDecisions: [...state.recentWarmingDecisions],
      recentModelSwitches: [...state.recentModelSwitches],
      log: state.log,
    };
  }

  // =========================================================================
  // TOOLS: log_search, log_tail, state_read, state_write, catalog_search, catalog_run + direct catalog tools
  // =========================================================================

  pi.registerTool({
    name: "log_search",
    label: "Log Search",
    description:
      "Search the agent's append-only SQLite event log, state.md history, and compaction archive with BM25 full-text search. Excludes generated compaction handoffs by default.",
    promptSnippet: "Search durable agent event log, archive, and state history via BM25",
    readOnly: true,
    parameters: Type.Object({
      query: Type.String({ description: "Search query terms or quoted phrases" }),
      since: Type.Optional(Type.String({ description: "ISO date or date-time lower bound (e.g. 2026-01-01)" })),
      until: Type.Optional(Type.String({ description: "ISO date or date-time upper bound" })),
      labels: Type.Optional(
        Type.Array(
          Type.Union([
            Type.Literal("event"),
            Type.Literal("archive"),
            Type.Literal("state"),
            Type.Literal("generated"),
          ]),
          { description: "Filter by source label" },
        ),
      ),
      includeGenerated: Type.Optional(
        Type.Boolean({ description: "Include generated compaction handoffs (default false)" }),
      ),
      limit: Type.Optional(Type.Number({ description: "Max hits (1-50, default 10)" })),
    }),
    async execute(_toolCallId, params) {
      const sinceMs = params.since ? parseIsoDate(params.since) ?? undefined : undefined;
      const untilMs = params.until ? parseIsoDate(params.until) ?? undefined : undefined;
      const hits = state.log.search({
        query: params.query,
        sinceMs,
        untilMs,
        labels: params.labels as EventLabel[] | undefined,
        includeGenerated: params.includeGenerated ?? false,
        limit: params.limit ?? 10,
      });

      if (hits.length === 0) {
        return {
          content: [{ type: "text", text: `No log hits for "${params.query}".` }],
          details: { count: 0 },
        };
      }

      const now = Date.now();
      const tz = state.def?.timezone;
      const lines = hits.map((h) => {
        const when = formatTimeWithRel(h.ts, now, tz);
        const dedup =
          h.earlierVersions && h.firstTs
            ? ` (+${h.earlierVersions} earlier state version(s), first ${formatAbsolute(h.firstTs, tz)})`
            : "";
        return `#${h.seq} [${h.label}:${h.kind}] ${when}${dedup}\n  ${h.excerpt.replace(/\n/g, "\n  ")}`;
      });

      return {
        content: [
          {
            type: "text",
            text: `Found ${hits.length} hit(s) for "${params.query}":\n\n${lines.join("\n\n")}\n\nUse log_tail(fromSeq, toSeq) to inspect full event payloads around a seq.`,
          },
        ],
        details: { count: hits.length },
      };
    },
  });

  pi.registerTool({
    name: "log_tail",
    label: "Log Tail",
    description:
      "Read exact event records from the agent's SQLite event log by sequence range, event kind, or latest N events.",
    promptSnippet: "Inspect exact events from the agent SQLite log by seq range or kind",
    readOnly: true,
    parameters: Type.Object({
      fromSeq: Type.Optional(Type.Number({ description: "Starting sequence number (inclusive)" })),
      toSeq: Type.Optional(Type.Number({ description: "Ending sequence number (inclusive)" })),
      kind: Type.Optional(Type.String({ description: "Filter by event kind (e.g. turn_usage, hook_verdict, compaction_completed, file_changed)" })),
      limit: Type.Optional(Type.Number({ description: "Max events to return (default 20, max 100)" })),
    }),
    async execute(_toolCallId, params) {
      const rows = state.log.getEventsRange({
        fromSeq: params.fromSeq,
        toSeq: params.toSeq,
        kind: params.kind,
        limit: Math.min(100, params.limit ?? 20),
      });

      if (rows.length === 0) {
        return { content: [{ type: "text", text: "No matching events in log." }], details: { count: 0 } };
      }

      const tz = state.def?.timezone;
      const text = rows
        .map((r) => {
          const preview = r.payload.length > 600 ? `${r.payload.slice(0, 600)}…` : r.payload;
          return `#${r.seq} ${formatAbsolute(r.ts, tz)} [${r.kind}] (${r.source})\n  ${preview}`;
        })
        .join("\n\n");

      return {
        content: [{ type: "text", text }],
        details: { count: rows.length },
      };
    },
  });

  pi.registerTool({
    name: "state_read",
    label: "Read state.md",
    description:
      "Read the durable agent's current working memory file (state.md) with byte budget and provenance.",
    promptSnippet: "Read durable agent state.md working memory",
    readOnly: true,
    parameters: Type.Object({}),
    async execute(toolCallId, _params, _signal, _onUpdate, ctx) {
      if (state.mode !== "durable" || !state.stateFilePath || !state.def) {
        return {
          content: [{ type: "text", text: "Not in a durable agent session (running in --once mode)." }],
          details: {},
        };
      }
      const text = readStateText(state.agentName);
      const bytes = Buffer.byteLength(text, "utf8");
      const built = buildFileView({
        absPath: state.stateFilePath,
        includeGit: false,
        maxHashBytes: state.def.files.maxHashBytes,
        stepId: toolCallId,
        toolName: "state_read",
      });
      if (built) state.log.recordFileView(built.view);

      const header = `${state.stateFilePath} · ${formatBytes(bytes)} / ${formatBytes(state.def.compaction.stateBytes)}`;
      return {
        content: [{ type: "text", text: `${header}\n\n${text}` }],
        details: { path: state.stateFilePath, bytes },
      };
    },
  });

  pi.registerTool({
    name: "state_write",
    label: "Write state.md",
    description:
      "Atomically replace the durable agent's working memory file (state.md). Keep it dated, concise, and within the configured byte budget.",
    promptSnippet: "Atomically update durable agent state.md working memory",
    parameters: Type.Object({
      content: Type.String({ description: "Complete updated markdown content for state.md" }),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (state.mode !== "durable" || !state.stateFilePath || !state.def) {
        return {
          content: [{ type: "text", text: "Cannot write state.md in one-off (--once) mode." }],
          isError: true,
          details: {},
        };
      }
      const bytes = Buffer.byteLength(params.content, "utf8");
      const limit = state.def.compaction.stateBytes;
      atomicWriteFile(state.stateFilePath, params.content);
      const hash = sha256Text(params.content);
      state.log.recordStateChange({ hash, text: params.content, cause: "step", toolCallId });

      const built = buildFileView({
        absPath: state.stateFilePath,
        includeGit: false,
        maxHashBytes: state.def.files.maxHashBytes,
        stepId: toolCallId,
        toolName: "state_write",
      });
      if (built) state.log.recordFileView(built.view);

      updateStatusBar(ctx);
      const warn =
        bytes > limit
          ? ` WARNING: exceeds target cap (${formatBytes(bytes)} > ${formatBytes(limit)}); prune stale items or wait for compaction.`
          : "";
      return {
        content: [
          {
            type: "text",
            text: `Updated ${state.stateFilePath} (${formatBytes(bytes)} / ${formatBytes(limit)}).${warn}`,
          },
        ],
        details: { path: state.stateFilePath, bytes, limit },
      };
    },
  });

  pi.registerTool({
    name: "catalog_search",
    label: "Search Tools Store",
    description:
      "Search the centralized tools store (~/.pi/agent/tools-catalog.json) and active Pi tools, showing exposure mode, per-agent grant status, and parameter schemas.",
    promptSnippet: "Search centralized tools store and active Pi tools",
    readOnly: true,
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Optional substring filter over tool name/description" })),
    }),
    async execute(_toolCallId, params) {
      const q = (params.query ?? "").trim().toLowerCase();
      const catalog = loadToolsCatalog();
      const activePiTools = new Set(pi.getActiveTools());
      const allPiTools = pi.getAllTools();

      const catMatches = catalog.filter(
        (t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
      );
      const piMatches = allPiTools.filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          (t.description ?? "").toLowerCase().includes(q),
      );

      const lines: string[] = [];
      lines.push(`Centralized catalog tools (${catMatches.length}):`);
      for (const t of catMatches) {
        const grant = isToolGrantedForAgent(state.agentName, t.name);
        const status = grant.granted ? "granted" : `REVOKED(${grant.reason})`;
        lines.push(
          `  - ${t.name} [${t.exposure ?? "codemode"}] (${status}): ${t.description}\n    schema: ${JSON.stringify(t.parameters)}`,
        );
      }

      lines.push("");
      lines.push(`Registered Pi tools (${piMatches.length}, active=${activePiTools.size}):`);
      for (const t of piMatches) {
        const grant = isToolGrantedForAgent(state.agentName, t.name);
        const act = activePiTools.has(t.name) ? "active" : "inactive";
        const g = grant.granted ? "" : " REVOKED";
        lines.push(`  - ${t.name} [${act}${g}]: ${t.description}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { catalogCount: catMatches.length, piCount: piMatches.length },
      };
    },
  });

  pi.registerTool({
    name: "catalog_run",
    label: "Run Catalog Tool",
    description:
      "Execute a granted tool from the centralized tools store (~/.pi/agent/tools-catalog.json) by name and JSON arguments.",
    promptSnippet: "Run a tool from the centralized tools store",
    parameters: Type.Object({
      name: Type.String({ description: "Tool name from catalog_search" }),
      args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Arguments object" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const catalog = loadToolsCatalog();
      const def = catalog.find((t) => t.name === params.name);
      if (!def) {
        return {
          content: [{ type: "text", text: `Catalog tool "${params.name}" not found. Use catalog_search to list available tools.` }],
          isError: true,
          details: {},
        };
      }
      const grant = isToolGrantedForAgent(state.agentName, def.name);
      if (!grant.granted) {
        return {
          content: [{ type: "text", text: `Denied: ${grant.reason}` }],
          isError: true,
          details: {},
        };
      }
      const res = await executeCatalogTool(def, (params.args ?? {}) as Record<string, unknown>, ctx.cwd, signal);
      return {
        content: [{ type: "text", text: res.output }],
        isError: res.isError,
        details: { tool: def.name, exitCode: res.exitCode },
      };
    },
  });

  // Dynamically register centralized catalog tools configured with exposure: "direct"
  for (const catTool of loadToolsCatalog()) {
    if (catTool.exposure !== "direct") continue;
    const dynamicDef: ToolDefinition = {
      name: catTool.name,
      label: catTool.label ?? catTool.name,
      description: catTool.description,
      readOnly: catTool.readOnly,
      parameters: catTool.parameters as any,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const res = await executeCatalogTool(
          catTool,
          (params ?? {}) as Record<string, unknown>,
          ctx.cwd,
          signal,
        );
        return {
          content: [{ type: "text", text: res.output }],
          isError: res.isError,
          details: { catalogTool: catTool.name, exitCode: res.exitCode },
        };
      },
    };
    pi.registerTool(dynamicDef);
  }

  // =========================================================================
  // LIFECYCLE EVENTS
  // =========================================================================

  pi.on("session_start", (event, ctx) => {
    activateSession(ctx, event.reason);
  });

  pi.on("session_shutdown", () => {
    state.log.close();
  });

  pi.on("before_agent_start", (event, ctx) => {
    const nowMs = Date.now();
    state.turnStartedAt = nowMs;
    state.idleContinuesThisTurn = 0;

    // Detect external edits to tracked files + state.md right before each user turn
    if (state.mode === "durable" && state.def) {
      const changes = checkExternalFileChanges({
        log: state.log,
        statePath: state.stateFilePath,
        maxHashBytes: state.def.files.maxHashBytes,
      });
      for (const ch of changes) {
        const disp = displayPath(ch.path, ctx.cwd);
        const when = formatTimeWithRel(ch.mtimeMs, nowMs, state.def.timezone);
        queueNotice(
          "file_changed",
          ch.deleted
            ? `${disp} was deleted outside your steps.`
            : `${disp} was modified outside your steps (${when}).`,
          nowMs,
        );
      }
    } else {
      const changes = checkExternalFileChanges({
        log: state.log,
        statePath: null,
        maxHashBytes: 100 * 1024 * 1024,
      });
      for (const ch of changes) {
        const disp = displayPath(ch.path, ctx.cwd);
        const when = formatTimeWithRel(ch.mtimeMs, nowMs);
        queueNotice(
          "file_changed",
          ch.deleted
            ? `${disp} was deleted outside your steps.`
            : `${disp} was modified outside your steps (${when}).`,
          nowMs,
        );
      }
    }

    // Drain queued notices into this turn's cache-safe tail envelope
    const notices = state.pendingNotices.splice(0, state.pendingNotices.length);
    const lastActivityMs = state.log.getLastEventTs() ?? undefined;
    const launchCwd = process.env.PI_DAFFY_LAUNCH_CWD || undefined;

    const env = renderEnvelope({
      nowMs,
      tz: state.def?.timezone,
      lastActivityMs,
      agentName: state.mode === "durable" ? state.agentName : undefined,
      mode: state.mode,
      launchCwd,
      sessionCwd: ctx.cwd,
      notices,
    });

    const promptPreview = event.prompt.replace(/\s+/g, " ").trim().slice(0, 140);
    state.recentTriggers.unshift({
      ts: nowMs,
      nowFormatted: env.nowFormatted,
      lastActivity: env.lastActivity,
      source: "user",
      promptPreview,
      notices,
      envelopeText: env.text,
    });
    if (state.recentTriggers.length > 30) {
      state.recentTriggers.length = 30;
    }

    state.log.append({
      kind: "turn_started",
      source: "user",
      ts: nowMs,
      turnId: state.turnCount + 1,
      payload: {
        now: env.nowFormatted,
        lastActivity: env.lastActivity ?? null,
        noticesCount: notices.length,
        promptPreview,
      },
      ftsBody: event.prompt,
      ftsLabel: "event",
    });

    // Inject static, cache-safe system prompt sections via systemPromptOptions.sections!
    // These stay byte-identical between compactions so prompt cache prefixes never break.
    if (state.mode === "durable" && state.def && state.stateFilePath) {
      if (!event.systemPromptOptions.sections) {
        event.systemPromptOptions.sections = {};
      }
      event.systemPromptOptions.sections["daffy_identity"] = [
        `<durable_agent name="${state.def.name}" workdir="${state.def.workdir}">`,
        state.def.identity,
        `Working memory file: ${state.stateFilePath} (read with state_read or read; update with state_write or edit; target cap ${formatBytes(state.def.compaction.stateBytes)}).`,
        `Event log & archive search: use log_search / log_tail to recall earlier turns, decisions, file views, or archived facts.`,
        `Centralized tools store: use catalog_search / catalog_run (or codemode) to discover and run catalog tools.`,
        `</durable_agent>`,
      ].join("\n");

      event.systemPromptOptions.sections["daffy_state"] = [
        `<state_snapshot note="snapshotted at session start or last compaction for prompt-cache stability; use state_read if modified since">`,
        state.stateSnapshotText || "(empty)",
        `</state_snapshot>`,
      ].join("\n");
    }

    return {
      message: {
        customType: "daffy-envelope",
        content: env.text,
        display: false,
      },
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    state.toolStartTimes.set(event.toolCallId, Date.now());

    // 1. Per-agent tool grant check
    const grant = isToolGrantedForAgent(state.agentName, event.toolName);
    if (!grant.granted) {
      state.log.append({
        kind: "tool_completed",
        source: "grant",
        toolCallId: event.toolCallId,
        payload: {
          toolName: event.toolName,
          isError: true,
          blocked: true,
          reason: grant.reason,
          durationMs: 0,
        },
      });
      return { block: true, reason: `Denied by agent grant policy: ${grant.reason}` };
    }

    // 2. Daffy file provenance stale-write guard for write / edit
    if (event.toolName === "write" || event.toolName === "edit") {
      const rawPath = typeof input.path === "string" ? input.path : "";
      if (rawPath) {
        const absPath = normalizeToolPath(rawPath, ctx.cwd);
        const requireView = state.def ? state.def.files.requireView : true;
        const maxHashBytes = state.def?.files.maxHashBytes ?? 100 * 1024 * 1024;
        const blockReason = checkWriteGuard({
          log: state.log,
          absPath,
          cwd: ctx.cwd,
          toolName: event.toolName,
          requireView,
          maxHashBytes,
          newContent: typeof input.content === "string" ? input.content : undefined,
          tz: state.def?.timezone,
        });
        if (blockReason) {
          state.log.append({
            kind: "tool_completed",
            source: "file_guard",
            toolCallId: event.toolCallId,
            payload: {
              toolName: event.toolName,
              path: absPath,
              isError: true,
              blocked: true,
              reason: blockReason,
              durationMs: 0,
            },
          });
          return { block: true, reason: blockReason };
        }
      }
    }

    // 3. pre_step gate hooks
    if (state.hooks.pre_step.length > 0) {
      const res = await runPreStepHooks({
        hooks: state.hooks.pre_step,
        defaultTimeoutMs: state.hooks.timeoutMs,
        agentName: state.agentName,
        cwd: ctx.cwd,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input,
        onResult: (r) => state.log.recordHookVerdict(r, event.toolName, event.toolCallId),
      });
      if (res.blocked) {
        state.log.append({
          kind: "tool_completed",
          source: `hook:${res.hook}`,
          toolCallId: event.toolCallId,
          payload: {
            toolName: event.toolName,
            isError: true,
            blocked: true,
            reason: res.reason,
            durationMs: 0,
          },
        });
        return { block: true, reason: res.reason };
      }
    }

    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    const started = state.toolStartTimes.get(event.toolCallId);
    state.toolStartTimes.delete(event.toolCallId);
    const durationMs = started ? Date.now() - started : 0;

    const maxHashBytes = state.def?.files.maxHashBytes ?? 100 * 1024 * 1024;
    const includeGit = state.def?.files.git ?? true;

    let text = extractTextFromContent(event.content);
    let contentModified = false;
    let isError = event.isError;
    let truncated = false;
    let savedOutputPath: string | undefined;

    // 1. post_step gate hooks (secret redaction, etc.)
    if (state.hooks.post_step.length > 0 && text.length > 0) {
      const hookRes = await runPostStepHooks({
        hooks: state.hooks.post_step,
        defaultTimeoutMs: state.hooks.timeoutMs,
        agentName: state.agentName,
        cwd: ctx.cwd,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input,
        outputText: text,
        isError,
        onResult: (r) => state.log.recordHookVerdict(r, event.toolName, event.toolCallId),
      });
      if (hookRes.modified) {
        text = hookRes.outputText;
        contentModified = true;
      }
      if (hookRes.blocked) {
        isError = true;
      }
    }

    // 2. File provenance tracking & read header
    if (!isError && event.toolName === "read") {
      const rawPath = typeof input.path === "string" ? input.path : "";
      if (rawPath) {
        const absPath = normalizeToolPath(rawPath, ctx.cwd);
        const nowMs = Date.now();
        const built = buildFileView({
          absPath,
          includeGit,
          maxHashBytes,
          stepId: event.toolCallId,
          toolName: "read",
          nowMs,
        });
        if (built) {
          state.log.recordFileView(built.view);
          const header = formatReadHeader({
            absPath,
            cwd: ctx.cwd,
            mtimeMs: built.mtimeMs,
            refMs: nowMs,
            git: built.view.git,
            tz: state.def?.timezone,
          });
          text = `${header}\n${text}`;
          contentModified = true;
        }
      }
    } else if (!isError && (event.toolName === "write" || event.toolName === "edit")) {
      const rawPath = typeof input.path === "string" ? input.path : "";
      if (rawPath) {
        const absPath = normalizeToolPath(rawPath, ctx.cwd);
        const built = buildFileView({
          absPath,
          includeGit,
          maxHashBytes,
          stepId: event.toolCallId,
          toolName: event.toolName,
        });
        if (built) {
          state.log.recordFileView(built.view);
          if (state.stateFilePath && absPath === state.stateFilePath) {
            const stateText = readStateText(state.agentName);
            state.log.recordStateChange({
              hash: sha256Text(stateText),
              text: stateText,
              cause: "step",
              toolCallId: event.toolCallId,
            });
          }
        }
      }
    } else if (event.toolName === "bash" || event.toolName === "catalog_run") {
      observeStepFileChanges({
        log: state.log,
        statePath: state.stateFilePath,
        stepId: event.toolCallId,
        toolName: event.toolName,
        maxHashBytes,
      });
    }

    // 3. Tool output spillover hygiene (skip `read` which Pi already bounds cleanly)
    if (event.toolName !== "read" && text.length > 0) {
      const bounded = boundToolOutput({
        text,
        toolName: event.toolName,
        outputsDir: state.outputsDir,
      });
      if (bounded.truncated) {
        text = bounded.text;
        contentModified = true;
        truncated = true;
        savedOutputPath = bounded.savedPath;
      }
    }

    // 4. Record tool completion in SQLite log
    const logSummary =
      event.toolName === "bash" && typeof input.command === "string"
        ? `bash: ${input.command.slice(0, 240)}`
        : `${event.toolName}: ${typeof input.path === "string" ? input.path : JSON.stringify(input).slice(0, 200)}`;
    state.log.append({
      kind: "tool_completed",
      source: "tool",
      toolCallId: event.toolCallId,
      payload: {
        toolName: event.toolName,
        isError,
        blocked: false,
        truncated,
        savedOutputPath: savedOutputPath ?? null,
        durationMs,
        outputBytes: Buffer.byteLength(text, "utf8"),
      },
      ftsBody: `${logSummary}\n${text.slice(0, 2000)}`,
      ftsLabel: "event",
    });

    updateStatusBar(ctx);

    if (!contentModified && isError === event.isError) return undefined;

    // Preserve any non-text blocks (e.g. images) while replacing text blocks cleanly
    const nonText = event.content.filter((c) => c.type !== "text");
    return {
      content: [{ type: "text", text }, ...nonText],
      isError,
    };
  });

  pi.on("before_provider_request", (event) => {
    const metrics = computePayloadMetrics(event.payload);
    const prefixChanged =
      state.lastPrefixHash !== "" && state.lastPrefixHash !== metrics.prefixHash;
    state.lastPrefixHash = metrics.prefixHash;

    let ttlPatched: string | undefined;
    const ttlPref = state.def?.cache.ttl ?? "default";
    let mutated = false;
    if (ttlPref === "5m" || ttlPref === "1h") {
      if (patchAnthropicCacheTtl(event.payload, ttlPref)) {
        ttlPatched = ttlPref;
        mutated = true;
      }
    }

    state.lastPayload = {
      ts: Date.now(),
      ...metrics,
      prefixChanged,
      ttlPatched,
    };

    return mutated ? event.payload : undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    state.turnCount += 1;
    const msg = event.message as any;
    if (msg?.role !== "assistant") return;

    const assistantText = extractTextFromContent(msg.content);
    if (assistantText) state.lastAssistantText = assistantText;

    const usage = msg.usage;
    if (!usage) return;

    const input = Number(usage.input ?? 0);
    const output = Number(usage.output ?? 0);
    const cacheRead = Number(usage.cacheRead ?? 0);
    const cacheWrite = Number(usage.cacheWrite ?? 0);
    const totalTokens = Number(usage.totalTokens ?? input + output + cacheRead + cacheWrite);
    const costTotal = Number(usage.cost?.total ?? 0);
    const denom = input + cacheRead + cacheWrite;
    const hitRate = denom > 0 ? cacheRead / denom : 0;
    const prefixHash = state.lastPayload?.prefixHash ?? "";
    const prefixChanged = state.lastPayload?.prefixChanged ?? false;
    const durationMs = state.turnStartedAt > 0 ? Date.now() - state.turnStartedAt : 0;

    state.lastTurnHitRate = hitRate;

    state.log.recordCacheStat({
      provider: String(msg.provider ?? ctx.model?.provider ?? "unknown"),
      model: String(msg.model ?? ctx.model?.id ?? "unknown"),
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      costTotal,
      hitRate,
      prefixHash,
      prefixChanged,
      stopReason: String(msg.stopReason ?? ""),
      durationMs,
      turnId: event.turnIndex,
    });

    if (assistantText.trim()) {
      state.log.append({
        kind: "assistant_turn",
        source: "model",
        turnId: event.turnIndex,
        payload: {
          model: String(msg.model ?? ""),
          stopReason: String(msg.stopReason ?? ""),
          preview: assistantText.slice(0, 300),
        },
        ftsBody: assistantText,
        ftsLabel: "event",
      });
    }

    // Cache discipline warning on unexpected cache drops
    const warnThreshold = state.def?.cache.warnBelowHitRate ?? 0.4;
    if (state.turnCount > 1 && denom >= 4000 && hitRate < warnThreshold) {
      const cause = prefixChanged
        ? "system/tool prefix changed"
        : "cache expired or provider miss";
      raiseAlert(
        ctx,
        "cache_miss",
        `Cache hit dropped to ${Math.round(hitRate * 100)}% (${cause}; read=${cacheRead}, write=${cacheWrite}, in=${input}).`,
      );
    }

    updateStatusBar(ctx);
  });

  pi.on("model_select", (event) => {
    const from = event.previousModel
      ? `${event.previousModel.provider}/${event.previousModel.id}`
      : "(none)";
    const to = `${event.model.provider}/${event.model.id}`;
    const ts = Date.now();
    state.recentModelSwitches.unshift({ ts, from, to, source: event.source });
    if (state.recentModelSwitches.length > 20) state.recentModelSwitches.length = 20;

    state.log.append({
      kind: "model_switched",
      source: event.source,
      ts,
      payload: { from, to },
    });

    if (event.previousModel && from !== to && event.source !== "restore") {
      queueNotice("model_switched", `Model switched from ${from} to ${to}.`, ts);
    }
  });

  pi.on("cache_warming_decision", (event) => {
    const ts = Date.now();
    state.recentWarmingDecisions.unshift({
      ts,
      shouldWarm: event.shouldWarm,
      reason: event.reason,
    });
    if (state.recentWarmingDecisions.length > 20) state.recentWarmingDecisions.length = 20;

    state.log.append({
      kind: "cache_warming_decision",
      source: "harness",
      ts,
      payload: {
        shouldWarm: event.shouldWarm,
        reason: event.reason,
        idleSeconds: event.idleSeconds,
        estimatedTokens: event.estimatedTokens,
      },
    });
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    if (state.hooks.on_idle.length === 0) return;
    const res = await runOnIdleHooks({
      hooks: state.hooks.on_idle,
      defaultTimeoutMs: state.hooks.timeoutMs,
      agentName: state.agentName,
      cwd: ctx.cwd,
      turnCount: state.turnCount,
      continuesSoFar: state.idleContinuesThisTurn,
      maxContinues: state.hooks.idleMaxContinues,
      lastAssistantText: state.lastAssistantText,
      onResult: (r) => state.log.recordHookVerdict(r),
    });

    if (res.shouldContinue) {
      state.idleContinuesThisTurn += 1;
      const msg = `[on_idle gate "${res.hook}" (${state.idleContinuesThisTurn}/${state.hooks.idleMaxContinues})]: ${res.reason}`;
      if (ctx.hasUI) ctx.ui.notify(msg, "info");
      pi.sendUserMessage(msg, { deliverAs: "followUp" });
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (state.mode !== "durable" || !state.def || !state.stateFilePath) {
      return undefined;
    }
    return runDurableCompaction({
      event,
      ctx,
      def: state.def,
      stateFilePath: state.stateFilePath,
      log: state.log,
      onAlert: (code, text) => raiseAlert(ctx, code, text),
    });
  });

  pi.on("session_compact", (_event, ctx) => {
    refreshStateSnapshot();
    updateStatusBar(ctx);
  });

  // =========================================================================
  // INTERACTIVE SLASH COMMANDS
  // =========================================================================

  pi.registerCommand("inspect", {
    description:
      "Open the 5-primitive observability inspector (context | model | trigger | tools | harness)",
    getArgumentCompletions: (prefix) => {
      const tabs: InspectTab[] = ["context", "model", "trigger", "tools", "harness"];
      const matches = tabs.filter((t) => t.startsWith(prefix.toLowerCase()));
      return matches.length > 0 ? matches.map((t) => ({ value: t, label: t })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      const validTabs: InspectTab[] = ["context", "model", "trigger", "tools", "harness"];
      const initialTab: InspectTab = validTabs.includes(arg as InspectTab)
        ? (arg as InspectTab)
        : "context";
      const snap = buildInspectSnapshot(ctx);
      if (ctx.hasUI) {
        await openInspectOverlay(ctx, snap, initialTab);
      } else {
        process.stdout.write(`${renderTabPlainText(initialTab, snap)}\n`);
      }
    },
  });

  pi.registerCommand("agent", {
    description:
      "Manage & switch durable agents: /agent [list | switch <name> | new <name> [role...] | default <name> | once | info]",
    getArgumentCompletions: (prefix) => {
      const subs = ["list", "switch ", "new ", "default ", "once", "info"];
      const agents = listDurableAgents().map((a) => `switch ${a.name}`);
      const all = [...subs, ...agents].filter((s) => s.startsWith(prefix));
      return all.length > 0 ? all.map((v) => ({ value: v, label: v })) : null;
    },
    handler: async (args, ctx: ExtensionCommandContext) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? "";

      // Interactive picker when called with no arguments
      if (!sub) {
        if (!ctx.hasUI) {
          const list = listDurableAgents();
          process.stdout.write(
            list.map((a) => `${a.isDefault ? "*" : " "} ${a.name}\t${a.role}\t${a.workdir}`).join("\n") + "\n",
          );
          return;
        }
        const agents = listDurableAgents();
        const options = [
          ...agents.map(
            (a) =>
              `${a.name}${a.isDefault ? " (default)" : ""}${a.name === state.agentName && state.mode === "durable" ? " [active]" : ""} — ${a.role}`,
          ),
          "+ Create new durable agent…",
          "○ Start one-off ephemeral session",
        ];
        const chosen = await ctx.ui.select("Switch Durable Agent", options);
        if (!chosen) return;
        if (chosen.startsWith("+ Create")) {
          const name = await ctx.ui.input("New durable agent name (lowercase, digits, hyphens):");
          if (!name) return;
          const err = validateAgentName(name.trim());
          if (err) {
            ctx.ui.notify(err, "error");
            return;
          }
          const role =
            (await ctx.ui.input("Role (optional, Enter for default):"))?.trim() || undefined;
          const ensured = ensureDurableAgent({ name: name.trim(), role, workdir: ctx.cwd });
          await ctx.switchSession(ensured.sessionFile);
          ctx.ui.notify(`Switched to new durable agent "${ensured.def.name}"`, "info");
          return;
        }
        if (chosen.startsWith("○ Start")) {
          process.env.PI_DAFFY_MODE = "once";
          await ctx.newSession();
          ctx.ui.notify("Started one-off ephemeral session", "info");
          return;
        }
        const pickedName = chosen.split(/\s+/)[0];
        if (pickedName) {
          delete process.env.PI_DAFFY_MODE;
          await ctx.switchSession(agentSessionPath(pickedName));
          ctx.ui.notify(`Switched to durable agent "${pickedName}"`, "info");
        }
        return;
      }

      if (sub === "list") {
        const agents = listDurableAgents();
        if (agents.length === 0) {
          ctx.ui.notify("No durable agents yet. Create one with /agent new <name>.", "info");
          return;
        }
        const lines = agents.map((a) => {
          const mark = a.name === state.agentName && state.mode === "durable" ? "●" : " ";
          const defTag = a.isDefault ? " [default]" : "";
          return `${mark} ${a.name}${defTag} (${formatBytes(a.stateBytes)} state) — ${a.role}`;
        });
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (sub === "info") {
        const snap = buildInspectSnapshot(ctx);
        if (ctx.hasUI) await openInspectOverlay(ctx, snap, "harness");
        return;
      }

      if (sub === "once") {
        process.env.PI_DAFFY_MODE = "once";
        await ctx.newSession();
        ctx.ui.notify("Started one-off ephemeral session", "info");
        return;
      }

      if (sub === "new") {
        const name = parts[1];
        if (!name) {
          ctx.ui.notify("Usage: /agent new <name> [role...]", "warning");
          return;
        }
        const err = validateAgentName(name);
        if (err) {
          ctx.ui.notify(err, "error");
          return;
        }
        const role = parts.slice(2).join(" ") || undefined;
        const ensured = ensureDurableAgent({ name, role, workdir: ctx.cwd });
        delete process.env.PI_DAFFY_MODE;
        await ctx.switchSession(ensured.sessionFile);
        ctx.ui.notify(
          `${ensured.created ? "Created and switched" : "Switched"} to durable agent "${name}"`,
          "info",
        );
        return;
      }

      if (sub === "switch") {
        const name = parts[1];
        if (!name) {
          ctx.ui.notify("Usage: /agent switch <name>", "warning");
          return;
        }
        const existing = loadAgentDefinition(name);
        if (!existing) {
          ctx.ui.notify(`Agent "${name}" does not exist. Use /agent new ${name} to create it.`, "error");
          return;
        }
        delete process.env.PI_DAFFY_MODE;
        await ctx.switchSession(agentSessionPath(name));
        ctx.ui.notify(`Switched to durable agent "${name}"`, "info");
        return;
      }

      if (sub === "default") {
        const name = parts[1];
        if (!name) {
          const cfg = loadGlobalConfig();
          ctx.ui.notify(`Default durable agent: ${cfg.defaultAgent}`, "info");
          return;
        }
        const err = validateAgentName(name);
        if (err) {
          ctx.ui.notify(err, "error");
          return;
        }
        ensureDurableAgent({ name, workdir: ctx.cwd });
        saveGlobalConfig({ defaultAgent: name });
        ctx.ui.notify(`Default durable agent set to "${name}"`, "info");
        return;
      }

      ctx.ui.notify("Usage: /agent [list | switch <name> | new <name> [role] | default <name> | once | info]", "warning");
    },
  });

  pi.registerCommand("state", {
    description: "Inspect durable agent working memory: /state [show | path | history | archive]",
    getArgumentCompletions: (prefix) => {
      const subs = ["show", "path", "history", "archive"].filter((s) => s.startsWith(prefix));
      return subs.length > 0 ? subs.map((v) => ({ value: v, label: v })) : null;
    },
    handler: async (args, ctx) => {
      if (state.mode !== "durable" || !state.stateFilePath || !state.def) {
        ctx.ui.notify("Running in one-off mode (no state.md). Switch to a durable agent with /agent.", "warning");
        return;
      }
      const sub = args.trim().toLowerCase() || "show";
      if (sub === "path") {
        ctx.ui.notify(state.stateFilePath, "info");
        return;
      }
      if (sub === "history") {
        const versions = state.log.getRecentStateVersions(15);
        const lines = versions.map(
          (v) =>
            `#${v.version_seq}  ${formatAbsolute(v.ts, state.def?.timezone)}  ${v.cause}  ${formatBytes(v.size)}  ${v.hash.slice(0, 16)}`,
        );
        ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No state versions recorded yet.", "info");
        return;
      }
      if (sub === "archive") {
        const items = state.log.getArchiveItems(15);
        const lines = items.map((a) => {
          const about = a.about_ts ? formatAbsolute(a.about_ts, state.def?.timezone).slice(0, 10) : "undated";
          return `#${a.item_seq} [${about}] ${a.text.replace(/\s+/g, " ").slice(0, 120)}`;
        });
        ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No archive items yet.", "info");
        return;
      }
      const text = readStateText(state.agentName);
      const bytes = Buffer.byteLength(text, "utf8");
      ctx.ui.notify(
        `state.md (${formatBytes(bytes)} / ${formatBytes(state.def.compaction.stateBytes)}):\n\n${text.slice(0, 3000)}`,
        "info",
      );
    },
  });

  pi.registerCommand("log", {
    description: "Query the SQLite event log: /log <query> | /log tail [N]",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "tail" || trimmed.startsWith("tail ")) {
        const n = Number(trimmed.split(/\s+/)[1] ?? 15) || 15;
        const rows = state.log.getEventsRange({ limit: Math.min(50, n) });
        const lines = rows.map(
          (r) =>
            `#${r.seq} ${formatAbsolute(r.ts, state.def?.timezone).slice(5, 16)} [${r.kind}] ${r.payload.slice(0, 90)}`,
        );
        ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "Log is empty.", "info");
        return;
      }
      const hits = state.log.search({ query: trimmed, limit: 10 });
      if (hits.length === 0) {
        ctx.ui.notify(`No log hits for "${trimmed}".`, "info");
        return;
      }
      const lines = hits.map(
        (h) =>
          `#${h.seq} [${h.label}:${h.kind}] ${formatAbsolute(h.ts, state.def?.timezone).slice(5, 16)}: ${h.excerpt.replace(/\s+/g, " ").slice(0, 100)}`,
      );
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("tools", {
    description:
      "Manage centralized tools store & per-agent grants: /tools [list | grant <tool> | revoke <tool> [reason] | clear <tool>]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? "list";

      if (sub === "list") {
        const snap = buildInspectSnapshot(ctx);
        if (ctx.hasUI) await openInspectOverlay(ctx, snap, "tools");
        return;
      }
      if (sub === "grant" && parts[1]) {
        setToolGrant({ agentName: state.agentName, toolName: parts[1], status: "granted" });
        ctx.ui.notify(`Granted "${parts[1]}" for agent "${state.agentName}"`, "info");
        return;
      }
      if (sub === "revoke" && parts[1]) {
        const reason = parts.slice(2).join(" ") || undefined;
        setToolGrant({
          agentName: state.agentName,
          toolName: parts[1],
          status: "revoked",
          reason,
        });
        ctx.ui.notify(`Revoked "${parts[1]}" for agent "${state.agentName}"`, "warning");
        return;
      }
      if (sub === "clear" && parts[1]) {
        const removed = clearToolGrant(state.agentName, parts[1]);
        ctx.ui.notify(
          removed
            ? `Cleared grant override for "${parts[1]}" on "${state.agentName}"`
            : `No override existed for "${parts[1]}"`,
          "info",
        );
        return;
      }
      const summary = getAgentGrantsSummary(state.agentName);
      ctx.ui.notify(
        `Usage: /tools [list | grant <tool> | revoke <tool> [reason] | clear <tool>]\nCurrent agent "${state.agentName}": ${summary.revoked.length} revoked, ${summary.granted.length} explicit grants`,
        "info",
      );
    },
  });

  pi.registerCommand("hooks", {
    description: "Inspect or reload gate hooks: /hooks [list | verdicts | reload]",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase() || "list";
      if (sub === "reload") {
        reloadHooks();
        ctx.ui.notify(
          `Reloaded hooks (${state.hooks.pre_step.length} pre_step, ${state.hooks.post_step.length} post_step, ${state.hooks.on_idle.length} on_idle)`,
          "info",
        );
        return;
      }
      if (sub === "verdicts") {
        const rows = state.log.getRecentHookVerdicts(15);
        const lines = rows.map(
          (v) =>
            `${formatAbsolute(v.ts, state.def?.timezone).slice(5, 16)} [${v.point}] ${v.hook} -> ${v.verdict.toUpperCase()} (${v.tool_name ?? "-"}) ${v.reason}`,
        );
        ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No hook verdicts yet.", "info");
        return;
      }
      const snap = buildInspectSnapshot(ctx);
      if (ctx.hasUI) await openInspectOverlay(ctx, snap, "harness");
    },
  });

  pi.registerCommand("cache", {
    description: "Inspect cache performance or set TTL policy: /cache [status | ttl default|5m|1h]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      if (parts[0] === "ttl" && (parts[1] === "default" || parts[1] === "5m" || parts[1] === "1h")) {
        if (state.mode !== "durable" || !state.def) {
          ctx.ui.notify("TTL setting persists only on durable agents.", "warning");
          return;
        }
        state.def.cache.ttl = parts[1];
        saveAgentDefinition(state.def);
        ctx.ui.notify(`Cache TTL for "${state.def.name}" set to "${parts[1]}"`, "info");
        return;
      }
      const snap = buildInspectSnapshot(ctx);
      if (ctx.hasUI) await openInspectOverlay(ctx, snap, "model");
    },
  });
}
