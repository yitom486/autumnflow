/**
 * Slash-command helpers (pure, unit-tested).
 *
 * ACP: agents advertise commands via `available_commands_update`
 * ({ name, description, input?: { hint } }); invoking one is just sending
 * `/name args` as ordinary prompt text. Local commands are handled entirely
 * client-side and never reach the agent.
 */

export interface SlashCommand {
  name: string;
  description?: string;
  /** ACP AvailableCommand.input.hint — placeholder for the argument. */
  hint?: string;
  /** Built into AutumnFlow (client action or prompt-expanding shortcut). */
  local?: boolean;
  /** Defined by project `.agents/commands/*.md` or `.agent/commands/*.md`. */
  project?: boolean;
  /** Markdown prompt template for project-defined slash commands. */
  promptTemplate?: string;
  /** Source file relative path for project-defined commands. */
  source?: string;
  /** `"prompt"` expands into a directed user prompt sent to the agent; default `"action"` runs locally. */
  kind?: "action" | "prompt";
}

export interface ExpandedPromptCommand {
  name: string;
  arg: string;
  /** Clean text displayed in the user's chat bubble and restored on failure. */
  displayText: string;
  /** Expanded prompt text delivered to the agent. */
  prompt: string;
}

/** `/` token at the end of the text: any non-space chars (`/review:pr`, `/a.b`). */
const SLASH_TOKEN_RE = /(^|\s)(\/[^\s/]*)$/;

export function matchSlashToken(text: string): string | null {
  const m = text.match(SLASH_TOKEN_RE);
  return m ? m[2] : null;
}

export function replaceSlashToken(text: string, name: string): string {
  const full = name.startsWith("/") ? name : `/${name}`;
  return text.replace(SLASH_TOKEN_RE, `$1${full} `);
}

/** Normalize the raw ACP list, keeping name / description / input.hint. */
export function normalizeAgentCommands(raw: unknown): SlashCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: SlashCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim().replace(/^\//, "") : "";
    if (!name || /\s/.test(name) || seen.has(name)) continue;
    seen.add(name);
    const input = r.input as Record<string, unknown> | null | undefined;
    const hint = input && typeof input.hint === "string" && input.hint.trim() ? input.hint.trim() : undefined;
    out.push({
      name,
      ...(typeof r.description === "string" && r.description ? { description: r.description } : {}),
      ...(hint ? { hint } : {}),
    });
  }
  return out;
}

export const LOCAL_COMMANDS: SlashCommand[] = [
  { name: "diagram", description: "用出版级矢量图呈现流程/架构/时序/导图", hint: "主题或流程（可留空）", local: true, kind: "prompt" },
  { name: "ui", description: "生成可交互 GenUI 视图/滑块模拟器/对比面板", hint: "主题或分析需求（可留空）", local: true, kind: "prompt" },
  { name: "sandbox", description: "生成实时可交互 React/HTML 前端原型", hint: "组件或原型需求（可留空）", local: true, kind: "prompt" },
  { name: "clear", description: "清空当前对话视图", local: true, kind: "action" },
  { name: "mode", description: "切换会话模式", hint: "模式 ID 或名称", local: true, kind: "action" },
  { name: "help", description: "列出可用命令", local: true, kind: "action" },
];

/** Agent commands first; a local command is hidden when the agent defines the same name. */
export function mergeCommands(agent: SlashCommand[], local: SlashCommand[] = LOCAL_COMMANDS): SlashCommand[] {
  const names = new Set(agent.map((c) => c.name));
  return [...agent, ...local.filter((c) => !names.has(c.name))];
}

export function filterCommands(list: SlashCommand[], token: string | null): SlashCommand[] {
  if (token == null) return [];
  const q = token.replace(/^\//, "").toLowerCase();
  if (!q) return list;
  const starts = list.filter((c) => c.name.toLowerCase().startsWith(q));
  const contains = list.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  return [...starts, ...contains];
}

/** If `text` invokes a local action command (not shadowed by the agent), return it. */
export function parseLocalCommand(text: string, agent: SlashCommand[]): { name: string; arg: string } | null {
  const m = text.trim().match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const name = m[1];
  if (agent.some((c) => c.name === name)) return null;
  const cmd = LOCAL_COMMANDS.find((c) => c.name === name);
  if (!cmd || cmd.kind === "prompt") return null;
  return { name, arg: (m[2] || "").trim() };
}

/**
 * Expand a built-in prompt shortcut (`/diagram`, `/ui`, `/sandbox`) into an explicit
 * instruction for the agent while preserving the concise slash command as `displayText`.
 * Shadowed automatically if the active agent advertises a command with the same name.
 */
export function expandPromptCommand(text: string, agent: SlashCommand[]): ExpandedPromptCommand | null {
  const trimmed = text.trim();
  const m = trimmed.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const name = m[1];
  const arg = (m[2] || "").trim();

  // Check agent-supplied & project-defined commands first.
  const matched = agent.find((c) => c.name === name);
  if (matched) {
    if (matched.project && matched.promptTemplate) {
      const tpl = matched.promptTemplate;
      const hasPlaceholder = /\$ARGUMENTS|\{\{\s*args\s*\}\}/.test(tpl);
      const prompt = hasPlaceholder
        ? tpl.replace(/\$ARGUMENTS|\{\{\s*args\s*\}\}/g, arg).trim()
        : arg
          ? `${tpl}\n\n${arg}`
          : tpl;
      return { name, arg, displayText: trimmed, prompt };
    }
    return null;
  }

  const cmd = LOCAL_COMMANDS.find((c) => c.name === name && c.kind === "prompt");
  if (!cmd) return null;

  if (name === "diagram") {
    const prompt = arg
      ? `请直接调用 studio-ui 的 render_editorial_diagram 工具（从 flowchart / architecture / sequence / quadrant / timeline / mindmap 中选最合适的类型；若处于 Code Mode 请先检索并调用），用出版级矢量图回答以下需求，不要退回纯文本 Mermaid：\n\n${arg}`
      : "请基于当前对话上下文，直接调用 studio-ui 的 render_editorial_diagram 工具（从 flowchart / architecture / sequence / quadrant / timeline / mindmap 中选最合适的类型；若处于 Code Mode 请先检索并调用）输出一张清晰的出版级矢量图。";
    return { name, arg, displayText: trimmed, prompt };
  }

  if (name === "ui") {
    const prompt = arg
      ? `请直接调用 studio-ui 的 present_gen_ui 工具（或直接在正文流式输出 \`\`\`gen-ui JSONL 代码块），用可交互声明式 UI（如参数滑块 + 0ms computed、图表、对比矩阵、测验或追问胶囊）回答以下需求：\n\n${arg}`
      : "请基于当前对话上下文，直接调用 studio-ui 的 present_gen_ui 工具（或直接在正文流式输出 ```gen-ui JSONL 代码块）生成一个高密度可交互视图（如指标面板、对比矩阵、图表或参数滑块模拟器）。";
    return { name, arg, displayText: trimmed, prompt };
  }

  if (name === "sandbox") {
    const prompt = arg
      ? `请直接调用 studio-ui 的 render_react_sandbox 工具，为以下需求生成一个实时可交互的 React 原型（默认导出 App 组件，使用宿主主题 CSS 变量适配深浅色）：\n\n${arg}`
      : "请基于当前对话上下文，直接调用 studio-ui 的 render_react_sandbox 工具生成一个实时可交互的 React 原型（默认导出 App 组件，使用宿主主题 CSS 变量适配深浅色）。";
    return { name, arg, displayText: trimmed, prompt };
  }

  return null;
}

/** Resolve a /mode argument against the session's available modes (id or name, case-insensitive). */
export function resolveMode(
  arg: string,
  modes: Array<{ id: string; name?: string }> | undefined | null,
): { id: string; name?: string } | null {
  if (!arg || !modes?.length) return null;
  const q = arg.toLowerCase();
  return (
    modes.find((m) => m.id.toLowerCase() === q) ||
    modes.find((m) => (m.name || "").toLowerCase() === q) ||
    modes.find((m) => m.id.toLowerCase().startsWith(q) || (m.name || "").toLowerCase().startsWith(q)) ||
    null
  );
}
