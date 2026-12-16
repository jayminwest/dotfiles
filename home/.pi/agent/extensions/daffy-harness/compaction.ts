/**
 * Daffy-style anti-drift compaction (`spec/core/compaction.md`, `spec/core/state.md`).
 *
 * Separates medium-term working memory (`state.md`, edited cleanly with dated entries
 * and size cap) + long-term append-only `<archive>` items (searchable via `log_search`)
 * from a strictly short-term `<handoff>` labeled as generated text (R16).
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import {
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  convertToLlm,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";
import { atomicWriteFile, readStateText, sha256Text } from "./agents.ts";
import type { AgentLog } from "./log.ts";
import { formatAbsolute, formatBytes, parseIsoDate } from "./timefmt.ts";
import type { AgentDefinition } from "./types.ts";

export interface ParsedCompaction {
  stateUpdate: string | null;
  archive: Array<{ text: string; aboutMs: number | null; rawAbout?: string }>;
  handoff: string;
}

export interface ValidationFailure {
  error: string;
  onlyStateOverCap: boolean;
  parsed?: ParsedCompaction;
  stateBytes?: number;
}

interface XmlBlock {
  attr?: string;
  body: string | null;
}

function extractBlocks(text: string, tag: string): XmlBlock[] {
  const results: XmlBlock[] = [];
  const openRe = new RegExp(`<${tag}(?:\\s+about="([^"]*)")?\\s*>`, "gi");
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text)) !== null) {
    const startAfterOpen = openRe.lastIndex;
    const closeTag = `</${tag}>`;
    const closeIdx = text.toLowerCase().indexOf(closeTag.toLowerCase(), startAfterOpen);
    if (closeIdx === -1) {
      results.push({ attr: match[1], body: null });
      break;
    }
    results.push({
      attr: match[1],
      body: text.slice(startAfterOpen, closeIdx),
    });
    openRe.lastIndex = closeIdx + closeTag.length;
  }
  return results;
}

export function validateCompactionOutput(opts: {
  text: string;
  currentState: string;
  stateBytesLimit: number;
  handoffBytesLimit: number;
}): { ok: true; parsed: ParsedCompaction; finalState: string; finalStateBytes: number } | { ok: false; failure: ValidationFailure } {
  const problems: string[] = [];
  const archive: Array<{ text: string; aboutMs: number | null; rawAbout?: string }> = [];

  for (const block of extractBlocks(opts.text, "archive")) {
    if (block.body === null) {
      problems.push("an <archive> block is missing its closing </archive> tag");
      continue;
    }
    let aboutMs: number | null = null;
    if (block.attr !== undefined && block.attr.trim() !== "") {
      aboutMs = parseIsoDate(block.attr);
      if (aboutMs === null) {
        problems.push(`archive about="${block.attr}" is not a valid ISO 8601 date or date-time`);
      }
    }
    const body = block.body.trim();
    if (body) {
      archive.push({ text: body, aboutMs, rawAbout: block.attr });
    }
  }

  const stateBlocks = extractBlocks(opts.text, "state_update");
  let stateUpdate: string | null = null;
  if (stateBlocks.length > 1) {
    problems.push(`found ${stateBlocks.length} <state_update> blocks; emit at most one`);
  } else if (stateBlocks.length === 1) {
    if (stateBlocks[0].body === null) {
      problems.push("<state_update> is missing its closing </state_update> tag");
    } else {
      stateUpdate = `${stateBlocks[0].body.trim()}\n`;
    }
  }

  const handoffBlocks = extractBlocks(opts.text, "handoff");
  let handoff = "";
  if (handoffBlocks.length === 0) {
    problems.push("missing <handoff> block; include exactly one");
  } else if (handoffBlocks.length > 1) {
    problems.push(`found ${handoffBlocks.length} <handoff> blocks; include exactly one`);
  } else if (handoffBlocks[0].body === null) {
    problems.push("<handoff> is missing its closing </handoff> tag");
  } else {
    handoff = handoffBlocks[0].body.trim();
    if (!handoff) {
      problems.push("<handoff> block is empty");
    } else {
      const hBytes = Buffer.byteLength(handoff, "utf8");
      if (hBytes > opts.handoffBytesLimit) {
        problems.push(
          `handoff is ${hBytes} bytes; limit is ${opts.handoffBytesLimit} bytes`,
        );
      }
    }
  }

  const parseOk = problems.length === 0;
  const finalState = stateUpdate !== null ? stateUpdate : opts.currentState;
  const finalStateBytes = Buffer.byteLength(finalState, "utf8");
  const stateOver = finalStateBytes > opts.stateBytesLimit;
  if (stateOver) {
    problems.push(
      `state.md is ${finalStateBytes} bytes; limit is ${opts.stateBytesLimit} bytes (prune stale items or move them to <archive>)`,
    );
  }

  if (problems.length === 0) {
    return {
      ok: true,
      parsed: { stateUpdate, archive, handoff },
      finalState,
      finalStateBytes,
    };
  }

  return {
    ok: false,
    failure: {
      error: `Your compaction output failed validation: ${problems.join("; ")}. Fix every issue and return the full structured XML blocks again.`,
      onlyStateOverCap: parseOk && stateOver,
      parsed: parseOk ? { stateUpdate, archive, handoff } : undefined,
      stateBytes: finalStateBytes,
    },
  };
}

export function buildCompactionSummaryText(opts: {
  handoff: string;
  statePath: string;
  stateBytes: number;
  stateBytesLimit: number;
  archiveCount: number;
  stateUpdated: boolean;
}): string {
  const parts = [
    `Handoff from the last compaction (generated text, not a source of facts):`,
    ``,
    opts.handoff,
    ``,
    `[state.md ${opts.stateUpdated ? "updated" : "unchanged"}: ${formatBytes(opts.stateBytes)} / ${formatBytes(opts.stateBytesLimit)} (${opts.statePath}) · ${opts.archiveCount} archive item(s) added · use log_search for earlier history]`,
  ];
  return parts.join("\n");
}

function buildCompactionPrompt(opts: {
  def: AgentDefinition;
  currentState: string;
  previousSummary?: string;
  conversationText: string;
  customInstructions?: string;
  nowMs: number;
}): string {
  const stateBytes = Buffer.byteLength(opts.currentState, "utf8");
  const today = formatAbsolute(opts.nowMs, opts.def.timezone, true);
  const customSection = opts.customInstructions?.trim()
    ? `\nOperator compaction focus:\n${opts.customInstructions.trim()}\n`
    : "";
  const prevSection = opts.previousSummary?.trim()
    ? `\nPrevious compaction handoff (generated, for reference only):\n${opts.previousSummary.trim()}\n`
    : "";

  return `Compaction for durable agent "${opts.def.name}" at ${today}.
When compaction finishes, this agent's context restarts from state.md (snapshotted into the system prefix), your short-term <handoff>, and the most recent kept turns. The full event log remains searchable via log_search.

Do these four steps:
1. Update state.md inside a <state_update>...</state_update> block: add durable current knowledge, active work, and key decisions; prune finished or stale items; give every entry the ISO date (YYYY-MM-DD) it was added or last confirmed. Keep state.md under ${opts.def.compaction.stateBytes} bytes. (If state.md needs no changes, omit <state_update>.)
2. Move items that are still true/valuable historically but not needed every turn into <archive about="YYYY-MM-DD">...</archive> blocks (zero or more).
3. Write exactly one <handoff>...</handoff> block of at most ${opts.def.compaction.handoffBytes} bytes: strictly short-term — what you were in the middle of, exact file paths/symbols/errors in flight, and immediate next steps. Do NOT repeat facts already in state.md.
4. Return ONLY the structured XML blocks (any prose outside blocks is ignored):

<state_update>
...complete updated state.md content...
</state_update>
<archive about="2026-01-15">one durable historical fact or resolved decision</archive>
<handoff>what we were in the middle of and exact next steps</handoff>
${customSection}${prevSection}
<current_state bytes="${stateBytes}" limit="${opts.def.compaction.stateBytes}">
${opts.currentState || "(empty)"}
</current_state>

<conversation_to_compact>
${opts.conversationText}
</conversation_to_compact>`;
}

export async function runDurableCompaction(opts: {
  event: SessionBeforeCompactEvent;
  ctx: ExtensionContext;
  def: AgentDefinition;
  stateFilePath: string;
  log: AgentLog;
  onAlert: (code: string, text: string) => void;
}): Promise<SessionBeforeCompactResult | undefined> {
  const { event, ctx, def, stateFilePath, log } = opts;
  if (!def.compaction.structured) return undefined;

  const model = ctx.model;
  if (!model) return undefined;

  const { preparation, customInstructions, reason, signal } = event;
  const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  if (allMessages.length === 0) return undefined;

  const nowMs = Date.now();
  log.append({
    kind: "compaction_started",
    source: "compaction",
    ts: nowMs,
    payload: {
      reason,
      tokensBefore: preparation.tokensBefore,
      model: `${model.provider}/${model.id}`,
      messagesCount: allMessages.length,
    },
  });

  const currentState = readStateText(def.name);
  const conversationText = serializeConversation(convertToLlm(allMessages));
  const promptText = buildCompactionPrompt({
    def,
    currentState,
    previousSummary: preparation.previousSummary,
    conversationText,
    customInstructions,
    nowMs,
  });

  const messages: Array<{
    role: "user" | "assistant";
    content: Array<{ type: "text"; text: string }>;
    timestamp: number;
  }> = [
    {
      role: "user",
      content: [{ type: "text", text: promptText }],
      timestamp: Date.now(),
    },
  ];

  let totalUsage:
    | {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        totalTokens: number;
        cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
      }
    | undefined;

  const accumulateUsage = (u: typeof totalUsage) => {
    if (!u) return;
    if (!totalUsage) {
      totalUsage = { ...u, cost: { ...u.cost } };
      return;
    }
    totalUsage.input += u.input;
    totalUsage.output += u.output;
    totalUsage.cacheRead += u.cacheRead;
    totalUsage.cacheWrite += u.cacheWrite;
    totalUsage.totalTokens += u.totalTokens;
    totalUsage.cost.input += u.cost.input;
    totalUsage.cost.output += u.cost.output;
    totalUsage.cost.cacheRead += u.cost.cacheRead;
    totalUsage.cost.cacheWrite += u.cost.cacheWrite;
    totalUsage.cost.total += u.cost.total;
  };

  try {
    let accepted: { parsed: ParsedCompaction; finalState: string; finalStateBytes: number; stateOverCap: boolean } | null = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal.aborted) return undefined;
      const response = await ctx.modelRegistry.complete(
        model,
        { messages: messages as any },
        {
          maxTokens: Math.min(model.maxTokens || 16384, 16384),
          signal,
          cacheRetention: "none",
          sessionId: uuidv7(),
        },
      );
      accumulateUsage(response.usage as typeof totalUsage);

      const text = response.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");

      const checked = validateCompactionOutput({
        text,
        currentState,
        stateBytesLimit: def.compaction.stateBytes,
        handoffBytesLimit: def.compaction.handoffBytes,
      });

      if (checked.ok) {
        accepted = {
          parsed: checked.parsed,
          finalState: checked.finalState,
          finalStateBytes: checked.finalStateBytes,
          stateOverCap: false,
        };
        break;
      }

      if (attempt === 1) {
        messages.push({
          role: "assistant",
          content: [{ type: "text", text }],
          timestamp: Date.now(),
        });
        messages.push({
          role: "user",
          content: [{ type: "text", text: checked.failure.error }],
          timestamp: Date.now(),
        });
        continue;
      }

      // Second attempt: allow completion if ONLY state.md is over cap (Daffy core/compaction.md)
      if (checked.failure.onlyStateOverCap && checked.failure.parsed) {
        const finalState = checked.failure.parsed.stateUpdate ?? currentState;
        accepted = {
          parsed: checked.failure.parsed,
          finalState,
          finalStateBytes: checked.failure.stateBytes ?? Buffer.byteLength(finalState, "utf8"),
          stateOverCap: true,
        };
        break;
      }

      log.append({
        kind: "compaction_failed",
        source: "compaction",
        payload: { reason, error: checked.failure.error },
      });
      if (ctx.hasUI) {
        ctx.ui.notify(`Daffy compaction parse failed; falling back to default Pi compaction`, "warning");
      }
      return undefined;
    }

    if (!accepted) return undefined;

    const stateUpdated =
      accepted.parsed.stateUpdate !== null && accepted.finalState !== currentState;
    if (stateUpdated) {
      atomicWriteFile(stateFilePath, accepted.finalState);
    }

    const stateHash = sha256Text(accepted.finalState);
    const { compactionSeq, archiveSeqs } = log.recordCompaction({
      reason,
      tokensBefore: preparation.tokensBefore,
      firstKeptEntryId: preparation.firstKeptEntryId,
      handoff: accepted.parsed.handoff,
      archiveItems: accepted.parsed.archive.map((a) => ({ text: a.text, aboutMs: a.aboutMs })),
      stateHash,
      stateText: accepted.finalState,
      stateBytes: accepted.finalStateBytes,
      keepTrackedPaths: [stateFilePath],
    });

    if (accepted.stateOverCap) {
      opts.onAlert(
        "state_over_cap",
        `state.md is ${formatBytes(accepted.finalStateBytes)} after compaction (limit ${formatBytes(def.compaction.stateBytes)}).`,
      );
    }

    const summary = buildCompactionSummaryText({
      handoff: accepted.parsed.handoff,
      statePath: stateFilePath,
      stateBytes: accepted.finalStateBytes,
      stateBytesLimit: def.compaction.stateBytes,
      archiveCount: archiveSeqs.length,
      stateUpdated,
    });

    return {
      compaction: {
        summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: totalUsage,
        details: {
          daffyCompactionSeq: compactionSeq,
          stateUpdated,
          stateBytes: accepted.finalStateBytes,
          archiveCount: archiveSeqs.length,
          readFiles: [...preparation.fileOps.read],
          modifiedFiles: [...preparation.fileOps.edited, ...preparation.fileOps.written],
        },
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.append({
      kind: "compaction_failed",
      source: "compaction",
      payload: { reason, error: msg },
    });
    return undefined;
  }
}
