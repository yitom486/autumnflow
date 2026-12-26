/**
 * Pi Code Mode (`@earendil-works/pi-codemode`) adapter for AutumnFlow's
 * built-in `studio-ui` MCP server.
 *
 * When a session enables Code Mode (for runtimes without native ACP PTC), the
 * `studio-ui` MCP endpoint compresses all 10+ full JSON-Schema tools down to
 * just two ultra-compact tools:
 *
 *   1. `search_tools` — BM25 discovery & compact TypeScript signatures via
 *      `@earendil-works/pi-codemode/discovery`.
 *   2. `execute_code` — QuickJS-WASI sandboxed async JS execution via
 *      `InlineCodemodeSandbox` with `tools.<name>(args)`, `api(...)`,
 *      `store()`/`load()`, and automatic capture of generative UI presentations.
 */
import fs from "node:fs";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { z } from "zod";
import {
  InlineCodemodeSandbox,
  loadQuickJSWasm,
  parseCodemodeSource,
  type CodemodeJsonSchema,
  type CodemodeOutputItem,
  type CodemodeResult,
  type CodemodeTool,
  type CodemodeWasmModule,
} from "@earendil-works/pi-codemode";
import {
  CODEMODE_DESCRIPTION,
  DISCOVERY_GLOBALS,
  codemodeSection,
  discover,
  searchCatalog,
  type DiscoveryCatalog,
  type DiscoveryGlobal,
  type DiscoveryTool,
} from "@earendil-works/pi-codemode/discovery";
import {
  renderToolSample,
  renderToolSignature,
} from "@earendil-works/pi-codemode/declarations";
import { errorMessage } from "./errors";

export const STUDIO_CODEMODE_TOOL_NAMES = ["search_tools", "execute_code"] as const;

export const GENERATIVE_PRESENTATION_TOOL_SET: ReadonlySet<string> = new Set([
  "present_gen_ui",
  "patch_gen_ui",
  "show_interactive_card",
  "render_editorial_diagram",
  "render_react_sandbox",
  "prompt_form",
]);

export interface StudioCodemodeToolDef {
  name: string;
  description: string;
  inputSchema: CodemodeJsonSchema;
  zodSchema: z.ZodType;
  invoke: (parsedArgs: unknown) => Promise<CallToolResult> | CallToolResult;
}

export interface CodemodePresentation {
  toolName: string;
  args: Record<string, unknown>;
  structuredContent: Record<string, unknown>;
  text?: string;
}

export interface CodemodeStatsSnapshot {
  supported: true;
  executions: number;
  failures: number;
  toolCalls: number;
  presentationsEmitted: number;
  lastNativeSchemaChars: number;
  lastCodemodeSchemaChars: number;
  savedSchemaRatio: number;
}

export const DEFAULT_CODEMODE_TIMEOUT_MS = 30_000;
export const MAX_CODEMODE_TIMEOUT_MS = 60_000;
export const DEFAULT_CODEMODE_MEMORY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CODEMODE_INTERRUPT_BUDGET = 150_000;

const STORE_SCOPES_MAX = 64;
const scopedStores = new Map<string, Record<string, unknown>>();

const stats = {
  executions: 0,
  failures: 0,
  toolCalls: 0,
  presentationsEmitted: 0,
  lastNativeSchemaChars: 0,
  lastCodemodeSchemaChars: 0,
};

export function recordCodemodeSchemaSizes(nativeChars: number, codemodeChars: number): void {
  if (nativeChars > 0) stats.lastNativeSchemaChars = nativeChars;
  if (codemodeChars > 0) stats.lastCodemodeSchemaChars = codemodeChars;
}

export function getCodemodeStats(): CodemodeStatsSnapshot {
  const ratio =
    stats.lastNativeSchemaChars > 0 && stats.lastCodemodeSchemaChars > 0
      ? Math.max(
          0,
          Number(
            (
              (stats.lastNativeSchemaChars - stats.lastCodemodeSchemaChars) /
              stats.lastNativeSchemaChars
            ).toFixed(3),
          ),
        )
      : 0;
  return {
    supported: true,
    executions: stats.executions,
    failures: stats.failures,
    toolCalls: stats.toolCalls,
    presentationsEmitted: stats.presentationsEmitted,
    lastNativeSchemaChars: stats.lastNativeSchemaChars,
    lastCodemodeSchemaChars: stats.lastCodemodeSchemaChars,
    savedSchemaRatio: ratio,
  };
}

export function resetCodemodeStateForTests(): void {
  scopedStores.clear();
  stats.executions = 0;
  stats.failures = 0;
  stats.toolCalls = 0;
  stats.presentationsEmitted = 0;
  stats.lastNativeSchemaChars = 0;
  stats.lastCodemodeSchemaChars = 0;
}

function getScopeStore(scopeKey: string): Record<string, unknown> {
  const existing = scopedStores.get(scopeKey);
  if (existing) {
    scopedStores.delete(scopeKey);
    scopedStores.set(scopeKey, existing);
    return existing;
  }
  const fresh: Record<string, unknown> = {};
  scopedStores.set(scopeKey, fresh);
  if (scopedStores.size > STORE_SCOPES_MAX) {
    const oldest = scopedStores.keys().next().value;
    if (oldest !== undefined) scopedStores.delete(oldest);
  }
  return fresh;
}

function applyScopeStoreWrites(
  scopeKey: string,
  writes: { set: Record<string, unknown>; delete: string[] },
): void {
  const hasSet = Object.keys(writes.set).length > 0;
  const hasDelete = writes.delete.length > 0;
  if (!hasSet && !hasDelete) return;
  const current = getScopeStore(scopeKey);
  for (const key of writes.delete) {
    delete current[key];
  }
  for (const [key, value] of Object.entries(writes.set)) {
    current[key] = value;
  }
}

/**
 * Resolve `quickjs-wasi/quickjs.wasm` across dev (Bun/Node), Electron packaged
 * bundles (`electron-dist/quickjs.wasm` / `app.asar.unpacked`), and env overrides.
 */
export function resolveQuickJsWasmPath(): string | undefined {
  const envPath = process.env.AUTUMNFLOW_QUICKJS_WASM?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const candidates: string[] = [];
  if (typeof __dirname === "string" && __dirname.length > 0) {
    const unpackedDir = __dirname.replace(/app\.asar(?=[/\\]|$)/, "app.asar.unpacked");
    candidates.push(path.join(unpackedDir, "quickjs.wasm"));
    candidates.push(path.join(__dirname, "quickjs.wasm"));
  }
  candidates.push(path.resolve(process.cwd(), "electron-dist", "quickjs.wasm"));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

let cachedWasmPromise: Promise<CodemodeWasmModule> | null = null;

export function getStudioQuickJsWasm(): Promise<CodemodeWasmModule> {
  if (!cachedWasmPromise) {
    const wasmPath = resolveQuickJsWasmPath();
    cachedWasmPromise = loadQuickJSWasm(wasmPath).catch((err) => {
      cachedWasmPromise = null;
      throw err;
    });
  }
  return cachedWasmPromise;
}

export const STUDIO_CODEMODE_INSTRUCTIONS = [
  "studio-ui is running in Code Mode (powered by @earendil-works/pi-codemode).",
  "Instead of loading all full UI/skill/terminal tool schemas up front, only two tools are exposed: `search_tools` and `execute_code`.",
  "1. Call `search_tools({ query })` or `search_tools({ detail: 'index' })` (or `return await api('studio-ui')` inside `execute_code`) to inspect exact TypeScript signatures.",
  "2. Call `execute_code({ code })` with raw async JS body (no markdown fences) using `await tools.<toolName>(args)`.",
  "Generative UI calls (`present_gen_ui`, `patch_gen_ui`, `show_interactive_card`, `render_editorial_diagram`, `render_react_sandbox`, `prompt_form`) made inside `execute_code` are automatically rendered as interactive cards in the chat UI.",
].join("\n");

export const STUDIO_EXECUTE_CODE_DESCRIPTION = [
  CODEMODE_DESCRIPTION,
  "Studio namespace: `studio-ui` (tools are called via `await tools.<name>(args)`, e.g. `await tools.present_gen_ui(...)`, `await tools.list_studio_skills()`, `await tools.list_session_terminals()`).",
].join("\n");

export const STUDIO_SEARCH_TOOLS_DESCRIPTION =
  "按关键词、工具名或索引检索 studio-ui 内部工具的紧凑 TypeScript 签名与文档（支持 BM25 检索，大幅节省上下文 Token）。发现签名后通过 execute_code 调用 `await tools.<name>(args)`。";

export function buildStudioDiscoveryCatalog(defs: readonly StudioCodemodeToolDef[]): DiscoveryCatalog {
  const tools: DiscoveryTool[] = defs.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    namespace: "studio-ui",
  }));
  return {
    tools,
    namespaces: [
      {
        name: "studio-ui",
        aliases: ["studio"],
        description:
          "AutumnFlow 内置交互视图（present_gen_ui/patch_gen_ui/show_interactive_card/render_editorial_diagram/render_react_sandbox/prompt_form）、内置浏览器、按需外部 MCP（mcp_lazy_list/mcp_lazy_call）、技能文档与会话终端只读查询",
        instructions: STUDIO_CODEMODE_INSTRUCTIONS,
      },
    ],
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractCallToolText(res: CallToolResult): string {
  const items = Array.isArray(res.content) ? res.content : [];
  const parts: string[] = [];
  for (const item of items) {
    if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function callToolResultToScriptValue(res: CallToolResult): unknown {
  const text = extractCallToolText(res);
  if (res.isError) {
    throw new Error(text || "Tool invocation failed");
  }
  if (res.structuredContent !== undefined) {
    return res.structuredContent;
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Return plain text if not strict JSON.
    }
  }
  return text;
}

/** Strip outer markdown fenced block if an LLM accidentally wrapped JS code in ```js ... ```. */
export function normalizeCodemodeScriptSource(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:js|javascript|ts|typescript)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  return match ? match[1] : raw;
}

export function runStudioSearchTools(
  defs: readonly StudioCodemodeToolDef[],
  input: {
    query?: string;
    tool?: string | string[];
    detail?: "index" | "signatures" | "full";
  },
): CallToolResult {
  const catalog = buildStudioDiscoveryCatalog(defs);
  const detail = input.detail ?? "signatures";

  if (input.tool !== undefined) {
    const requested = Array.isArray(input.tool) ? input.tool : [input.tool];
    const clean = requested.map((name) => name.trim()).filter(Boolean);
    if (clean.length > 0) {
      const answer = String(discover(catalog, "api", clean));
      return {
        content: [{ type: "text", text: answer }],
        structuredContent: {
          mode: "tool",
          requested: clean,
          toolCount: defs.length,
          declarations: answer,
        },
      };
    }
  }

  const query = input.query?.trim();
  if (query) {
    const matches = searchCatalog(catalog, query, 8);
    if (matches.length === 0) {
      const names = defs.map((d) => d.name).join(", ");
      return {
        content: [
          {
            type: "text",
            text: `未检索到与 "${query}" 匹配的 studio-ui 工具。当前可用工具：${names || "（无）"}`,
          },
        ],
        structuredContent: {
          mode: "search",
          query,
          matches: [],
          toolCount: defs.length,
        },
      };
    }
    const rendered = matches
      .map((tool) => (detail === "full" ? renderToolSample(tool) : renderToolSignature(tool)))
      .join("\n\n");
    return {
      content: [{ type: "text", text: rendered }],
      structuredContent: {
        mode: "search",
        query,
        matches: matches.map((m) => m.name),
        toolCount: defs.length,
        declarations: rendered,
      },
    };
  }

  if (detail === "index") {
    const lines = defs.map((d) => {
      const firstLine = d.description.split(/[。\n]/)[0] || d.description;
      return `- tools.${d.name}: ${firstLine}`;
    });
    const text = `studio-ui 可用工具（共 ${defs.length} 个，传入 tool 或 query 获取完整 TypeScript 签名）：\n${lines.join("\n")}`;
    return {
      content: [{ type: "text", text }],
      structuredContent: {
        mode: "index",
        tools: defs.map((d) => d.name),
        toolCount: defs.length,
      },
    };
  }

  const budget = detail === "full" ? 4500 : 1800;
  const section =
    codemodeSection(catalog, budget) ??
    defs.map((d) => renderToolSignature({ name: d.name, inputSchema: d.inputSchema })).join("\n");

  return {
    content: [{ type: "text", text: section }],
    structuredContent: {
      mode: detail,
      tools: defs.map((d) => d.name),
      toolCount: defs.length,
      declarations: section,
    },
  };
}

function formatOutputItems(items: readonly CodemodeOutputItem[]): string[] {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type === "text") {
      lines.push(item.console ? `[console] ${item.text}` : item.text);
    } else {
      lines.push(`[image ${item.mimeType}, ${item.data.length} base64 chars]`);
    }
  }
  return lines;
}

export async function runStudioExecuteCode(
  defs: readonly StudioCodemodeToolDef[],
  input: {
    code: string;
    timeoutMs?: number;
    scopeKey?: string;
    signal?: AbortSignal;
    interruptBudget?: number;
  },
): Promise<CallToolResult> {
  const startedMs = Date.now();
  stats.executions += 1;

  const normalizedSource = normalizeCodemodeScriptSource(input.code);
  let parsedSource: ReturnType<typeof parseCodemodeSource>;
  try {
    parsedSource = parseCodemodeSource(normalizedSource);
  } catch (err) {
    stats.failures += 1;
    return {
      isError: true,
      content: [{ type: "text", text: `execute_code 脚本选项解析失败：${errorMessage(err)}` }],
    };
  }

  const requestedTimeout =
    input.timeoutMs ?? parsedSource.options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS;
  const timeoutMs = Math.max(250, Math.min(MAX_CODEMODE_TIMEOUT_MS, Math.round(requestedTimeout)));
  const maxOutputChars = parsedSource.options.maxOutputTokens
    ? Math.max(1024, Math.min(120_000, parsedSource.options.maxOutputTokens * 4))
    : 32_000;

  const catalog = buildStudioDiscoveryCatalog(defs);
  const presentations: CodemodePresentation[] = [];

  const codemodeTools: CodemodeTool[] = defs.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    execute: async (rawArgs: unknown) => {
      const candidate = rawArgs === undefined ? {} : rawArgs;
      const parsed = def.zodSchema.safeParse(candidate);
      if (!parsed.success) {
        const issue = parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".") || "args"}: ${i.message}`)
          .join("; ");
        throw new Error(`参数校验失败 (${def.name}): ${issue}`);
      }
      const res = await def.invoke(parsed.data);
      const scriptValue = callToolResultToScriptValue(res);

      if (GENERATIVE_PRESENTATION_TOOL_SET.has(def.name)) {
        const structured = asRecord(res.structuredContent);
        if (structured) {
          presentations.push({
            toolName: def.name,
            args: asRecord(parsed.data) ?? {},
            structuredContent: structured,
            text: extractCallToolText(res) || undefined,
          });
        }
      }
      return scriptValue;
    },
  }));

  const discoveryGlobals: CodemodeTool[] = DISCOVERY_GLOBALS.map((globalName: DiscoveryGlobal) => ({
    name: globalName,
    spread: true,
    execute: (rawArgs: unknown) => {
      const argList = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
      return discover(catalog, globalName, argList);
    },
  }));

  let wasm: CodemodeWasmModule;
  try {
    wasm = await getStudioQuickJsWasm();
  } catch (err) {
    stats.failures += 1;
    return {
      isError: true,
      content: [{ type: "text", text: `QuickJS Code Mode 沙箱初始化失败：${errorMessage(err)}` }],
    };
  }

  const scopeKey = input.scopeKey ?? "__default__";
  const currentStore = { ...getScopeStore(scopeKey) };

  const sandbox = new InlineCodemodeSandbox({
    wasm,
    tools: codemodeTools,
    globals: discoveryGlobals,
    timeoutMs,
    memoryLimitBytes: DEFAULT_CODEMODE_MEMORY_BYTES,
    interruptBudget: input.interruptBudget ?? DEFAULT_CODEMODE_INTERRUPT_BUDGET,
  });

  let result: CodemodeResult;
  try {
    result = await sandbox.execute(parsedSource.code, {
      store: currentStore,
      signal: input.signal,
    });
  } finally {
    await sandbox.close().catch(() => {});
  }

  const durationMs = Date.now() - startedMs;
  stats.toolCalls += result.calls.length;
  stats.presentationsEmitted += presentations.length;

  const outputLines = formatOutputItems(result.output);

  if (!result.ok) {
    stats.failures += 1;
    const detailLines = [
      `Code Mode 执行失败 [${result.error.kind}]: ${result.error.message}`,
      ...(outputLines.length > 0 ? ["输出：", ...outputLines] : []),
    ];
    let text = detailLines.join("\n");
    if (text.length > maxOutputChars) {
      text = `${text.slice(0, maxOutputChars)}\n…(输出已截断)`;
    }
    return {
      isError: true,
      content: [{ type: "text", text }],
      structuredContent: {
        ok: false,
        kind: "codemode-result",
        error: result.error,
        output: result.output,
        calls: result.calls,
        presentations,
        durationMs,
      },
    };
  }

  applyScopeStoreWrites(scopeKey, result.storeWrites);

  const summaryParts: string[] = [];
  if (presentations.length > 0) {
    const names = presentations.map((p) => p.toolName).join(", ");
    summaryParts.push(
      `[Code Mode] 已执行 ${result.calls.length} 次工具调用（${durationMs}ms），并生成 ${presentations.length} 个交互视图（${names}）等待客户端渲染。`,
    );
  }
  if (outputLines.length > 0) {
    summaryParts.push(outputLines.join("\n"));
  }
  if (result.value !== undefined) {
    const serialized =
      typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2);
    summaryParts.push(serialized);
  }
  if (summaryParts.length === 0) {
    summaryParts.push(
      `[Code Mode] 脚本执行完成（${result.calls.length} 次工具调用，${durationMs}ms，无返回值）。`,
    );
  }

  let finalText = summaryParts.join("\n\n");
  if (finalText.length > maxOutputChars) {
    finalText = `${finalText.slice(0, maxOutputChars)}\n…(输出已截断)`;
  }

  return {
    content: [{ type: "text", text: finalText }],
    structuredContent: {
      ok: true,
      kind: "codemode-result",
      value: result.value ?? null,
      output: result.output,
      calls: result.calls,
      presentations,
      durationMs,
      toolCount: defs.length,
    },
  };
}
