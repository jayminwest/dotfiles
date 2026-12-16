/**
 * Shared domain types for the Daffy-inspired local Pi harness.
 *
 * Five observable primitives:
 *   1. Context  — system prompt sections, state.md snapshot, handoff, tracked files, prefix hash
 *   2. Model    — active model/thinking, per-turn usage, cache hit rate, model switches
 *   3. Trigger  — turn envelopes, temporal context, external file changes, system notices
 *   4. Tools    — declared/codemode/centralized-store tools, per-agent grants, call metrics
 *   5. Harness  — durable agent definition, compaction history, gate hooks & verdicts, alerts
 */

export type AgentMode = "durable" | "once";

export interface AgentCompactionConfig {
  /** Max size of state.md in bytes that compaction targets (default 24576 = 24KB). */
  stateBytes: number;
  /** Max size of short-term <handoff> block in bytes (default 8192 = 8KB). */
  handoffBytes: number;
  /** Whether to run Daffy-style state.md + archive + handoff compaction. */
  structured: boolean;
}

export interface AgentFilesConfig {
  /** Block write/edit on existing files not read in current context or modified since read. */
  requireView: boolean;
  /** Include git commit & dirty status in read headers and FileView records. */
  git: boolean;
  /** Files above this size are tracked by size+mtime instead of sha256 (default 100MB). */
  maxHashBytes: number;
}

export interface AgentCacheConfig {
  /** Optional explicit cache TTL override for Anthropic-shaped payloads ("default" | "5m" | "1h"). */
  ttl: "default" | "5m" | "1h";
  /** Warn when cache hit rate drops below this threshold (0..1) on a non-first turn with >= 4k input. */
  warnBelowHitRate: number;
}

export interface AgentHooksOverrides {
  /** Hook names to force-disable for this agent. */
  disabled?: string[];
  /** Extra agent-specific hooks layered on top of ~/.pi/agent/hooks.json. */
  pre_step?: GateHookDef[];
  post_step?: GateHookDef[];
  on_idle?: GateHookDef[];
  /** Max on_idle continue verdicts per user turn (default 3). */
  idleMaxContinues?: number;
}

export interface AgentDefinition {
  version: number;
  name: string;
  role: string;
  identity: string;
  /** Persistent working directory bound to this durable agent's session. */
  workdir: string;
  /** IANA timezone (e.g. "America/Los_Angeles", or "" for machine local timezone). */
  timezone: string;
  createdAt: string;
  updatedAt: string;
  compaction: AgentCompactionConfig;
  files: AgentFilesConfig;
  cache: AgentCacheConfig;
  hooks: AgentHooksOverrides;
}

export interface DurableGlobalConfig {
  defaultAgent: string;
}

export interface GitInfo {
  commit: string;
  dirty: boolean;
}

export interface FileView {
  path: string;
  hash: string;
  size: number;
  mtimeNs: string;
  git?: GitInfo;
  viewedAt: number;
  stepId?: string;
  toolName?: string;
}

export type FileChangeCause = "step" | "external" | "compaction";

export type EventLabel = "event" | "archive" | "state" | "generated";

export interface LogEventRow {
  seq: number;
  ts: number;
  kind: string;
  source: string;
  turn_id: number | null;
  tool_call_id: string | null;
  payload: string;
}

export interface SearchHit {
  seq: number;
  ts: number;
  label: EventLabel;
  kind: string;
  source: string;
  excerpt: string;
  rank: number;
  /** For deduped state hits: how many earlier state versions also matched. */
  earlierVersions?: number;
  firstTs?: number;
}

export interface StateVersionRow {
  version_seq: number;
  ts: number;
  hash: string;
  size: number;
  cause: FileChangeCause;
  text: string | null;
}

export interface ArchiveRow {
  item_seq: number;
  about_ts: number | null;
  added_at: number;
  from_version: number | null;
  text: string;
}

export interface CacheStatRow {
  seq: number;
  ts: number;
  provider: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total_tokens: number;
  cost_total: number;
  hit_rate: number;
  prefix_hash: string;
  prefix_changed: number;
  stop_reason: string;
  duration_ms: number;
}

export interface HookVerdictRow {
  seq: number;
  ts: number;
  point: HookPoint;
  hook: string;
  tool_name: string | null;
  verdict: HookVerdictKind;
  reason: string;
  replaced_hash: string | null;
  duration_ms: number;
  error: string | null;
}

export type HookPoint = "pre_step" | "post_step" | "on_idle";
export type HookVerdictKind = "allow" | "block" | "replace" | "continue";

export interface HookMatch {
  tools?: string[];
  commandRegex?: string;
  pathRegex?: string;
}

export interface GateHookDef {
  name: string;
  description?: string;
  enabled?: boolean;
  match?: HookMatch;
  /** Built-in rule preset name (e.g. "redact-secrets"). */
  builtin?: string;
  /** Declarative block regex tested against command or path or JSON input. */
  blockPattern?: string;
  /** Reason shown to the model when blockPattern matches. */
  blockReason?: string;
  /** Pure JS function body receiving `input`, returning `{ verdict, reason?, output? }`. */
  js?: string;
  /** External executable argv receiving JSON on stdin and writing JSON verdict on stdout. */
  cmd?: string[];
  timeoutMs?: number;
  onError?: "allow" | "block";
}

export interface HooksFileConfig {
  timeoutMs?: number;
  idleMaxContinues?: number;
  pre_step?: GateHookDef[];
  post_step?: GateHookDef[];
  on_idle?: GateHookDef[];
}

export interface HookEvalResult {
  hook: string;
  point: HookPoint;
  verdict: HookVerdictKind;
  reason: string;
  output?: string;
  replacedHash?: string;
  durationMs: number;
  error?: string;
}

export interface CatalogToolDef {
  name: string;
  namespace?: string;
  label?: string;
  description: string;
  readOnly?: boolean;
  /** Command argv template; `{{arg}}` placeholders or JSON piped to stdin when `stdinJson: true`. */
  command: string[];
  stdinJson?: boolean;
  timeoutMs?: number;
  /** JSON Schema object for tool parameters. */
  parameters: Record<string, unknown>;
  /** Default exposure: "direct" (declared to LLM) or "codemode" (callable in codemode / catalog_search). */
  exposure?: "direct" | "codemode";
}

export interface ToolsCatalogFile {
  version: number;
  tools: CatalogToolDef[];
}

export interface ToolGrantRecord {
  status: "granted" | "revoked";
  updatedAt: string;
  reason?: string;
}

export interface AgentGrantsFile {
  /** Agent name -> tool name -> grant record. Unlisted tools default to granted unless agent has allowlistOnly. */
  agents: Record<
    string,
    {
      allowlistOnly?: boolean;
      tools: Record<string, ToolGrantRecord>;
    }
  >;
}

export interface PendingNotice {
  kind: string;
  text: string;
  ts: number;
}

export interface TriggerRecord {
  ts: number;
  nowFormatted: string;
  lastActivity?: string;
  source: string;
  promptPreview: string;
  notices: PendingNotice[];
  envelopeText: string;
}

export interface PayloadSnapshot {
  ts: number;
  prefixHash: string;
  prefixChanged: boolean;
  systemBytes: number;
  toolsCount: number;
  toolsBytes: number;
  messagesCount: number;
  totalBytes: number;
  ttlPatched?: string;
}

export interface AlertRecord {
  seq: number;
  ts: number;
  code: string;
  text: string;
}
