/**
 * Universal ACP frontend helpers & HTTP workspace/git/terminal API.
 * Live agent/session/turn/interaction traffic flows over Chord WebSocket (/api/chord);
 * stateless workspace, git, search, credentials and PTY endpoints remain on /api/universal/*.
 */
import { apiFetch } from "@/lib/gateway-auth";
import { withChordRef } from "@/lib/chord-client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentRuntime,
  StudioCatalog,
  type AgentCapabilitiesView,
  type AgentSessionControlsView,
  type McpHealthView,
} from "../../shared/contracts";
import { toStrictJson } from "../../shared/durable-types";
import type * as acp from "@agentclientprotocol/sdk";
import type { AcpAgentQuota } from "@yitom/acp-client";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Context snapshots and prompt totals remain separate; absent context uses size=0. */
export interface UsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
  costScope?: "session";
  cachedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  thoughtTokens?: number;
  cachedWriteTokens?: number;
  /** 提示词总量（新增输入 + 缓存命中），agent 侧算好的分母 */
  promptTokens?: number;
  /** 缓存命中率 0~1，agent 侧算好的口径优先 */
  cacheHitRate?: number;
  sessionInputTokens?: number;
  sessionOutputTokens?: number;
  sessionTotalTokens?: number;
}

/** Pick numeric extras off a raw usage_update or done payload (unknown fields never pass).
 * Top level first; supports multi-agent variants:
 * - Codex: cachedReadTokens, cachedInputTokens, _meta.quota.token_count
 * - Claude: cache_read_input_tokens, cacheReadInputTokens
 * - OpenCode / Standard: cachedTokens
 */
export function pickUsageExtras(u: unknown): Partial<UsageUpdate> {
  const rec = asRecord(u);
  if (!rec) return {};
  const out: Partial<UsageUpdate> = {};
  const meta = asRecord(rec._meta) ?? {};
  const quota = asRecord(meta.quota);
  const tokenCount = asRecord(quota?.token_count) ?? {};
  const promptDetails = asRecord(rec.prompt_tokens_details);

  // 1. cachedTokens: 提取缓存命中 token 数
  const cachedCandidates = [
    rec.cachedTokens,
    rec.cachedReadTokens,
    rec.cachedInputTokens,
    rec.cache_read_input_tokens,
    rec.cacheReadInputTokens,
    rec.cached_tokens,
    rec.prompt_cache_hit_tokens,
    promptDetails?.cached_tokens,
    meta.cachedTokens,
    meta.cachedReadTokens,
    meta.cachedInputTokens,
    meta.cached_tokens,
    meta.prompt_cache_hit_tokens,
    tokenCount.cachedInputTokens,
    tokenCount.cachedReadTokens,
  ];
  for (const val of cachedCandidates) {
    if (typeof val === "number" && Number.isFinite(val)) {
      out.cachedTokens = val;
      break;
    }
  }

  // 2. inputTokens: 提取输入 token 数
  const inputCandidates = [
    rec.inputTokens,
    rec.input_tokens,
    rec.prompt_tokens,
    meta.inputTokens,
    tokenCount.inputTokens,
  ];
  for (const val of inputCandidates) {
    if (typeof val === "number" && Number.isFinite(val)) {
      out.inputTokens = val;
      break;
    }
  }

  // 3. outputTokens: 提取输出 token 数
  const outputCandidates = [
    rec.outputTokens,
    rec.output_tokens,
    rec.completion_tokens,
    meta.outputTokens,
    tokenCount.outputTokens,
  ];
  for (const val of outputCandidates) {
    if (typeof val === "number" && Number.isFinite(val)) {
      out.outputTokens = val;
      break;
    }
  }

  // 4. totalTokens: 提取总 token 数
  const totalCandidates = [
    rec.totalTokens,
    rec.total_tokens,
    meta.totalTokens,
    tokenCount.totalTokens,
  ];
  for (const val of totalCandidates) {
    if (typeof val === "number" && Number.isFinite(val)) {
      out.totalTokens = val;
      break;
    }
  }

  // 5. session cumulative tokens: 提取全会话累计消耗
  const sessionTotal = meta.sessionTotalTokens ?? rec.sessionTotalTokens ?? meta.session_total_tokens;
  if (typeof sessionTotal === "number" && Number.isFinite(sessionTotal)) {
    out.sessionTotalTokens = sessionTotal;
  }
  const sessionIn = meta.sessionInputTokens ?? rec.sessionInputTokens ?? meta.session_input_tokens;
  if (typeof sessionIn === "number" && Number.isFinite(sessionIn)) {
    out.sessionInputTokens = sessionIn;
  }
  const sessionOut = meta.sessionOutputTokens ?? rec.sessionOutputTokens ?? meta.session_output_tokens;
  if (typeof sessionOut === "number" && Number.isFinite(sessionOut)) {
    out.sessionOutputTokens = sessionOut;
  }

  // 6. cacheHitRate / promptTokens: agent 已经算好的口径优先（恒 0~1）
  const rate = meta.cacheHitRate ?? rec.cacheHitRate;
  if (typeof rate === "number" && Number.isFinite(rate)) {
    out.cacheHitRate = Math.max(0, Math.min(1, rate));
  }
  const prompt = meta.promptTokens ?? rec.promptTokens;
  if (typeof prompt === "number" && Number.isFinite(prompt) && prompt > 0) {
    out.promptTokens = prompt;
  }

  for (const key of ["thoughtTokens", "cachedWriteTokens"] as const) {
    const value = rec[key] ?? meta[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }

  return out;
}

/** End-turn usage is cumulative token consumption, never a context-window estimate. */
export function mergePromptUsage(previous: UsageUpdate | null | undefined, response: unknown): UsageUpdate | null {
  const rec = asRecord(response);
  if (!rec) return previous ?? null;
  const raw = asRecord(rec.usage) ?? {};
  const extras = pickUsageExtras({ ...raw, _meta: rec._meta });
  const used = readNumber(raw.used);
  const size = readNumber(raw.size);
  const rawCost = asRecord(raw.cost);
  const cost =
    rawCost && typeof rawCost.amount === "number" && typeof rawCost.currency === "string"
      ? { amount: rawCost.amount, currency: rawCost.currency }
      : undefined;
  if (!previous && !Object.keys(extras).length && used == null && size == null && !cost) return null;
  return {
    ...previous,
    used: used ?? previous?.used ?? 0,
    size: size ?? previous?.size ?? 0,
    cost: cost ?? previous?.cost,
    costScope: cost ? undefined : previous?.costScope,
    ...extras,
  };
}

export interface AgentSummary {
  id: string;
  runtimeId?: string;
  name: string;
  title: string;
  description?: string;
  homepage?: string;
  command: string;
  args?: string[];
  builtin?: boolean;
  authHint?: string;
  installHint?: string;
  capabilities?: AgentCapabilitiesView;
  controls?: AgentSessionControlsView;
  mcpHealth?: McpHealthView;
  supportsModelVariantFamilies?: boolean;
  status: {
    connected: boolean;
    pid?: number | null;
    protocolVersion?: number | null;
    agentInfo?: acp.Implementation | Record<string, unknown> | null;
    agentCapabilities?: acp.AgentCapabilities | Record<string, unknown> | null;
    authMethods?: Array<{ id: string; name?: string; description?: string; type?: string }> | null;
    /** initialize._meta.authStatus passthrough (e.g. codex), null when unknown */
    authStatus?: unknown;
    meta?: JsonRecord | null;
    quota?: AcpAgentQuota | null;
    lastError?: string | null;
    startedAt?: string | null;
  };
}

export type ToolCallStatus = "pending" | "in_progress" | "running" | "completed" | "failed" | "cancelled";

export interface ToolCallItem {
  id: string;
  title: string;
  kind?: string;
  status: ToolCallStatus;
  content?: acp.ToolCallContent[];
  /**
   * Rich payloads (agent 透传、有则收）：raw tool name / params / file
   * locations / result output / error. Display-only; capped below.
   */
  name?: string;
  rawInput?: unknown;
  locations?: Array<{ path: string; line?: number }>;
  rawOutput?: unknown;
  rawError?: unknown;
}

/** Longest tool text we keep client-side (terminal/file outputs can be huge). */
export const MAX_TOOL_TEXT = 8000;

export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export interface PendingPermission {
  permissionId: string;
  agentId: string;
  sessionId: string;
  kind?: "permission" | "question";
  nonAutoApprovable?: boolean;
  securityWarning?: { title: string | null; message: string | null } | null;
  opsRisk?: import("../../shared/ops-risk").PermissionOpsRisk | null;
  toolCall: JsonRecord;
  options: Array<{ optionId: string; name: string; kind?: string }>;
  /** Structured provider/dialect questions (AskUserQuestion / cursor/ask_question / Codex). */
  questions?: unknown[];
  createdAt?: number;
  /** Epoch ms when this pending permission expires (up to 24h). */
  expiresAt?: number;
  /** `"live"` while in-process; `"persisted"` after app restart/update/crash. */
  persistenceState?: "live" | "persisted";
}

export type PendingElicitation = import("../../shared/elicitation").ElicitationItem;

export interface FlattenedOption {
  value: string;
  name: string;
  description?: string;
  group?: string;
}

export interface ConfigOptionLike {
  id: string;
  configId?: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: string;
  currentValue?: unknown;
  options?: unknown[];
}

/** Flatten flat or grouped ACP options (SessionConfigSelectGroup) into a single list. */
export function flattenConfigOptions(options: unknown[] | null | undefined): FlattenedOption[] {
  if (!options) return [];
  const result: FlattenedOption[] = [];
  for (const rawOption of options) {
    const o = asRecord(rawOption);
    if (!o) continue;
    const subOptions = o.options;
    if (Array.isArray(subOptions)) {
      const grp = typeof o.name === "string" ? o.name : typeof o.group === "string" ? o.group : "";
      for (const rawSub of subOptions) {
        const sub = asRecord(rawSub);
        if (!sub) continue;
        result.push({
          value: String(sub.value ?? ""),
          name: typeof sub.name === "string" ? sub.name : String(sub.value ?? ""),
          description: typeof sub.description === "string" ? sub.description : undefined,
          group: grp,
        });
      }
    } else {
      result.push({
        value: String(o.value ?? ""),
        name: typeof o.name === "string" ? o.name : String(o.value ?? ""),
        description: typeof o.description === "string" ? o.description : undefined,
      });
    }
  }
  return result;
}

/** Current value of a config option as plain string (handles {value} objects, arrays, and JSON strings). */
export function configCurrentValue(opt: ConfigOptionLike): string {
  const v: unknown = opt.currentValue;
  if (v == null) return "";
  if (Array.isArray(v)) return JSON.stringify(v);
  const rec = asRecord(v);
  if (rec) return String(rec.value ?? JSON.stringify(v));
  return String(v);
}

/** Map a session config option to a composer role (model / thinking / permission). */
export function findConfigOption(options: ConfigOptionLike[] | null | undefined, role: "model" | "thinking" | "permission"): ConfigOptionLike | undefined {
  if (!options) return undefined;
  const optionId = (o: ConfigOptionLike) => o.id || o.configId || "";
  const category = role === "thinking" ? "thought_level" : role === "permission" ? "mode" : "model";
  const standard = options.find((option) => option.category === category);
  if (standard) return standard;
  const hit = (o: ConfigOptionLike, re: RegExp) => re.test(optionId(o)) || re.test(o.name || "") || re.test(o.category || "");
  if (role === "model") return options.find((o) => optionId(o) === "model" || o.category === "model");
  if (role === "thinking") return options.find((o) => hit(o, /reason|effort|think|thought/i));
  return options.find((o) => optionId(o) === "mode" || o.category === "mode");
}

/** Split "gpt-5.6-luna[xhigh]" into model + effort (codex model catalog style). */
export function parseModelId(id: string): { model: string; effort?: string } {
  const m = /^(.*)\[([^\]]+)\]$/.exec(id.trim());
  return m ? { model: m[1], effort: m[2] } : { model: id.trim() };
}

/** Extract thinking / reasoning effort from model parameter string (e.g. Cursor or Codex). */
export function extractModelThinking(modelValue: string | undefined): string | null {
  if (!modelValue) return null;
  const m = /\[(.*)\]$/.exec(modelValue.trim());
  if (!m) return null;
  const raw = m[1].trim();
  if (!raw) return null;
  if (!raw.includes("=")) {
    return raw;
  }
  const params = raw.split(",");
  for (const p of params) {
    const [k, v] = p.split("=").map((s) => s.trim());
    if (!k) continue;
    if (k === "reasoning_effort" || k === "effort" || k === "reasoning") {
      return v || "on";
    }
    if (k === "thinking") {
      return v === "false" ? "off" : "on";
    }
  }
  return null;
}

export interface ModelCatalogEntry {
  modelId: string;
  name?: string;
  description?: string;
}

export interface ModelCatalog {
  availableModels: ModelCatalogEntry[];
  currentModelId?: string;
}

/** A file/image staged in the composer, converted to ACP content blocks on send. */
export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  block: Record<string, unknown>;
  /** Local object URL for image thumbnails (not sent). */
  preview?: string;
  /** 工作区内的 @ 引用（输入框里显示为引用标签；删除标签同时删掉文本里的 @路径） */
  mention?: { path: string; kind: "file" | "dir" };
}

/** ACP "Authentication required" (-32000, reserved ACP range -32000..-32099). */
export const ACP_ERROR_AUTH_REQUIRED = -32000;
/** JSON-RPC invalid params: agents also use it for "this session id is unknown". */
export const ACP_ERROR_INVALID_PARAMS = -32602;

export function acpErrorCode(err: unknown): number | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

/**
 * True when the agent says the session id itself is gone/invalid (as opposed
 * to the agent not implementing load/resume). Bare-attaching such an id is
 * never useful: every later prompt fails, and the UI keeps showing a dead id.
 */
export function isSessionGoneError(err: unknown): boolean {
  if (acpErrorCode(err) === ACP_ERROR_INVALID_PARAMS) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /session\b.*(?:not found|does not exist|expired|unknown|gone)|(?:unknown|invalid|no such)\s+session|invalid params.*session/i.test(msg);
}

/** Prefer the gateway's authRequired flag / ACP -32000 code over message sniffing. */
export function isAuthRequiredError(err: unknown): boolean {
  if ((err as { authRequired?: unknown } | null)?.authRequired === true) return true;
  if (acpErrorCode(err) === ACP_ERROR_AUTH_REQUIRED) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /auth_required|authentication required|need[s]? (to )?auth|unauthenticated|not (authenticated|logged in)|login required/i.test(msg);
}

/** Error thrown by gateway wrappers: carries HTTP status + authRequired flag. */
export class GatewayError extends Error {
  authRequired: boolean;
  status: number;
  code?: number;
  constructor(message: string, opts?: { authRequired?: boolean; status?: number; code?: number }) {
    super(message);
    this.name = "GatewayError";
    this.authRequired = !!opts?.authRequired;
    this.status = opts?.status ?? 500;
    if (opts?.code !== undefined) this.code = opts.code;
  }
}

function throwGatewayError(data: unknown, fallback: string, status = 500): never {
  const rec = asRecord(data);
  const message = rec?.error;
  const errMsg =
    typeof message === "string" && message.trim() && message !== "null" && message !== "undefined"
      ? message
      : fallback;
  throw new GatewayError(errMsg, {
    authRequired: rec?.authRequired === true,
    status,
    code: typeof rec?.code === "number" ? rec.code : undefined,
  });
}

export interface GitFileChange {
  index: string;
  worktree: string;
  conflict: boolean;
  original?: string;
  path: string;
  status: string;
  staged: boolean;
}

export interface GitStatusResult {
  truncated?:boolean;
  repo: string;
  branch: string;
  files: GitFileChange[];
}

export interface GitFileResult {
  restoreSnapshot: string | null;
  hunks?: { id: string; label: string; number: number }[];
  repo: string;
  file: string;
  binary: boolean;
  truncated: boolean;
  before: string | null;
  after: string | null;
  unified: string | null;
}

export interface GitNumstatFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface GitNumstatResult {
  ok: true;
  isGitRepo?: boolean;
  repo: string | null;
  branch: string;
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  files: GitNumstatFile[];
}

export async function gitStatus(
  cwd: string,
  options?: { mode?: "all" | "tree" },
): Promise<GitStatusResult> {
  const modeParam = options?.mode === "tree" ? "&mode=tree" : "";
  const res = await apiFetch(`/api/universal/git/status?cwd=${encodeURIComponent(cwd)}${modeParam}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "git status 失败");
  return data;
}

export async function gitNumstat(cwd: string): Promise<GitNumstatResult> {
  const res = await apiFetch(`/api/universal/git/numstat?cwd=${encodeURIComponent(cwd)}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "git numstat 失败");
  return data;
}

export async function gitFile(cwd: string, file: string, scope = "all"): Promise<GitFileResult> {
  const res = await apiFetch(
    `/api/universal/git/file?cwd=${encodeURIComponent(cwd)}&file=${encodeURIComponent(file)}&scope=${scope}`,
  );
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "git diff 失败");
  return data;
}

export async function gitStage(cwd: string, file: string): Promise<void> {
  const res = await apiFetch("/api/universal/git/stage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, file }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "git add 失败");
}

export async function gitRestore(cwd: string, file: string, snapshot: string): Promise<void> {
  const res = await apiFetch("/api/universal/git/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, file, snapshot }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "git restore 失败");
}

/** 工作区内容搜索（rg 优先、无则 walk，engine 明示；供文件树搜索条）。 */
export interface SearchMatch {
  file: string;
  line: number;
  col: number;
  text: string;
}
export async function searchWorkspace(
  cwd: string,
  query: string,
  limit = 100
): Promise<{ engine: string; matches: SearchMatch[]; truncated: boolean; elapsedMs: number }> {
  const res = await apiFetch(
    `/api/universal/search?${new URLSearchParams({ cwd, q: query, limit: String(limit) })}`
  );
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "搜索失败");
  return data;
}

/** 真 PTY 可用性 + 实际选中的用户 shell（决定 WS 交互/回落，并诚实显示 pwsh 7 还是 5.1）。 */
export async function ptyStatus(): Promise<{
  ok: boolean;
  available: boolean;
  reason: string | null;
  shell?: string;
  shellKind?: "pwsh" | "powershell" | "cmd" | "posix" | "custom";
  shellLabel?: string;
}> {
  const res = await apiFetch("/api/universal/terminal/pty/status");
  return res.json();
}

/** PTY 列数同步（抽屉 fit 后调；未知会话 404 即忽略，由重连恢复）。 */
export async function ptyResize(ptyId: string, cols: number, rows: number): Promise<void> {
  const res = await apiFetch("/api/universal/terminal/pty/resize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ptyId, cols, rows }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "pty resize 失败");
}

/** WS 基址候选（纯函数，可测）：自定义远端基址优先，同源次之（prod 与 ws 代理环境），直连回环兜底（vite dev 代理不转 WS）。 */
export function ptyWsCandidateBases(host: string, protocol: string, gatewayPort = 25005, customBase = ""): string[] {
  const wsProto = protocol === "https:" ? "wss:" : "ws:";
  const out: string[] = [];
  const push = (u: string) => {
    if (u && !out.includes(u)) out.push(u);
  };
  const cb = customBase.trim().replace(/\/+$/, "");
  if (cb) push(cb.replace(/^http/i, "ws"));
  const sameOrigin = `${wsProto}//${host}`;
  const loopback = `${wsProto}//127.0.0.1:${gatewayPort}`;
  push(sameOrigin);
  push(loopback);
  return out;
}

/** PTY 连接 URL（纯函数，可测）：ptyId 由客户端生成，resize POST 凭它找会话。 */
export function buildPtyWsUrl(base: string, ptyId: string, cwd: string, cols: number, rows: number): string {
  return `${base}/api/universal/terminal/pty?ptyId=${encodeURIComponent(ptyId)}&cwd=${encodeURIComponent(cwd)}&cols=${cols}&rows=${rows}`;
}

/** 本机 WSL 发行版列表（非 Windows 为空；供状态栏远程角标）。 */
export async function listWslDistros(): Promise<string[]> {
  const res = await apiFetch("/api/universal/workspace/wsl-distros");
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "获取 WSL 发行版失败");
  return Array.isArray(data.distros) ? data.distros : [];
}

/** WSL 快捷根目录（家目录 + 根目录），供目录选择器把快捷项补上。 */
export async function listWslRoots(): Promise<BrowseDirectoryRoot[]> {
  const res = await apiFetch("/api/universal/workspace/wsl-distros");
  const data = await res.json();
  if (!data.ok) return [];
  return Array.isArray(data.roots) ? data.roots : [];
}

export interface WorkspaceValidateResult {
  ok: boolean;
  path?: string;
  name?: string;
  isGit?: boolean;
  platform?: string;
  error?: string;
}

export async function getWorkspaceDefault(): Promise<{ path: string; name: string; platform?: string }> {
  const res = await apiFetch("/api/universal/workspace/default");
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "获取默认工作区失败");
  return data;
}

export async function validateWorkspace(path: string): Promise<WorkspaceValidateResult> {
  const res = await apiFetch("/api/universal/workspace/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return res.json();
}

export interface BrowseDirectoryEntry {
  name: string;
  path: string;
  isGit: boolean;
  mtimeMs?: number;
}

export interface BrowseDirectoryRoot {
  label: string;
  path: string;
  distro?: string;
}

export interface BrowseDirectoriesResult {
  ok: boolean;
  current: string;
  displayPath: string;
  distro?: string | null;
  parent: string | null;
  roots: BrowseDirectoryRoot[];
  entries: BrowseDirectoryEntry[];
  error?: string;
}

export async function browseDirectories(opts?: { dir?: string; distro?: string | null }): Promise<BrowseDirectoriesResult> {
  const params = new URLSearchParams();
  if (opts?.dir) params.set("dir", opts.dir);
  if (opts?.distro) params.set("distro", opts.distro);
  const q = params.toString();
  const res = await apiFetch(`/api/universal/workspace/directories${q ? `?${q}` : ""}`);
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    return {
      ok: false,
      current: "",
      displayPath: "",
      parent: null,
      roots: [],
      entries: [],
      error: data?.error || `HTTP ${res.status}: ${res.statusText}`,
    };
  }
  return res.json();
}

export interface LaunchWslResult {
  ok: boolean;
  url?: string;
  distro?: string;
  reused?: boolean;
  token?: string;
  error?: string;
}

export const DEFAULT_WSL_GATEWAY_PORT = 25006;

export async function launchWslGateway(distro: string, port = DEFAULT_WSL_GATEWAY_PORT): Promise<LaunchWslResult> {
  const res = await apiFetch("/api/universal/workspace/wsl-launch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ distro, port }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    return {
      ok: false,
      error: data?.error || `启动 WSL 网关失败 (HTTP ${res.status}: ${res.statusText})`,
    };
  }
  return res.json();
}

export interface WorkspaceFileEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

/** List workspace files for @-mentions (substring filter, capped server-side). */
export async function searchWorkspaceFiles(
  cwd: string,
  q: string,
  limit = 50
): Promise<{ repo: string; files: WorkspaceFileEntry[]; truncated: boolean }> {
  const res = await apiFetch(
    `/api/universal/workspace/files?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}&limit=${limit}`
  );
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "列出工作区文件失败");
  return data;
}

export interface WorkspaceFileContent {
  repo: string;
  file: string;
  mimeType: string;
  size: number;
  text: string;
  truncated: boolean;
}

/** Read a workspace text file for @-mention attachments (capped, no binaries). */
export async function readWorkspaceFile(cwd: string, file: string): Promise<WorkspaceFileContent> {
  const res = await apiFetch(
    `/api/universal/workspace/read?cwd=${encodeURIComponent(cwd)}&file=${encodeURIComponent(file)}`
  );
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "读取文件失败");
  return data;
}

export function guessLanguage(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  const map: Record<string, string> = {
    ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx",
    json: "json", md: "markdown", mdx: "mdx", py: "python",
    rs: "rust", go: "go", css: "css", html: "html",
    yaml: "yaml", yml: "yaml", toml: "toml", sh: "bash",
    ps1: "powershell", c: "c", h: "c", cpp: "cpp", java: "java",
    cs: "csharp", sql: "sql", xml: "xml", vue: "vue",
  };
  return map[ext] || "text";
}

export interface ActivityEvent {
  kind: string;
  detail?: unknown;
}

/** Agent-sent image (renderable src + mime). Live-view only (never persisted). */
export interface ChatImage {
  src: string;
  mimeType: string;
}

/** Normalize an ACP image content block to a renderable image (null when unusable). */
export function toChatImage(content: unknown): ChatImage | null {
  const rec = asRecord(content);
  if (!rec) return null;
  const mimeType = typeof rec.mimeType === "string" && rec.mimeType ? rec.mimeType : "image/png";
  if (typeof rec.data === "string" && rec.data) {
    return { src: `data:${mimeType};base64,${rec.data}`, mimeType };
  }
  for (const k of ["url", "uri", "src"] as const) {
    const v = rec[k];
    if (typeof v === "string" && /^(https?:|data:|blob:)/.test(v)) return { src: v, mimeType };
  }
  return null;
}

/**
 * Extract all renderable images from an ACP content block or array of blocks.
 */
export function findChatImages(content: unknown): ChatImage[] {
  if (!content) return [];
  if (Array.isArray(content)) {
    const list: ChatImage[] = [];
    for (const item of content) {
      const rec = asRecord(item);
      if (rec?.type === "image") {
        const img = toChatImage(rec);
        if (img) list.push(img);
      }
    }
    return list;
  }
  const rec = asRecord(content);
  if (rec?.type === "image") {
    const img = toChatImage(rec);
    return img ? [img] : [];
  }
  return [];
}

/**
 * Polymorphic text extractor compatible with all ACP and vendor implementations:
 * supports { text }, { type: "text", text }, raw strings, arrays, or nested { content }.
 */
export function extractText(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    return val.map(extractText).join("");
  }
  const rec = asRecord(val);
  if (rec) {
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractText(rec.content);
    if (typeof rec.value === "string") return rec.value;
    if (typeof rec.delta === "string") return rec.delta;
  }
  return "";
}

export async function agentQuota(agentId: string, sessionId?: string | null) {
  const quota = await withChordRef(AgentRuntime, { agentId }, (ref) =>
    ref.refreshQuota({ sessionId: sessionId ?? null, force: true }, BACKGROUND_CONTEXT),
  );
  return { ok: true, quota };
}

export interface AgentCredentialState {
  ok: boolean;
  configured: boolean;
  source: "env" | "file" | "none";
  /** DSH user-env 文件路径，便于界面展示来源。 */
  path?: string;
  restartRequired?: boolean;
}

/** 读取某智能体在本地 DSH 中的凭据状态（不回传密钥本身）。 */
export async function getAgentCredentials(agentId: string): Promise<AgentCredentialState> {
  const res = await apiFetch(`/api/universal/agents/${encodeURIComponent(agentId)}/credentials`);
  const data = (await res.json()) as AgentCredentialState & { error?: string };
  if (!data.ok) throwGatewayError(data, "credentials read failed", res.status);
  return data;
}

/** 保存 API Key 到 DSH 的 user-env（`$DSH_HOME/.env`），下次 spawn 生效。 */
export async function saveAgentApiKey(agentId: string, apiKey: string): Promise<AgentCredentialState> {
  const res = await apiFetch(`/api/universal/agents/${encodeURIComponent(agentId)}/credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey }),
  });
  const data = (await res.json()) as AgentCredentialState & { error?: string };
  if (!data.ok) throwGatewayError(data, "credentials save failed", res.status);
  return data;
}

/** 断开并重连，让新的环境变量或凭据生效（走 Chord AgentRuntime）。 */
export async function reconnectAgent(agentId: string) {
  return withChordRef(AgentRuntime, { agentId }, async (ref) => {
    await ref.disconnect(BACKGROUND_CONTEXT).catch(() => {});
    return ref.connect({}, BACKGROUND_CONTEXT);
  });
}

/** 重新连接以同步本机最新 CLI 登录态。 */
export async function refreshAgentLogin(agentId: string): Promise<{ refreshed: { auth: boolean; config: boolean } }> {
  await reconnectAgent(agentId);
  return { refreshed: { auth: true, config: true } };
}

export interface CustomAgentInput {
  id: string;
  runtimeId?: string;
  name?: string;
  title?: string;
  description?: string;
  homepage?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  defaultCwd?: string;
  authHint?: string;
  installHint?: string;
}

export async function upsertAgentProfile(input: CustomAgentInput) {
  return withChordRef(StudioCatalog, {}, (ref) =>
    ref.upsertCustomAgent(
      {
        id: input.id.trim(),
        name: input.name?.trim() || input.id.trim(),
        title: input.title?.trim() || input.name?.trim() || input.id.trim(),
        description: input.description ?? null,
        homepage: input.homepage ?? null,
        runtimeId: input.runtimeId ?? null,
        command: input.command.trim(),
        args: input.args ?? [],
        env: input.env ?? {},
        defaultCwd: input.defaultCwd ?? null,
        authHint: input.authHint ?? null,
        installHint: input.installHint ?? null,
      },
      BACKGROUND_CONTEXT,
    ),
  );
}

export async function deleteAgentProfile(agentId: string) {
  await withChordRef(StudioCatalog, {}, (ref) =>
    ref.removeCustomAgent({ agentId }, BACKGROUND_CONTEXT),
  );
}

export async function authenticateAgent(agentId: string, methodId: string) {
  const res = await withChordRef(AgentRuntime, { agentId }, (ref) =>
    ref.authenticate({ methodId }, BACKGROUND_CONTEXT),
  );
  if (!res.ok) throw new Error(res.error || "authenticate failed");
  return res;
}

export type {
  AccountProviderId,
  AgentAccountsSnapshot,
  HostSignInFlowView,
  ManagedAccountView,
  SignInMode,
  SignInPhase,
} from "../../shared/agent-accounts";

async function accountApiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, {
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json()) as { ok?: boolean; error?: string } & T;
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export async function fetchAgentAccounts(agentId: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(`/api/universal/agents/${encodeURIComponent(agentId)}/accounts`);
  return data.snapshot;
}

export async function selectAgentAccount(agentId: string, accountId: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(`/api/universal/agents/${encodeURIComponent(agentId)}/accounts/select`, {
    method: "POST",
    body: JSON.stringify({ accountId }),
  });
  return data.snapshot;
}

export async function createAgentAccount(agentId: string, label?: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(`/api/universal/agents/${encodeURIComponent(agentId)}/accounts/create`, {
    method: "POST",
    body: JSON.stringify({ label }),
  });
  return data.snapshot;
}

export async function saveCurrentAgentAccount(agentId: string, label?: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(`/api/universal/agents/${encodeURIComponent(agentId)}/accounts/save-current`, {
    method: "POST",
    body: JSON.stringify({ label }),
  });
  return data.snapshot;
}

export async function deleteAgentAccount(agentId: string, accountId: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(
    `/api/universal/agents/${encodeURIComponent(agentId)}/accounts/${encodeURIComponent(accountId)}`,
    { method: "DELETE" },
  );
  return data.snapshot;
}

export async function startAgentSignIn(
  agentId: string,
  opts: {
    mode?: import("../../shared/agent-accounts").SignInMode;
    accountId?: string;
    label?: string;
  } = {},
) {
  return accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
    terminal?: { ptyId: string; cwd: string };
  }>(`/api/universal/agents/${encodeURIComponent(agentId)}/sign-in/start`, {
    method: "POST",
    body: JSON.stringify(opts),
  });
}

export async function submitAgentSignInCode(agentId: string, flowId: string, code: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(
    `/api/universal/agents/${encodeURIComponent(agentId)}/sign-in/${encodeURIComponent(flowId)}/code`,
    {
      method: "POST",
      body: JSON.stringify({ code }),
    },
  );
  return data.snapshot;
}

export async function cancelAgentSignIn(agentId: string, flowId: string) {
  const data = await accountApiRequest<{
    snapshot: import("../../shared/agent-accounts").AgentAccountsSnapshot;
  }>(
    `/api/universal/agents/${encodeURIComponent(agentId)}/sign-in/${encodeURIComponent(flowId)}/cancel`,
    { method: "POST" },
  );
  return data.snapshot;
}

export async function logoutAgent(agentId: string) {
  return withChordRef(AgentRuntime, { agentId }, (ref) => ref.logout(BACKGROUND_CONTEXT));
}

export type McpServerInfoView = {
  port: number;
  url: string;
  name: string;
  protocolVersion?: string;
  supportedProtocolVersions?: readonly string[];
  legacyProtocolVersions?: readonly string[];
};

export async function getMcpInfo(): Promise<McpServerInfoView | null> {
  try {
    const res = await apiFetch("/api/universal/mcp-info");
    const data = await res.json();
    return data.ok ? data.info : null;
  } catch {
    return null;
  }
}

export interface ProjectMcpServerView {
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string | null;
  args: string[];
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
  source: string;
  pluginName: string | null;
  enabled: boolean;
  active: boolean;
}

export interface ProjectSkillView {
  name: string;
  title: string;
  description: string;
  source: string;
  pluginName: string | null;
  enabled: boolean;
}

export interface ProjectPluginView {
  name: string;
  title: string;
  version: string | null;
  description: string;
  source: string;
  enabled: boolean;
  skillCount: number;
  mcpCount: number;
  commandCount: number;
  ruleCount: number;
}

export interface ProjectCommandView {
  name: string;
  description: string;
  hint: string | null;
  source: string;
  pluginName: string | null;
  promptTemplate: string;
}

export interface ProjectRuleView {
  name: string;
  title: string;
  source: string;
  pluginName: string | null;
  bytes: number;
}

export interface ProjectExtensionsSnapshotView {
  cwd: string;
  sourcesFound: string[];
  trustStatus: "none" | "untrusted" | "changed" | "trusted";
  mcpTrusted: boolean;
  mcpFingerprint: string | null;
  trustedAt: number | null;
  mcpServers: ProjectMcpServerView[];
  skills: ProjectSkillView[];
  plugins: ProjectPluginView[];
  commands: ProjectCommandView[];
  rules: ProjectRuleView[];
  warnings: string[];
}

export type McpServerDiagnosticStateView =
  | "unconfigured"
  | "untrusted"
  | "changed"
  | "disabled"
  | "filtered"
  | "configured_not_injected"
  | "starting"
  | "init_failed"
  | "discovery_failed"
  | "connected"
  | "injected_unverified";

export interface McpServerDiagnosticEntryView {
  name: string;
  source: "builtin" | "global" | "project" | "session" | "runtime-native";
  transport: "stdio" | "http" | "sse" | "unknown";
  command: string | null;
  args: string[];
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
  state: McpServerDiagnosticStateView;
  stateLabel: string;
  reason: string | null;
  injectedIntoSession: boolean;
  runtimeStatus: string | null;
  tools: string[];
  toolsError: string | null;
}

export interface McpDiagnosticsSnapshotView {
  generatedAt: string;
  agentId: string | null;
  cwd: string | null;
  runtimeEnv: {
    runtimeId: string;
    command: string;
    resolvedCommand: string | null;
    args: string[];
    codexHome: string | null;
    accountProvider: string | null;
    activeAccountId: string | null;
    connected: boolean;
    agentInfo: unknown;
  } | null;
  globalConfig: {
    path: string;
    exists: boolean;
    serverCount: number;
    error: string | null;
    warnings: string[];
  };
  projectConfig: {
    cwd: string;
    sourcesFound: string[];
    trustStatus: "none" | "untrusted" | "changed" | "trusted";
    mcpTrusted: boolean;
    serverCount: number;
    activeCount: number;
    warnings: string[];
  } | null;
  session: {
    conversationId: number | null;
    externalSessionId: string | null;
    attached: boolean;
    sessionConfiguredCount: number;
    mcpStatus: "none" | "accepted" | "not_accepted" | "not_opened";
    restoreMethod: "new" | "resume" | "load" | null;
    openedAt: string | null;
    driftDetected: boolean;
  };
  runtimeProbe: {
    supported: boolean;
    probedAt: string | null;
    error: string | null;
    servers: Array<{
      name: string;
      runtimeStatus: string;
      tools: string[];
      toolsError: string | null;
      authStatus: string | null;
      serverInfo: { name: string; version: string } | null;
    }>;
  };
  servers: McpServerDiagnosticEntryView[];
  filtered: Array<{ name: string; source: string; reason: string }>;
  warnings: string[];
}

export async function getMcpDiagnostics(query: {
  agentId?: string | null;
  cwd?: string | null;
  conversationId?: number | null;
}): Promise<McpDiagnosticsSnapshotView | null> {
  try {
    const params = new URLSearchParams();
    if (query.agentId) params.set("agentId", query.agentId);
    if (query.cwd) params.set("cwd", query.cwd);
    if (query.conversationId != null && Number.isInteger(query.conversationId) && query.conversationId > 0) {
      params.set("conversationId", String(query.conversationId));
    }
    const qs = params.toString();
    const res = await apiFetch(`/api/universal/capabilities/diagnostics${qs ? `?${qs}` : ""}`);
    const data = (await res.json()) as { ok?: boolean; diagnostics?: McpDiagnosticsSnapshotView };
    return res.ok && data.ok && data.diagnostics ? data.diagnostics : null;
  } catch {
    return null;
  }
}

export async function reloadMcpServersApi(query: {
  agentId?: string | null;
  cwd?: string | null;
  conversationId?: number | null;
}): Promise<{
  reloaded: boolean;
  detachedSessions: number;
  diagnostics: McpDiagnosticsSnapshotView;
}> {
  const res = await apiFetch("/api/universal/capabilities/reload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      agentId: query.agentId ?? null,
      cwd: query.cwd ?? null,
      conversationId:
        query.conversationId != null &&
        Number.isInteger(query.conversationId) &&
        query.conversationId > 0
          ? query.conversationId
          : null,
    }),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    reloaded?: boolean;
    detachedSessions?: number;
    diagnostics?: McpDiagnosticsSnapshotView;
  };
  if (!res.ok || !data.ok || !data.diagnostics) {
    throw new Error(data.error || "重载 MCP 服务失败");
  }
  return {
    reloaded: Boolean(data.reloaded),
    detachedSessions: data.detachedSessions ?? 0,
    diagnostics: data.diagnostics,
  };
}

export async function getProjectCapabilities(cwd: string): Promise<ProjectExtensionsSnapshotView | null> {
  if (!cwd.trim()) return null;
  try {
    const res = await apiFetch(
      `/api/universal/capabilities/project?${new URLSearchParams({ cwd })}`,
    );
    const data = (await res.json()) as { ok?: boolean; project?: ProjectExtensionsSnapshotView };
    return res.ok && data.ok && data.project ? data.project : null;
  } catch {
    return null;
  }
}

export async function setProjectMcpTrustApi(
  cwd: string,
  trusted: boolean,
  fingerprint?: string,
): Promise<{ project: ProjectExtensionsSnapshotView; detachedSessions: number }> {
  const res = await apiFetch("/api/universal/capabilities/project/trust", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, trusted, ...(fingerprint ? { fingerprint } : {}) }),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    project?: ProjectExtensionsSnapshotView;
    detachedSessions?: number;
  };
  if (!res.ok || !data.ok || !data.project) {
    throw new Error(data.error || "更新项目 MCP 信任状态失败");
  }
  return { project: data.project, detachedSessions: data.detachedSessions ?? 0 };
}

export async function setProjectExtensionEnabledApi(
  cwd: string,
  kind: "server" | "skill" | "plugin",
  name: string,
  enabled: boolean,
): Promise<{ project: ProjectExtensionsSnapshotView; detachedSessions: number }> {
  const res = await apiFetch("/api/universal/capabilities/project/toggle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, kind, name, enabled }),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    project?: ProjectExtensionsSnapshotView;
    detachedSessions?: number;
  };
  if (!res.ok || !data.ok || !data.project) {
    throw new Error(data.error || "更新项目扩展开关失败");
  }
  return { project: data.project, detachedSessions: data.detachedSessions ?? 0 };
}

/** UNSTABLE providers/* (list | set | disable) routed through Chord AgentRuntime.requestAgent. */
export async function providersRpc(
  agentId: string,
  action: "list" | "set" | "disable",
  body: Record<string, unknown> = {},
) {
  return withChordRef(AgentRuntime, { agentId }, async (ref) => {
    if (!ref.status.value?.connected) {
      await ref.connect({}, BACKGROUND_CONTEXT).catch(() => {});
    }
    return ref.requestAgent(
      { method: `providers/${action}`, params: toStrictJson(body) },
      BACKGROUND_CONTEXT,
    );
  });
}

export async function fetchTerminalOutput(agentId: string, request: acp.TerminalOutputRequest): Promise<acp.TerminalOutputResponse> {
  const res = await apiFetch(`/api/universal/agents/${encodeURIComponent(agentId)}/terminal/${encodeURIComponent(request.terminalId)}?sessionId=${encodeURIComponent(request.sessionId)}`);
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || "终端暂不可用");
  return data.result;
}

export interface GitWorkspace {
  branch: string | null;
  branches: string[];
  worktrees: {
    dir: string;
    branch: string;
    head: string;
    snapshot: string;
    current: boolean;
    main: boolean;
    detached: boolean;
    bare: boolean;
    locked: boolean;
    prunable: boolean;
    reason: string;
  }[];
  worktreeError?: string | null;
  log: string;
  stashes: { id: string; label: string }[];
  github: string | null;
  index: string | null;
}
export type GitAction = "commit" | "branch" | "switch" | "worktree" | "worktree-existing" | "stash" | "apply" | "merge";
export async function gitWorkspace(cwd: string): Promise<GitWorkspace> {
  const res = await apiFetch("/api/universal/git/workspace?" + new URLSearchParams({ cwd }));
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "无法加载仓库");
  return data;
}
export async function gitOperation(
  cwd: string,
  route: "action" | "hunk" | "unstage" | "worktree",
  body: Record<string, string | undefined>,
) {
  const res = await apiFetch("/api/universal/git/" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, ...body }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "操作失败");
  return data.message as string | undefined;
}

export async function gitCreateWorktree(
  cwd: string,
  branchName: string,
  existing = false,
): Promise<{ message?: string; worktreePath: string }> {
  const res = await apiFetch("/api/universal/git/action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      cwd,
      action: existing ? "worktree-existing" : "worktree",
      value: branchName,
    }),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    message?: string;
    worktreePath?: string;
  };
  if (!data.ok || !data.worktreePath) {
    throw new Error(data.error || "创建独立工作树失败");
  }
  return { message: data.message, worktreePath: data.worktreePath };
}
