/**
 * Pure data helpers and registry for ACP tool calls.
 * Kept strictly in this non-component module so React Fast Refresh (HMR)
 * in AcpToolWidgets.tsx remains fully active without invalidation warnings.
 */

export type ToolCallStatus = "pending" | "in_progress" | "running" | "completed" | "failed" | "cancelled";

export interface WidgetTool {
  id: string;
  title: string;
  kind?: string;
  status: ToolCallStatus;
  startedAt?: number;
  completedAt?: number;
  name?: string;
  rawInput?: unknown;
  content?: import("@agentclientprotocol/sdk").ToolCallContent[];
  locations?: Array<{ path: string; line?: number }>;
  rawOutput?: unknown;
  rawError?: unknown;
  outputOverflow?: {
    path: string;
    totalBytes: number;
    droppedBytes: number;
    droppedLines: number;
  } | null;
  exitCode?: number | null;
}

export function isToolActive(status?: string): boolean {
  return status === "in_progress" || status === "running" || status === "pending";
}

export function isToolTerminal(status?: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Normalize a tool call's display status once its enclosing turn has already settled.
 * Prevents historical settled turns (including pre-fix DB rows) from showing
 * frozen `执行中` / `待执行` indicators forever.
 */
export function resolveSettledToolStatus(
  status: ToolCallStatus,
  running: boolean,
  turnStatus?: "done" | "cancelled" | "error" | "interrupted",
): ToolCallStatus {
  if (running || !isToolActive(status)) return status;
  if (turnStatus === "cancelled" || turnStatus === "interrupted") return "cancelled";
  if (turnStatus === "error") return "failed";
  return "completed";
}

export const TOOL_ACTIVITY_LABELS = {
  approval: "待审批",
  failed: "失败",
  running: "执行中",
  pending: "待执行",
  completed: "成功",
  no_match: "无匹配",
  cancelled: "已取消",
  unknown: "状态未知",
} as const;

export type ToolActivityState = keyof typeof TOOL_ACTIVITY_LABELS;

function readRecordField(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  return (obj as Record<string, unknown>)[key];
}

export function extractExitCode(tc: Pick<WidgetTool, "exitCode" | "rawOutput">): number | undefined {
  if (typeof tc.exitCode === "number" && Number.isFinite(tc.exitCode)) {
    return tc.exitCode;
  }
  const candidates = [tc.rawOutput, readRecordField(tc, "result")];
  for (const cand of candidates) {
    if (!cand || typeof cand !== "object" || Array.isArray(cand)) continue;
    const rec = cand as Record<string, unknown>;
    for (const key of ["exitCode", "exit_code", "code"]) {
      if (typeof rec[key] === "number" && Number.isFinite(rec[key])) {
        return rec[key] as number;
      }
    }
  }
  return undefined;
}

function rawFullCommand(
  tc: Pick<WidgetTool, "title" | "rawInput"> & Partial<Pick<WidgetTool, "kind" | "name">>,
): string {
  const cmd = strField(tc.rawInput, ["CommandLine", "command", "cmd", "script", "code"]);
  if (cmd) return cmd.trim();
  return resolveWidgetKey(tc) === "terminal" ? (tc.title || "").trim() : "";
}

function unwrapShellLauncher(command: string): string {
  const match = command.match(/^(?:\/[\w./-]+\/)?(?:ba|z|da|k|a)?sh\s+-[a-zA-Z]*c\s+([\s\S]+)$/);
  if (!match) return command;
  const body = match[1].trim();
  if (body.length >= 2 && body.startsWith("\"") && body.endsWith("\"")) {
    return body.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (body.length >= 2 && body.startsWith("'") && body.endsWith("'")) {
    return body.slice(1, -1).replace(/'\\''/g, "'");
  }
  return body;
}

function splitTopLevelShellSegments(script: string, separators: "statements" | "pipes"): string[] {
  const segments: string[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    const next = script[i + 1];

    if (quote === "'") {
      buf += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (ch === "\\" && next !== undefined) {
      buf += ch + next;
      i++;
      continue;
    }

    if (quote === '"') {
      buf += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      buf += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      buf += ch;
      continue;
    }

    if (parenDepth === 0) {
      if (separators === "statements") {
        if (ch === ";" || ch === "\n") {
          if (buf.trim()) segments.push(buf.trim());
          buf = "";
          continue;
        }
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          if (buf.trim()) segments.push(buf.trim());
          buf = "";
          i++;
          continue;
        }
      } else if (ch === "|" && next !== "|" && script[i - 1] !== "|") {
        if (buf.trim()) segments.push(buf.trim());
        buf = "";
        continue;
      }
    }

    buf += ch;
  }

  if (buf.trim()) segments.push(buf.trim());
  return segments;
}

function tokenizeSimpleWords(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      cur += next;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const PURE_FILTER_COMMANDS = new Set([
  "head",
  "tail",
  "sort",
  "uniq",
  "cut",
  "wc",
  "tr",
  "cat",
  "tee",
]);

const BENIGN_NO_MATCH_COMMANDS = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "ugrep",
  "which",
  "type",
  "hash",
  "whereis",
  "test",
  "[",
  "[[",
  "diff",
  "cmp",
  "pgrep",
  "pidof",
]);

function extractStageInvocation(stage: string): { cmd: string; args: string[] } | null {
  const words = tokenizeSimpleWords(stage);
  let idx = 0;

  while (idx < words.length) {
    const w = words[idx];
    if (w === "!" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      idx++;
      continue;
    }
    const base = w.includes("/") ? w.slice(w.lastIndexOf("/") + 1) : w;
    if (base === "env") {
      idx++;
      while (idx < words.length) {
        const arg = words[idx];
        if (arg === "-u" || arg === "-C") {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      idx += 2;
      continue;
    }
    return { cmd: base, args: words.slice(idx + 1) };
  }
  return null;
}

function isBenignNoMatchInvocation(inv: { cmd: string; args: string[] }): boolean {
  if (BENIGN_NO_MATCH_COMMANDS.has(inv.cmd)) return true;
  if (inv.cmd === "command") {
    return inv.args.some((a) => a === "-v" || a === "-V");
  }
  if (inv.cmd === "git") {
    const sub = inv.args.find((a) => !a.startsWith("-"));
    if (sub === "grep") return true;
    if (sub === "diff" && inv.args.some((a) => a === "--quiet" || a === "--exit-code")) return true;
  }
  return false;
}

function collectToolOutputForErrorCheck(tc: WidgetTool): { combined: string; stderr: string } {
  let combined = "";
  let stderr = "";

  if (typeof tc.rawOutput === "string") {
    combined = tc.rawOutput;
  } else if (tc.rawOutput && typeof tc.rawOutput === "object" && !Array.isArray(tc.rawOutput)) {
    const rec = tc.rawOutput as Record<string, unknown>;
    if (typeof rec.stderr === "string") stderr = rec.stderr;
    if (typeof rec.aggregatedOutput === "string") combined = rec.aggregatedOutput;
    else if (typeof rec.output === "string") combined = rec.output;
    else if (typeof rec.stdout === "string") combined = rec.stdout;
  }

  if (!combined && Array.isArray(tc.content)) {
    combined = tc.content
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        const inner = (block as { content?: { text?: unknown }; text?: unknown }).content;
        if (inner && typeof inner.text === "string") return inner.text;
        return typeof (block as { text?: unknown }).text === "string" ? String((block as { text?: unknown }).text) : "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return { combined, stderr };
}

const GENUINE_CLI_ERROR_RE = new RegExp(
  [
    String.raw`^(?:zsh|bash|sh|dash|cat|sed|awk|rg|grep|git|cp|mv|rm|mkdir|chmod|node|bun|npm|pnpm|yarn|python3?):.*(?:No such file or directory|Permission denied|command not found|Not a directory|Is a directory|syntax error|parse error|unrecognized|invalid option|cannot open|failed to)`,
    String.raw`^fatal:\s+`,
    String.raw`^(?:AssertionError|SyntaxError|TypeError|ReferenceError|RangeError|SQLiteError):\s+`,
    String.raw`^FAIL\s+\S+`,
    String.raw`Failed Tests\s+\d+`,
    String.raw`^error: script ".*" exited with code`,
    String.raw`^error TS\d+:`,
  ].join("|"),
  "im",
);

/**
 * Returns true when a shell/search tool exited with code `1` strictly due to a
 * POSIX "no match / probe false" result (`rg`, `grep`, `git grep`, `command -v`,
 * `which`, `test`, `diff`, etc.) with no genuine CLI or runtime error output.
 * Never suppresses exit codes >= 2, test/build failures, or explicit errors.
 */
export function isBenignNoMatchExit(tc?: WidgetTool): boolean {
  if (!tc) return false;
  const exitCode = extractExitCode(tc);
  if (exitCode !== 1) return false;
  if (tc.rawError != null && String(tc.rawError).trim() !== "") return false;

  const fullCmd = rawFullCommand(tc);
  if (!fullCmd) return false;

  const unwrapped = unwrapShellLauncher(fullCmd);
  const statements = splitTopLevelShellSegments(unwrapped, "statements");
  const lastStatement = statements[statements.length - 1];
  if (!lastStatement) return false;

  const pipeStages = splitTopLevelShellSegments(lastStatement, "pipes");
  if (pipeStages.length === 0) return false;

  let targetStageIdx = pipeStages.length - 1;
  let inv = extractStageInvocation(pipeStages[targetStageIdx]);
  while (inv && PURE_FILTER_COMMANDS.has(inv.cmd) && targetStageIdx > 0) {
    targetStageIdx--;
    inv = extractStageInvocation(pipeStages[targetStageIdx]);
  }
  if (!inv || !isBenignNoMatchInvocation(inv)) return false;

  const { combined, stderr } = collectToolOutputForErrorCheck(tc);
  if (stderr.trim().length > 0) return false;
  if (combined && GENUINE_CLI_ERROR_RE.test(combined)) return false;

  return true;
}

export function toolActivityStatus(
  status: string | undefined,
  awaitingApproval: boolean,
  tool?: WidgetTool,
): ToolActivityState {
  if (awaitingApproval && !isToolTerminal(status)) return "approval";
  if (status === "in_progress" || status === "running") return "running";
  if (status === "failed" && isBenignNoMatchExit(tool)) return "no_match";
  if (status === "pending" || status === "completed" || status === "failed" || status === "cancelled") return status;
  return "unknown";
}

export type WidgetKey = "terminal" | "file-read" | "file-edit" | "search";

/** Human-readable text out of unknown tool payloads, capped. */
export function toolText(v: unknown, cap = 4000): string {
  let s = "";
  if (typeof v === "string") s = v;
  else if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") s = String(v);
  else if (v == null) return "";
  else {
    try {
      s = JSON.stringify(v, null, 1);
    } catch {
      return "";
    }
  }
  return s.length > cap ? s.slice(0, cap) + "\n…[truncated]" : s;
}

export function firstLines(text: string, n: number): { shown: string; total: number } {
  const all = text.split("\n");
  return { shown: all.slice(0, n).join("\n"), total: all.length };
}

export function lastLines(text: string, n: number): { shown: string; total: number } {
  const all = text.split("\n");
  return { shown: all.slice(-n).join("\n"), total: all.length };
}

export function extractFileFromTool(title: string): string | null {
  if (!title) return null;
  const match = title.match(/([a-zA-Z0-9_\-./\\]+\.[a-zA-Z0-9]{1,10})/);
  if (match) {
    const candidate = match[1];
    if (
      candidate.includes("/") ||
      candidate.includes("\\") ||
      /\.(tsx?|jsx?|json|md|css|html|rs|py|go|cs)$/i.test(candidate)
    ) {
      return candidate;
    }
  }
  return null;
}

export function strField(obj: unknown, keys: string[]): string | null {
  if (!obj || typeof obj !== "object") return null;
  for (const k of keys) {
    const v = (obj as Record<string, unknown>)[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}

/** Best-effort file path: locations -> params -> title. */
export function toolPath(tc: Pick<WidgetTool, "title" | "locations" | "rawInput">): string | null {
  const loc = tc.locations?.find((l) => l && typeof l.path === "string" && l.path);
  if (loc) return loc.path;
  const fromParams = strField(tc.rawInput, [
    "path",
    "Path",
    "TargetFile",
    "AbsolutePath",
    "FilePath",
    "filePath",
    "file",
    "filename",
    "ArtifactPath",
    "pattern",
    "dir",
    "directory",
    "DirectoryPath",
    "SearchPath",
  ]);
  if (fromParams) return fromParams;
  return extractFileFromTool(tc.title);
}

/**
 * Best-effort command line: reads explicit command fields from `rawInput`,
 * and only falls back to `tc.title` when the tool is actually a terminal/execute tool.
 */
export function toolCommand(
  tc: Pick<WidgetTool, "title" | "rawInput"> & Partial<Pick<WidgetTool, "kind" | "name">>,
): string {
  const cmd = strField(tc.rawInput, ["CommandLine", "command", "cmd", "script", "code"]);
  if (cmd) {
    const oneLine = cmd.trim().replace(/\s+/g, " ");
    return oneLine.length > 200 ? oneLine.slice(0, 199) + "…" : oneLine;
  }
  return resolveWidgetKey(tc) === "terminal" ? tc.title : "";
}

/** Heuristic: at least 2 +/- content lines => looks like a diff. */
export function isDiffText(t: string): boolean {
  let hits = 0;
  for (const line of t.split("\n")) {
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
      if (++hits >= 2) return true;
    }
  }
  return false;
}

/** kind -> name -> title, conservative; unknown => null (generic row). */
export function resolveWidgetKey(tc: Pick<WidgetTool, "title" | "kind" | "name">): WidgetKey | null {
  const kind = (tc.kind || "").toLowerCase();
  if (kind === "execute" || kind === "terminal") return "terminal";
  if (kind === "edit" || kind === "diff") return "file-edit";
  if (kind === "read" || kind === "file") return "file-read";
  if (kind === "search") return "search";

  const name = (tc.name || "").toLowerCase();
  if (
    /^(run_|exec|terminal|shell|bash|sh_|powershell)/.test(name) ||
    /^(runcommand|executecommand|bash|powershell|cmd|sh)$/.test(name) ||
    name.includes("command")
  ) return "terminal";

  if (
    /^(write_|replace_|multi_|sed|edit|apply_|patch|create_file|delete_file|remove_file)/.test(name) ||
    /^(writefile|writetofile|editfile|write|edit|patch|createfile|deletefile)$/.test(name)
  ) return "file-edit";

  if (
    /^(read_|view_|cat|list_|show_|fetch_)/.test(name) ||
    /^(readfile|viewfile|viewfileoutline|viewcodeitem|listfiles|listdir|read|view|cat|list|glob|dir|ls)$/.test(name)
  ) return "file-read";

  if (
    /^(find_|grep|search)/.test(name) ||
    /search|grep/.test(name) ||
    /^(searchfiles|findfiles|findbyname|find|grep)$/.test(name)
  ) return "search";

  const title = tc.title || "";
  if (/^(run|exec|npm|bun|yarn|node|python|git|docker|ls|cd|mkdir|rm|echo|chmod|cargo|go|cat)\s/i.test(title)) {
    return /^(cat|ls)\s/i.test(title) ? "file-read" : "terminal";
  }
  if (/^(read|view|show|list)\s/i.test(title)) return "file-read";
  return null;
}

/** True when a tool call mutates a workspace file (edit/diff/write/delete). */
export function isFileEditTool(
  tc: Pick<WidgetTool, "title" | "kind" | "name" | "content">,
): boolean {
  const kind = (tc.kind || "").toLowerCase();
  if (kind === "edit" || kind === "diff" || kind === "delete") return true;
  if (Array.isArray(tc.content) && tc.content.some((c) => c && typeof c === "object" && c.type === "diff")) {
    return true;
  }
  return resolveWidgetKey(tc) === "file-edit";
}

/** Detects opaque machine-generated tool call IDs (e.g. call_01a..., tc-123..., hex/uuid hashes). */
export function isRawToolCallId(str?: string | null): boolean {
  if (!str || typeof str !== "string") return false;
  const s = str.trim();
  if (!s) return false;
  if (/^call_[a-zA-Z0-9_-]+$/i.test(s)) return true;
  if (/^tc-\d+-[a-z0-9]+$/i.test(s)) return true;
  if (/^tool-\d+.*$/i.test(s)) return true;
  if (/^[0-9a-f]{20,64}$/i.test(s)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (s === "Tool call" || s === "tool_call" || s === "工具调用") return true;
  return false;
}

/** Human-friendly action verb or category from tool name/kind. */
export function friendlyToolActionName(name?: string, kind?: string): string {
  const n = (name || "").toLowerCase().trim();
  const k = (kind || "").toLowerCase().trim();

  // File Read / Browse
  if (/^(read_file|readfile|view_file|viewfile|cat|read|view)$/i.test(n) || k === "read" || k === "file") {
    return "读取文件";
  }
  if (/^(list_files|listfiles|list_dir|listdir|glob|dir|ls|list)$/i.test(n)) {
    return "浏览目录";
  }

  // File Write / Edit
  if (/^(write_file|writefile|write|create_file|createfile)$/i.test(n)) {
    return "新建文件";
  }
  if (/^(edit_file|editfile|edit|replace_file_content|multi_replace_file_content|patch|apply_diff)$/i.test(n) || k === "edit" || k === "diff") {
    return "编辑文件";
  }

  // Search
  if (/^(grep_search|grep|search_files|searchfiles|find_files|findfiles|search|find)$/i.test(n) || k === "search") {
    return "搜索代码";
  }

  // Terminal / Execute
  if (/^(run_command|runcommand|execute_command|executecommand|bash|sh|powershell|cmd|terminal|exec|execute)$/i.test(n) || k === "execute" || k === "terminal") {
    return "执行命令";
  }

  if (name && name.trim()) {
    return name.trim();
  }
  return "工具调用";
}

/**
 * Resolves a human-friendly display title for a tool call.
 * If tc.title is already informative and not a raw hash/ID, it is returned directly.
 * Otherwise, synthesizes a title using name, filePath, command, or search query.
 */
export function resolveToolDisplayTitle(
  tc: Pick<WidgetTool, "id" | "title"> & Partial<Pick<WidgetTool, "name" | "kind" | "rawInput" | "locations">>
): string {
  const currentTitle = (tc.title || "").trim();
  if (currentTitle && !isRawToolCallId(currentTitle)) {
    return currentTitle;
  }

  const action = friendlyToolActionName(tc.name, tc.kind);
  const path = toolPath(tc);
  if (path) {
    return `${action}: ${path}`;
  }

  const cmd = strField(tc.rawInput, ["CommandLine", "command", "cmd", "script", "code"]);
  if (cmd) {
    const oneLine = cmd.trim().replace(/\s+/g, " ");
    const preview = oneLine.length > 80 ? oneLine.slice(0, 77) + "…" : oneLine;
    return `${action}: ${preview}`;
  }

  const query = strField(tc.rawInput, ["pattern", "query", "search", "keyword"]);
  if (query) {
    const qPreview = query.length > 50 ? query.slice(0, 47) + "…" : query;
    return `${action}: "${qPreview}"`;
  }

  if (tc.name && tc.name.trim()) {
    const friendly = friendlyToolActionName(tc.name, tc.kind);
    return friendly !== tc.name ? `${friendly} (${tc.name})` : tc.name;
  }

  if (tc.id) {
    const shortId = tc.id.length > 16 ? `${tc.id.slice(0, 8)}…` : tc.id;
    return `工具调用 (${shortId})`;
  }

  return "工具调用";
}

/** 真实耗时格式化（客户端 wall-clock 打点，无数据时不渲染）。 */
export function fmtElapsed(ms: number): string {
  if (ms < 0) return "";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}分${String(s).padStart(2, "0")}s`;
}

