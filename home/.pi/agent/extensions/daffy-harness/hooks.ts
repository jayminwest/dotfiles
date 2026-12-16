/**
 * Daffy-style Gate Hooks (`spec/core/hooks.md`):
 *   - pre_step  (before tool_call)         -> allow | block
 *   - post_step (after tool_result)        -> allow | replace | block
 *   - on_idle   (agent_before_settle)      -> allow | continue (capped by idleMaxContinues)
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { piAgentDir, sha256Text } from "./agents.ts";
import type {
  AgentHooksOverrides,
  GateHookDef,
  HookEvalResult,
  HookPoint,
  HookVerdictKind,
  HooksFileConfig,
} from "./types.ts";

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github_pat", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g },
  { name: "github_fine_pat", re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: "slack_token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openai_key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g },
  {
    name: "private_key",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
  },
];

export function redactSecrets(text: string): { redacted: string; count: number; kinds: string[] } {
  let out = text;
  let count = 0;
  const kinds = new Set<string>();

  for (const pat of SECRET_PATTERNS) {
    pat.re.lastIndex = 0;
    out = out.replace(pat.re, () => {
      count += 1;
      kinds.add(pat.name);
      return `[REDACTED:${pat.name}]`;
    });
  }

  return { redacted: out, count, kinds: [...kinds] };
}

export function loadHooksConfig(agentOverrides?: AgentHooksOverrides): {
  timeoutMs: number;
  idleMaxContinues: number;
  pre_step: GateHookDef[];
  post_step: GateHookDef[];
  on_idle: GateHookDef[];
  loadedFrom: string | null;
} {
  const filePath = path.join(piAgentDir(), "hooks.json");
  let base: HooksFileConfig = {};
  let loadedFrom: string | null = null;

  try {
    if (fs.existsSync(filePath)) {
      base = JSON.parse(fs.readFileSync(filePath, "utf8")) as HooksFileConfig;
      loadedFrom = filePath;
    }
  } catch {
    base = {};
  }

  const disabled = new Set(agentOverrides?.disabled ?? []);
  const filterEnabled = (list: GateHookDef[] | undefined) =>
    (list ?? []).filter((h) => h.enabled !== false && !disabled.has(h.name));

  return {
    timeoutMs: base.timeoutMs ?? 5000,
    idleMaxContinues: agentOverrides?.idleMaxContinues ?? base.idleMaxContinues ?? 3,
    pre_step: [
      ...filterEnabled(base.pre_step),
      ...filterEnabled(agentOverrides?.pre_step),
    ],
    post_step: [
      ...filterEnabled(base.post_step),
      ...filterEnabled(agentOverrides?.post_step),
    ],
    on_idle: [
      ...filterEnabled(base.on_idle),
      ...filterEnabled(agentOverrides?.on_idle),
    ],
    loadedFrom,
  };
}

function matchesHook(
  hook: GateHookDef,
  toolName: string | undefined,
  toolInput: Record<string, unknown> | undefined,
): boolean {
  const m = hook.match;
  if (!m) return true;
  if (m.tools && m.tools.length > 0) {
    if (!toolName || !m.tools.includes(toolName)) return false;
  }
  if (m.commandRegex) {
    const cmd = typeof toolInput?.command === "string" ? toolInput.command : "";
    try {
      if (!new RegExp(m.commandRegex, "i").test(cmd)) return false;
    } catch {
      return false;
    }
  }
  if (m.pathRegex) {
    const p = typeof toolInput?.path === "string" ? toolInput.path : "";
    try {
      if (!new RegExp(m.pathRegex, "i").test(p)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function runExternalHook(
  cmd: string[],
  stdinPayload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ verdict: HookVerdictKind; reason?: string; output?: string }> {
  return new Promise((resolve, reject) => {
    const [exe, ...args] = cmd;
    const child = spawn(exe, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`hook timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`hook exited ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      const trimmed = stdout.trim();
      if (!trimmed) {
        resolve({ verdict: "allow" });
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as { verdict?: string; reason?: string; output?: string };
        const v = (parsed.verdict ?? "allow") as HookVerdictKind;
        if (!["allow", "block", "replace", "continue"].includes(v)) {
          reject(new Error(`invalid hook verdict "${v}"`));
          return;
        }
        resolve({ verdict: v, reason: parsed.reason, output: parsed.output });
      } catch (err) {
        reject(new Error(`invalid hook JSON: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

    try {
      child.stdin.write(JSON.stringify(stdinPayload));
      child.stdin.end();
    } catch {
      // ignore broken pipe
    }
  });
}

async function evaluateOneHook(opts: {
  point: HookPoint;
  hook: GateHookDef;
  payload: Record<string, unknown>;
  defaultTimeoutMs: number;
}): Promise<HookEvalResult> {
  const { point, hook, payload } = opts;
  const started = Date.now();
  const timeoutMs = hook.timeoutMs ?? opts.defaultTimeoutMs;
  const fallbackVerdict: HookVerdictKind =
    hook.onError ?? (point === "pre_step" ? "block" : "allow");

  try {
    // 1. Built-in rule presets
    if (hook.builtin === "redact-secrets" && point === "post_step") {
      const output = typeof payload.output === "string" ? payload.output : "";
      const res = redactSecrets(output);
      if (res.count > 0) {
        return {
          hook: hook.name,
          point,
          verdict: "replace",
          reason: `redacted ${res.count} secret(s) (${res.kinds.join(", ")})`,
          output: res.redacted,
          replacedHash: sha256Text(output),
          durationMs: Date.now() - started,
        };
      }
      return {
        hook: hook.name,
        point,
        verdict: "allow",
        reason: "",
        durationMs: Date.now() - started,
      };
    }

    // 2. Declarative blockPattern
    if (hook.blockPattern) {
      const re = new RegExp(hook.blockPattern, "i");
      const inputObj = (payload.input ?? {}) as Record<string, unknown>;
      const target =
        typeof inputObj.command === "string"
          ? inputObj.command
          : typeof inputObj.path === "string"
            ? inputObj.path
            : typeof payload.output === "string"
              ? payload.output
              : JSON.stringify(inputObj);
      if (re.test(target)) {
        return {
          hook: hook.name,
          point,
          verdict: "block",
          reason: hook.blockReason || `blocked by hook "${hook.name}"`,
          durationMs: Date.now() - started,
        };
      }
      return {
        hook: hook.name,
        point,
        verdict: "allow",
        reason: "",
        durationMs: Date.now() - started,
      };
    }

    // 3. Inline JS hook
    if (hook.js) {
      const fn = new Function("input", `"use strict";\n${hook.js}`) as (
        input: Record<string, unknown>,
      ) => { verdict?: HookVerdictKind; reason?: string; output?: string } | undefined;
      const out = fn(payload) ?? { verdict: "allow" };
      const verdict: HookVerdictKind = out.verdict ?? "allow";
      return {
        hook: hook.name,
        point,
        verdict,
        reason: out.reason ?? "",
        output: out.output,
        replacedHash:
          verdict === "replace" && typeof payload.output === "string"
            ? sha256Text(payload.output)
            : undefined,
        durationMs: Date.now() - started,
      };
    }

    // 4. External command hook
    if (hook.cmd && hook.cmd.length > 0) {
      const out = await runExternalHook(hook.cmd, payload, timeoutMs);
      return {
        hook: hook.name,
        point,
        verdict: out.verdict,
        reason: out.reason ?? "",
        output: out.output,
        replacedHash:
          out.verdict === "replace" && typeof payload.output === "string"
            ? sha256Text(payload.output)
            : undefined,
        durationMs: Date.now() - started,
      };
    }

    return {
      hook: hook.name,
      point,
      verdict: "allow",
      reason: "",
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      hook: hook.name,
      point,
      verdict: fallbackVerdict,
      reason: fallbackVerdict === "block" ? `hook "${hook.name}" error: ${msg}` : "",
      durationMs: Date.now() - started,
      error: msg,
    };
  }
}

export async function runPreStepHooks(opts: {
  hooks: GateHookDef[];
  defaultTimeoutMs: number;
  agentName: string;
  cwd: string;
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  onResult: (res: HookEvalResult) => void;
}): Promise<{ blocked: boolean; reason?: string; hook?: string }> {
  for (const hook of opts.hooks) {
    if (!matchesHook(hook, opts.toolName, opts.input)) continue;
    const res = await evaluateOneHook({
      point: "pre_step",
      hook,
      defaultTimeoutMs: opts.defaultTimeoutMs,
      payload: {
        point: "pre_step",
        agent: opts.agentName,
        cwd: opts.cwd,
        toolName: opts.toolName,
        toolCallId: opts.toolCallId,
        input: opts.input,
      },
    });
    opts.onResult(res);
    if (res.verdict === "block") {
      return {
        blocked: true,
        hook: hook.name,
        reason: res.reason || `Blocked by pre_step hook "${hook.name}".`,
      };
    }
  }
  return { blocked: false };
}

export async function runPostStepHooks(opts: {
  hooks: GateHookDef[];
  defaultTimeoutMs: number;
  agentName: string;
  cwd: string;
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  outputText: string;
  isError: boolean;
  onResult: (res: HookEvalResult) => void;
}): Promise<{ modified: boolean; outputText: string; blocked: boolean; reason?: string }> {
  let currentText = opts.outputText;
  let modified = false;

  for (const hook of opts.hooks) {
    if (!matchesHook(hook, opts.toolName, opts.input)) continue;
    const res = await evaluateOneHook({
      point: "post_step",
      hook,
      defaultTimeoutMs: opts.defaultTimeoutMs,
      payload: {
        point: "post_step",
        agent: opts.agentName,
        cwd: opts.cwd,
        toolName: opts.toolName,
        toolCallId: opts.toolCallId,
        input: opts.input,
        output: currentText,
        isError: opts.isError,
      },
    });
    opts.onResult(res);

    if (res.verdict === "replace" && typeof res.output === "string") {
      currentText = res.output;
      modified = true;
    } else if (res.verdict === "block") {
      const reason = res.reason || `Output blocked by post_step hook "${hook.name}".`;
      return {
        modified: true,
        outputText: `[post_step hook "${hook.name}" blocked tool output: ${reason}]`,
        blocked: true,
        reason,
      };
    }
  }

  return { modified, outputText: currentText, blocked: false };
}

export async function runOnIdleHooks(opts: {
  hooks: GateHookDef[];
  defaultTimeoutMs: number;
  agentName: string;
  cwd: string;
  turnCount: number;
  continuesSoFar: number;
  maxContinues: number;
  lastAssistantText: string;
  onResult: (res: HookEvalResult) => void;
}): Promise<{ shouldContinue: boolean; reason?: string; hook?: string }> {
  if (opts.hooks.length === 0) return { shouldContinue: false };
  if (opts.continuesSoFar >= opts.maxContinues) return { shouldContinue: false };

  for (const hook of opts.hooks) {
    const res = await evaluateOneHook({
      point: "on_idle",
      hook,
      defaultTimeoutMs: opts.defaultTimeoutMs,
      payload: {
        point: "on_idle",
        agent: opts.agentName,
        cwd: opts.cwd,
        turnCount: opts.turnCount,
        continuesSoFar: opts.continuesSoFar,
        maxContinues: opts.maxContinues,
        lastAssistantText: opts.lastAssistantText,
      },
    });
    opts.onResult(res);

    if (res.verdict === "continue") {
      return {
        shouldContinue: true,
        hook: hook.name,
        reason: res.reason || `on_idle hook "${hook.name}" requested follow-up verification.`,
      };
    }
  }
  return { shouldContinue: false };
}
