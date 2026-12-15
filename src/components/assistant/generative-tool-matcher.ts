/**
 * Strict, false-positive-free matcher for Studio Generative UI MCP tool calls.
 *
 * Only genuinely invoked `studio-ui` generative tools (`show_interactive_card`,
 * `render_editorial_diagram`, `render_react_sandbox`, `prompt_form`) may be
 * promoted into interactive cards. Shell commands, file reads/edits, searches,
 * and arbitrary stdout that merely mention those identifiers in code or text
 * MUST stay regular tool rows.
 */

export type GenerativeToolName =
  | "present_gen_ui"
  | "patch_gen_ui"
  | "show_interactive_card"
  | "render_editorial_diagram"
  | "render_react_sandbox"
  | "prompt_form"
  | "codemode_presentations";

type JsonRecord = Record<string, unknown>;

const GENERATIVE_TOOL_SET: ReadonlySet<string> = new Set<GenerativeToolName>([
  "present_gen_ui",
  "patch_gen_ui",
  "show_interactive_card",
  "render_editorial_diagram",
  "render_react_sandbox",
  "prompt_form",
]);

/** Tool kinds that represent built-in shell / filesystem / search / network tools, never Studio UI cards. */
const NON_GENERATIVE_TOOL_KINDS: ReadonlySet<string> = new Set([
  "execute",
  "terminal",
  "read",
  "file",
  "edit",
  "diff",
  "write",
  "search",
  "delete",
  "move",
  "fetch",
  "think",
  "plan",
]);

/** Built-in agent tool names that must never be hijacked into generative UI cards. */
const NON_GENERATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "shell",
  "bash",
  "zsh",
  "sh",
  "dash",
  "powershell",
  "pwsh",
  "cmd",
  "terminal",
  "run_command",
  "runcommand",
  "execute_command",
  "executecommand",
  "command_execution",
  "read",
  "read_file",
  "readfile",
  "view_file",
  "viewfile",
  "cat",
  "edit",
  "edit_file",
  "editfile",
  "write",
  "write_file",
  "writefile",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "patch",
  "grep",
  "grep_search",
  "rg",
  "glob",
  "find",
  "find_by_name",
  "find_files",
  "ls",
  "list_dir",
  "list_files",
  "web_fetch",
  "search_web",
  "search",
]);

const SHELL_COMMAND_PREFIX_RE =
  /^\s*(?:\/[\w./-]+\/)?(?:python3?|bash|zsh|sh|dash|rg|grep|egrep|fgrep|sed|awk|cat|head|tail|nl|git|node|bun|bunx|npm|npx|pnpm|yarn|cargo|go|ls|find|fd)\b/i;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function readTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function tryParseJsonRecord(raw: string): JsonRecord | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

export function isGenerativeToolName(clean: string): clean is GenerativeToolName {
  return GENERATIVE_TOOL_SET.has(clean);
}

/**
 * Match a pure tool identifier (optionally namespaced like `studio-ui__render_editorial_diagram`,
 * `mcp__studio-ui__prompt_form`, or `studio-ui.show_interactive_card`), rejecting free-form
 * prose, code snippets, or shell commands.
 */
function matchExactGenerativeIdentifier(raw: string): GenerativeToolName | "" {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || /[(){};'"`\n\r]/.test(trimmed)) {
    return "";
  }
  const lowered = trimmed.toLowerCase();
  if (isGenerativeToolName(lowered)) return lowered;

  const stripped = lowered
    .replace(/^(?:mcp__)?(?:tools?__)?studio[-_]ui[:_./]+/i, "")
    .replace(/^mcp__/i, "");
  if (isGenerativeToolName(stripped)) return stripped;

  if (stripped.includes("__")) {
    const segs = stripped.split("__").filter(Boolean);
    const last = segs[segs.length - 1] ?? "";
    if (isGenerativeToolName(last)) return last;
  }
  const tail = stripped.split(/[:./]/).pop()?.replace(/^_+|_+$/g, "") ?? "";
  return isGenerativeToolName(tail) ? tail : "";
}

/**
 * Require an explicit JS/PTC `studio-ui` invocation targeting one of the 4 generative tools,
 * e.g. `tools["studio-ui"].render_editorial_diagram(` or `studio-ui.show_interactive_card(`.
 */
export function hasStudioUiCallContext(code: string): boolean {
  if (!code || SHELL_COMMAND_PREFIX_RE.test(code)) return false;
  return (
    /tools\s*\[\s*["']?studio[-_]ui["']?\s*\]\s*\.\s*(?:present_gen_ui|patch_gen_ui|render_editorial_diagram|show_interactive_card|render_react_sandbox|prompt_form)\s*\(/i.test(
      code,
    ) ||
    /(?:^|[^\w/])studio[-_]ui\s*[._]\s*(?:present_gen_ui|patch_gen_ui|render_editorial_diagram|show_interactive_card|render_react_sandbox|prompt_form)\s*\(/i.test(
      code,
    )
  );
}

/**
 * 规范化生成式工具名：支持多种代理客户端的调用和命名格式，包括：
 * - "present_gen_ui" / "patch_gen_ui"
 * - "render_editorial_diagram"
 * - "studio-ui_present_gen_ui"
 * - "studio-ui.present_gen_ui"
 * - "studio-ui/present_gen_ui"
 * - "tools[\"studio-ui\"].present_gen_ui"
 * - "await tools[\"studio-ui\"].present_gen_ui({ ... })"
 */
export function normalizeGenerativeToolName(name?: string): string {
  if (!name || typeof name !== "string") return "";
  const str = name.trim();

  const exact = matchExactGenerativeIdentifier(str);
  if (exact) return exact;

  // 1. 优先使用非字母数字前界匹配原生生成式工具名
  //    真 agent (OpenCode / Claude) 常发 studio-ui__present_gen_ui，
  //    \b 跨不过下划线 _，因此用 (?:^|[^a-zA-Z0-9]) 覆盖前缀下划线、双下划线或表达式。
  const match = str.match(
    /(?:^|[^a-zA-Z0-9])(present_gen_ui|patch_gen_ui|render_editorial_diagram|show_interactive_card|render_react_sandbox|prompt_form)\b/i,
  );
  if (match) {
    return match[1].toLowerCase();
  }

  // 2. 剥离可能的代理调用前缀与参数括号
  let clean = str.toLowerCase();
  clean = clean.replace(/^.*tools\s*\[\s*["']?studio[-_]ui["']?\s*\]\.?/i, "");
  clean = clean.replace(/^(?:mcp__)?(?:tools?__)?studio[-_]ui[:_./]+/i, "");
  clean = clean.split(/[({\s]/)[0] ?? "";

  // 3. 兼容 MCP 命名空间分隔（studio-ui__xxx / mcp__studio-ui__xxx）
  let namespaced = clean.replace(/^mcp__/i, "");
  if (namespaced.includes("__")) {
    const segs = namespaced.split("__").filter(Boolean);
    namespaced = segs.length > 0 ? segs[segs.length - 1]! : namespaced;
  }
  namespaced = namespaced.replace(/^_+|_+$/g, "");
  if (namespaced && isGenerativeToolName(namespaced)) {
    return namespaced;
  }
  return clean;
}

export function resolveGenerativeToolName(tcOrName: unknown): string {
  if (!tcOrName) return "";
  if (typeof tcOrName === "string") {
    const exact = matchExactGenerativeIdentifier(tcOrName);
    if (exact) return exact;
    if (hasStudioUiCallContext(tcOrName)) {
      const normalized = normalizeGenerativeToolName(tcOrName);
      return isGenerativeToolName(normalized) ? normalized : "";
    }
    return "";
  }

  const record = asRecord(tcOrName);
  if (!record) return "";

  const nameStr = readTrimmed(record.name);
  const kindStr = readTrimmed(record.kind)?.toLowerCase();
  const titleStr = readTrimmed(record.title);

  // 1. Direct exact match on `record.name` (highest confidence: MCP tool name itself).
  if (nameStr) {
    const directName = matchExactGenerativeIdentifier(nameStr);
    if (directName) return directName;
    if (NON_GENERATIVE_TOOL_NAMES.has(nameStr.toLowerCase())) {
      return "";
    }
  }

  // 2. Non-generative built-in tool kinds (shell/execute, read, edit, search, etc.)
  //    must NEVER be hijacked into generative UI cards even if their command/code mentions one.
  if (kindStr && NON_GENERATIVE_TOOL_KINDS.has(kindStr)) {
    return "";
  }

  const rawInputField = record.rawInput;
  const rawInput = asRecord(rawInputField);
  const parsedInput =
    rawInput ?? (typeof rawInputField === "string" ? tryParseJsonRecord(rawInputField) : undefined);

  // Shell command payloads (`rawInput.command` / `CommandLine`) are terminal executions, not Studio UI cards.
  if (readTrimmed(parsedInput?.command) || readTrimmed(parsedInput?.CommandLine)) {
    return "";
  }

  // 3. Antigravity / generic MCP router: `{ ToolName, ServerName, Arguments }`.
  const routedToolName = readTrimmed(parsedInput?.ToolName ?? parsedInput?.tool);
  if (routedToolName) {
    const serverName = readTrimmed(parsedInput?.ServerName ?? parsedInput?.server)?.toLowerCase();
    if (!serverName || serverName === "studio-ui" || serverName === "studio_ui") {
      const routed = matchExactGenerativeIdentifier(routedToolName);
      if (routed) return routed;
    }
  }

  // 4. OpenCode PTC / MCP output metadata & Pi Code Mode presentations.
  const rawOutput = asRecord(record.rawOutput);
  const structuredOutput = asRecord(rawOutput?.structuredContent) ?? rawOutput;
  if (
    structuredOutput?.kind === "codemode-result" &&
    Array.isArray(structuredOutput.presentations) &&
    structuredOutput.presentations.length > 0
  ) {
    return "codemode_presentations";
  }

  const metadata = asRecord(rawOutput?.metadata);
  const firstCall = Array.isArray(metadata?.toolCalls)
    ? asRecord(metadata.toolCalls[0])
    : undefined;

  for (const metaTool of [readTrimmed(firstCall?.tool), readTrimmed(rawOutput?.tool)]) {
    if (metaTool) {
      const matched = matchExactGenerativeIdentifier(metaTool);
      if (matched) return matched;
    }
  }

  // 5. Title: either an exact generative tool identifier OR an explicit `studio-ui` JS call expression.
  if (titleStr) {
    const exactTitle = matchExactGenerativeIdentifier(titleStr);
    if (exactTitle) return exactTitle;
    if (hasStudioUiCallContext(titleStr)) {
      const normalized = normalizeGenerativeToolName(titleStr);
      if (isGenerativeToolName(normalized)) return normalized;
    }
  }

  // 6. OpenCode PTC sandbox `code` / `script` with explicit `tools["studio-ui"].<tool>(` call context.
  for (const scriptCandidate of [readTrimmed(rawInput?.code), readTrimmed(rawInput?.script)]) {
    if (scriptCandidate && hasStudioUiCallContext(scriptCandidate)) {
      const normalized = normalizeGenerativeToolName(scriptCandidate);
      if (isGenerativeToolName(normalized)) return normalized;
    }
  }

  return "";
}

export function isGenerativeTool(tcOrName: unknown): boolean {
  if (!tcOrName) return false;
  return Boolean(resolveGenerativeToolName(tcOrName));
}
