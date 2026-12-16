/**
 * Durable agent registry & filesystem storage (`~/.pi/agent/durable/`).
 *
 * Layout:
 *   ~/.pi/agent/durable/
 *     config.json                # { defaultAgent: "main" }
 *     grants.json                # per-agent tool grants/revocations
 *     agents/<name>/
 *       agent.json               # AgentDefinition
 *       state.md                 # medium-term working memory (normal file)
 *       agent.db                 # append-only SQLite event log + FTS5 + projections
 *       session.jsonl            # Pi v3 session file for this durable agent
 *       outputs/                 # full outputs of truncated tool calls
 */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentDefinition, DurableGlobalConfig } from "./types.ts";

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function durableRootDir(): string {
  return path.join(piAgentDir(), "durable");
}

export function durableAgentsDir(): string {
  return path.join(durableRootDir(), "agents");
}

export function durableConfigPath(): string {
  return path.join(durableRootDir(), "config.json");
}

export function agentDir(name: string): string {
  return path.join(durableAgentsDir(), name);
}

export function agentDefPath(name: string): string {
  return path.join(agentDir(name), "agent.json");
}

export function agentStatePath(name: string): string {
  return path.join(agentDir(name), "state.md");
}

export function agentDbPath(name: string): string {
  return path.join(agentDir(name), "agent.db");
}

export function agentSessionPath(name: string): string {
  return path.join(agentDir(name), "session.jsonl");
}

export function agentOutputsDir(name: string): string {
  return path.join(agentDir(name), "outputs");
}

export function onceTempDbDir(): string {
  return path.join(durableRootDir(), "ephemeral");
}

export function atomicWriteFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function validateAgentName(name: string): string | null {
  if (!AGENT_NAME_RE.test(name)) {
    return `invalid agent name "${name}". Use lowercase letters, digits, and hyphens (1-40 chars, starting with letter or digit).`;
  }
  return null;
}

export function loadGlobalConfig(): DurableGlobalConfig {
  const p = durableConfigPath();
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<DurableGlobalConfig>;
      if (parsed.defaultAgent && AGENT_NAME_RE.test(parsed.defaultAgent)) {
        return { defaultAgent: parsed.defaultAgent };
      }
    }
  } catch {
    // fall back to default
  }
  return { defaultAgent: "main" };
}

export function saveGlobalConfig(cfg: DurableGlobalConfig): void {
  atomicWriteFile(durableConfigPath(), `${JSON.stringify(cfg, null, 2)}\n`);
}

export function defaultAgentDefinition(opts: {
  name: string;
  role?: string;
  identity?: string;
  workdir?: string;
  timezone?: string;
}): AgentDefinition {
  const now = new Date().toISOString();
  const name = opts.name;
  const workdir = opts.workdir || (name === "main" ? os.homedir() : process.cwd());
  const role =
    opts.role?.trim() ||
    (name === "main"
      ? "durable general engineering coworker across local projects"
      : `durable agent for ${path.basename(workdir) || name}`);
  const identity =
    opts.identity?.trim() ||
    [
      `You are durable agent "${name}".`,
      `Your role: ${role}.`,
      `You have a persistent working memory file (state.md) and an append-only SQLite event log searchable with log_search and log_tail.`,
      `Keep state.md concise, dated, and current — prune finished items and move durable historical facts to the archive during compaction.`,
      `When you need to recall earlier work, decisions, file views, or archive items, use log_search before guessing.`,
    ].join("\n");

  return {
    version: 1,
    name,
    role,
    identity,
    workdir,
    timezone: opts.timezone ?? "",
    createdAt: now,
    updatedAt: now,
    compaction: {
      stateBytes: 24 * 1024,
      handoffBytes: 8 * 1024,
      structured: true,
    },
    files: {
      requireView: true,
      git: true,
      maxHashBytes: 100 * 1024 * 1024,
    },
    cache: {
      ttl: "default",
      warnBelowHitRate: 0.4,
    },
    hooks: {
      disabled: [],
      idleMaxContinues: 3,
    },
  };
}

export function initialStateTemplate(name: string, role: string): string {
  const today = new Date().toISOString().slice(0, 10);
  return [
    `# ${name}`,
    ``,
    `> ${role}`,
    ``,
    `## Active Work`,
    `- (${today}) Initialized durable agent.`,
    ``,
    `## Key Decisions & Context`,
    ``,
    `## Notes`,
    ``,
  ].join("\n");
}

export function ensureDurableAgent(opts: {
  name: string;
  role?: string;
  identity?: string;
  workdir?: string;
  timezone?: string;
}): { def: AgentDefinition; sessionFile: string; stateFile: string; dbFile: string; created: boolean } {
  const err = validateAgentName(opts.name);
  if (err) throw new Error(err);

  const dir = agentDir(opts.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(agentOutputsDir(opts.name), { recursive: true });

  const defFile = agentDefPath(opts.name);
  const stateFile = agentStatePath(opts.name);
  const sessionFile = agentSessionPath(opts.name);
  const dbFile = agentDbPath(opts.name);

  let created = false;
  let def: AgentDefinition;

  if (fs.existsSync(defFile)) {
    def = loadAgentDefinition(opts.name)!;
  } else {
    created = true;
    def = defaultAgentDefinition(opts);
    atomicWriteFile(defFile, `${JSON.stringify(def, null, 2)}\n`);
  }

  if (!fs.existsSync(stateFile)) {
    atomicWriteFile(stateFile, initialStateTemplate(def.name, def.role));
  }

  if (!fs.existsSync(sessionFile)) {
    const header = {
      type: "session",
      version: 3,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      cwd: fs.existsSync(def.workdir) ? def.workdir : os.homedir(),
    };
    atomicWriteFile(sessionFile, `${JSON.stringify(header)}\n`);
  }

  // Ensure global config exists
  if (!fs.existsSync(durableConfigPath())) {
    saveGlobalConfig({ defaultAgent: opts.name });
  }

  return { def, sessionFile, stateFile, dbFile, created };
}

export function loadAgentDefinition(name: string): AgentDefinition | null {
  const defFile = agentDefPath(name);
  if (!fs.existsSync(defFile)) return null;
  const raw = JSON.parse(fs.readFileSync(defFile, "utf8")) as Partial<AgentDefinition>;
  const defaults = defaultAgentDefinition({
    name,
    role: raw.role,
    identity: raw.identity,
    workdir: raw.workdir,
    timezone: raw.timezone,
  });
  return {
    ...defaults,
    ...raw,
    name,
    compaction: { ...defaults.compaction, ...(raw.compaction ?? {}) },
    files: { ...defaults.files, ...(raw.files ?? {}) },
    cache: { ...defaults.cache, ...(raw.cache ?? {}) },
    hooks: { ...defaults.hooks, ...(raw.hooks ?? {}) },
  };
}

export function saveAgentDefinition(def: AgentDefinition): void {
  const next: AgentDefinition = {
    ...def,
    version: (def.version || 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(agentDefPath(def.name), `${JSON.stringify(next, null, 2)}\n`);
}

export function readStateText(name: string): string {
  const p = agentStatePath(name);
  try {
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  } catch {
    // ignore
  }
  return "";
}

export interface AgentSummary {
  name: string;
  role: string;
  workdir: string;
  isDefault: boolean;
  sessionFile: string;
  stateBytes: number;
  sessionBytes: number;
  lastModifiedMs: number;
}

export function listDurableAgents(): AgentSummary[] {
  const root = durableAgentsDir();
  if (!fs.existsSync(root)) return [];
  const cfg = loadGlobalConfig();
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const result: AgentSummary[] = [];

  for (const ent of entries) {
    if (!ent.isDirectory() || !AGENT_NAME_RE.test(ent.name)) continue;
    const def = loadAgentDefinition(ent.name);
    if (!def) continue;
    const sf = agentSessionPath(ent.name);
    const stf = agentStatePath(ent.name);
    let sessionBytes = 0;
    let stateBytes = 0;
    let lastModifiedMs = Date.parse(def.updatedAt) || 0;
    try {
      const s = fs.statSync(sf);
      sessionBytes = s.size;
      if (s.mtimeMs > lastModifiedMs) lastModifiedMs = s.mtimeMs;
    } catch {
      // ignore
    }
    try {
      const s = fs.statSync(stf);
      stateBytes = s.size;
      if (s.mtimeMs > lastModifiedMs) lastModifiedMs = s.mtimeMs;
    } catch {
      // ignore
    }
    result.push({
      name: def.name,
      role: def.role,
      workdir: def.workdir,
      isDefault: cfg.defaultAgent === def.name,
      sessionFile: sf,
      stateBytes,
      sessionBytes,
      lastModifiedMs,
    });
  }

  return result.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return b.lastModifiedMs - a.lastModifiedMs;
  });
}

/**
 * Given a Pi session file path, detect if it belongs to a durable agent under
 * `~/.pi/agent/durable/agents/<name>/`.
 */
export function detectDurableAgentFromSessionFile(sessionFile: string | undefined): string | null {
  if (!sessionFile) return null;
  const resolved = path.resolve(sessionFile);
  const agentsRoot = path.resolve(durableAgentsDir());
  const rel = path.relative(agentsRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const firstSegment = rel.split(path.sep)[0];
  if (!firstSegment || !AGENT_NAME_RE.test(firstSegment)) return null;
  return firstSegment;
}
