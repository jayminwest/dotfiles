#!/usr/bin/env node
/**
 * Tiny zero-dependency boot helper invoked by the shell `pi` wrapper.
 * Ensures the target (or default) durable agent exists with a valid Pi v3
 * session file, then prints `<agentName>\t<sessionFile>` to stdout.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function piAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function loadDefaultAgent(durableRoot) {
  const cfgPath = path.join(durableRoot, "config.json");
  try {
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (cfg.defaultAgent && AGENT_NAME_RE.test(cfg.defaultAgent)) {
        return cfg.defaultAgent;
      }
    }
  } catch {
    // fall back to main
  }
  return "main";
}

function main() {
  const args = process.argv.slice(2);
  let requestedAgent = "";
  let launchCwd = process.cwd();

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--agent" && args[i + 1]) {
      requestedAgent = args[++i];
    } else if (args[i] === "--cwd" && args[i + 1]) {
      launchCwd = args[++i];
    }
  }

  const durableRoot = path.join(piAgentDir(), "durable");
  const name = requestedAgent || loadDefaultAgent(durableRoot);

  if (!AGENT_NAME_RE.test(name)) {
    process.stderr.write(
      `daffy-boot: invalid agent name "${name}" (use lowercase letters, digits, hyphens, 1-40 chars)\n`,
    );
    process.exit(1);
  }

  const dir = path.join(durableRoot, "agents", name);
  fs.mkdirSync(path.join(dir, "outputs"), { recursive: true });

  const defPath = path.join(dir, "agent.json");
  const statePath = path.join(dir, "state.md");
  const sessionPath = path.join(dir, "session.jsonl");

  let workdir = name === "main" ? os.homedir() : launchCwd;
  let role =
    name === "main"
      ? "durable general engineering coworker across local projects"
      : `durable agent for ${path.basename(workdir) || name}`;

  if (fs.existsSync(defPath)) {
    try {
      const def = JSON.parse(fs.readFileSync(defPath, "utf8"));
      if (def.workdir) workdir = def.workdir;
      if (def.role) role = def.role;
    } catch {
      // keep defaults
    }
  } else {
    const now = new Date().toISOString();
    const def = {
      version: 1,
      name,
      role,
      identity: [
        `You are durable agent "${name}".`,
        `Your role: ${role}.`,
        `You have a persistent working memory file (state.md) and an append-only SQLite event log searchable with log_search and log_tail.`,
        `Keep state.md concise, dated, and current — prune finished items and move durable historical facts to the archive during compaction.`,
        `When you need to recall earlier work, decisions, file views, or archive items, use log_search before guessing.`,
      ].join("\n"),
      workdir,
      timezone: "",
      createdAt: now,
      updatedAt: now,
      compaction: { stateBytes: 24576, handoffBytes: 8192, structured: true },
      files: { requireView: true, git: true, maxHashBytes: 104857600 },
      cache: { ttl: "default", warnBelowHitRate: 0.4 },
      hooks: { disabled: [], idleMaxContinues: 3 },
    };
    atomicWrite(defPath, `${JSON.stringify(def, null, 2)}\n`);
  }

  if (!fs.existsSync(statePath)) {
    const today = new Date().toISOString().slice(0, 10);
    const tpl = `# ${name}\n\n> ${role}\n\n## Active Work\n- (${today}) Initialized durable agent.\n\n## Key Decisions & Context\n\n## Notes\n`;
    atomicWrite(statePath, tpl);
  }

  if (!fs.existsSync(sessionPath)) {
    const header = {
      type: "session",
      version: 3,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      cwd: fs.existsSync(workdir) ? workdir : os.homedir(),
    };
    atomicWrite(sessionPath, `${JSON.stringify(header)}\n`);
  }

  const cfgPath = path.join(durableRoot, "config.json");
  if (!fs.existsSync(cfgPath)) {
    atomicWrite(cfgPath, `${JSON.stringify({ defaultAgent: name }, null, 2)}\n`);
  }

  process.stdout.write(`${name}\t${sessionPath}\n`);
}

main();
