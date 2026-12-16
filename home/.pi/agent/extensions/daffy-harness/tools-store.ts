/**
 * Centralized Tools Store, per-agent grants/revocations, codemode discovery,
 * and Daffy-style tool output spillover/truncation (`spec/core/tools.md`, `spec/core/log.md`).
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile, durableRootDir, piAgentDir } from "./agents.ts";
import { formatBytes } from "./timefmt.ts";
import type { AgentGrantsFile, CatalogToolDef, ToolsCatalogFile } from "./types.ts";

export function catalogPath(): string {
  return path.join(piAgentDir(), "tools-catalog.json");
}

export function localCatalogPath(): string {
  return path.join(piAgentDir(), "tools-catalog.local.json");
}

export function grantsPath(): string {
  return path.join(durableRootDir(), "grants.json");
}

export function loadToolsCatalog(): CatalogToolDef[] {
  const byName = new Map<string, CatalogToolDef>();
  for (const p of [catalogPath(), localCatalogPath()]) {
    try {
      if (!fs.existsSync(p)) continue;
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<ToolsCatalogFile>;
      for (const t of parsed.tools ?? []) {
        if (t && typeof t.name === "string" && Array.isArray(t.command) && t.command.length > 0) {
          byName.set(t.name, {
            ...t,
            exposure: t.exposure ?? "codemode",
            parameters: t.parameters ?? { type: "object", properties: {} },
          });
        }
      }
    } catch {
      // ignore malformed catalog file
    }
  }
  return [...byName.values()];
}

export function loadGrants(): AgentGrantsFile {
  const p = grantsPath();
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<AgentGrantsFile>;
      return { agents: parsed.agents ?? {} };
    }
  } catch {
    // ignore
  }
  return { agents: {} };
}

export function saveGrants(grants: AgentGrantsFile): void {
  atomicWriteFile(grantsPath(), `${JSON.stringify(grants, null, 2)}\n`);
}

export function isToolGrantedForAgent(
  agentName: string,
  toolName: string,
): { granted: boolean; reason?: string } {
  const grants = loadGrants();
  const entry = grants.agents[agentName];
  if (!entry) return { granted: true };

  const rec = entry.tools?.[toolName];
  if (rec) {
    if (rec.status === "revoked") {
      return {
        granted: false,
        reason: rec.reason || `tool "${toolName}" is revoked for agent "${agentName}"`,
      };
    }
    return { granted: true };
  }

  if (entry.allowlistOnly) {
    return {
      granted: false,
      reason: `agent "${agentName}" is in allowlist-only mode and "${toolName}" is not granted`,
    };
  }
  return { granted: true };
}

export function setToolGrant(opts: {
  agentName: string;
  toolName: string;
  status: "granted" | "revoked";
  reason?: string;
}): void {
  const grants = loadGrants();
  if (!grants.agents[opts.agentName]) {
    grants.agents[opts.agentName] = { tools: {} };
  }
  grants.agents[opts.agentName].tools[opts.toolName] = {
    status: opts.status,
    updatedAt: new Date().toISOString(),
    reason: opts.reason,
  };
  saveGrants(grants);
}

export function clearToolGrant(agentName: string, toolName: string): boolean {
  const grants = loadGrants();
  const entry = grants.agents[agentName];
  if (!entry?.tools?.[toolName]) return false;
  delete entry.tools[toolName];
  saveGrants(grants);
  return true;
}

export function getAgentGrantsSummary(agentName: string): {
  allowlistOnly: boolean;
  granted: string[];
  revoked: Array<{ tool: string; reason?: string }>;
} {
  const grants = loadGrants();
  const entry = grants.agents[agentName];
  if (!entry) return { allowlistOnly: false, granted: [], revoked: [] };
  const granted: string[] = [];
  const revoked: Array<{ tool: string; reason?: string }> = [];
  for (const [tool, rec] of Object.entries(entry.tools ?? {})) {
    if (rec.status === "revoked") revoked.push({ tool, reason: rec.reason });
    else granted.push(tool);
  }
  return { allowlistOnly: Boolean(entry.allowlistOnly), granted, revoked };
}

/**
 * Execute a declarative command tool from the centralized tools store.
 */
export async function executeCatalogTool(
  tool: CatalogToolDef,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ output: string; isError: boolean; exitCode: number | null }> {
  const renderedArgv = tool.command.map((part) =>
    part.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_m, key: string) => {
      const val = args[key];
      return val === undefined || val === null ? "" : String(val);
    }),
  );

  const [exe, ...argv] = renderedArgv;
  const timeoutMs = tool.timeoutMs ?? 30_000;

  return new Promise((resolve) => {
    const child = spawn(exe, argv, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const combined = [stdout.trimEnd(), stderr.trimEnd(), errMsg ?? ""]
        .filter((s) => s.length > 0)
        .join("\n");
      resolve({
        output: combined || `(exit ${code ?? "?"})`,
        isError: Boolean(errMsg) || (code !== null && code !== 0),
        exitCode: code,
      });
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      finish(null, "aborted");
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null, `tool "${tool.name}" timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));

    if (tool.stdinJson) {
      try {
        child.stdin.write(JSON.stringify(args));
      } catch {
        // ignore
      }
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
  });
}

export interface SpilloverResult {
  truncated: boolean;
  text: string;
  savedPath?: string;
  originalBytes: number;
  originalLines: number;
}

/**
 * Bound large tool outputs cleanly with head+tail preservation and a Daffy-style
 * cut marker pointing to the full saved output file.
 */
export function boundToolOutput(opts: {
  text: string;
  toolName: string;
  outputsDir: string | null;
  maxBytes?: number;
  maxLines?: number;
  headLines?: number;
  tailLines?: number;
}): SpilloverResult {
  const maxBytes = opts.maxBytes ?? 32 * 1024;
  const maxLines = opts.maxLines ?? 350;
  const headLines = opts.headLines ?? 160;
  const tailLines = opts.tailLines ?? 80;

  const originalBytes = Buffer.byteLength(opts.text, "utf8");
  const lines = opts.text.split("\n");
  const originalLines = lines.length;

  if (originalBytes <= maxBytes && originalLines <= maxLines) {
    return {
      truncated: false,
      text: opts.text,
      originalBytes,
      originalLines,
    };
  }

  const targetDir = opts.outputsDir || path.join(os.tmpdir(), "daffy-pi-outputs");
  let savedPath: string | undefined;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const safeTool = opts.toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `${Date.now()}-${safeTool}-${Math.random().toString(16).slice(2, 6)}.txt`;
    savedPath = path.join(targetDir, filename);
    fs.writeFileSync(savedPath, opts.text, "utf8");
  } catch {
    savedPath = undefined;
  }

  let body: string;
  if (originalLines > headLines + tailLines + 5) {
    const head = lines.slice(0, headLines).join("\n");
    const tail = lines.slice(-tailLines).join("\n");
    body = `${head}\n\n… [truncated ${originalLines - headLines - tailLines} middle lines (${formatBytes(originalBytes)} total)${savedPath ? `; full output: ${savedPath}` : ""}] …\n\n${tail}`;
  } else {
    const half = Math.floor(maxBytes / 2) - 256;
    const head = opts.text.slice(0, half);
    const tail = opts.text.slice(-half);
    body = `${head}\n\n… [truncated ${formatBytes(originalBytes)} -> ${formatBytes(maxBytes)}${savedPath ? `; full output: ${savedPath}` : ""}] …\n\n${tail}`;
  }

  return {
    truncated: true,
    text: body,
    savedPath,
    originalBytes,
    originalLines,
  };
}
