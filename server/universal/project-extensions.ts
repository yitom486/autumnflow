/**
 * Project-level `.agents/` & `.agent/` (plus root `.mcp.json`) extension engine.
 *
 * Discovers, normalizes, and governs per-workspace:
 * - MCP servers (`.agents/mcp.json`, `.agent/mcp.json`, `.mcp.json`, and plugin MCPs)
 *   Supporting BOTH standard object-map (`{ mcpServers: { foo: {...} } }`) and
 *   ACP array (`{ mcpServers: [{ name: "foo", ... }] }`) formats, normalized to
 *   strict ACP `McpServer` descriptors (`McpServerStdio` / `McpServerHttp` / `McpServerSse`).
 * - Skills (`.agents/skills/<name>/SKILL.md`, `.agent/skills/<name>/SKILL.md`, and plugin skills)
 * - Plugins (`.agents/plugins/<name>/`, `.agent/plugins/<name>/`)
 * - Slash commands (`.agents/commands/*.md`, `.agent/commands/*.md`, and plugin commands)
 * - Rules (`.agents/rules/*.md`, `.agent/rules/*.md`, and plugin rules)
 *
 * Security model:
 * - All discovered paths are realpath-checked to stay strictly inside the workspace root.
 * - Project MCP servers are NEVER injected into Agent sessions until the user explicitly
 *   trusts the workspace's exact MCP configuration fingerprint (SHA-256). Any modification
 *   to any project MCP server (e.g. via `git pull`) invalidates trust (`trustStatus: "changed"`).
 * - Built-in reserved server name `studio-ui` cannot be shadowed by project configs.
 * - Secret values in `env` and `headers` are never exposed in UI/HTTP snapshots (key names only).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { dangerousRootReason } from "./security";
import { resolveAppHome } from "./app-paths";

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const MAX_MCP_SERVERS = 64;
const MAX_SKILLS = 64;
const MAX_PLUGINS = 32;
const MAX_COMMANDS = 64;
const MAX_RULES = 64;
const RESERVED_MCP_NAMES = new Set(["studio-ui"]);

export type ProjectMcpTransport = "stdio" | "http" | "sse";

export type AcpMcpServerEntry =
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
  | {
      name: string;
      type: "http" | "sse";
      url: string;
      headers: Array<{ name: string; value: string }>;
    };

export interface ProjectMcpServerView {
  name: string;
  transport: ProjectMcpTransport;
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

export interface ProjectSkillDetail extends ProjectSkillView {
  content: string;
  path: string;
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

export type ProjectMcpTrustStatus = "none" | "untrusted" | "changed" | "trusted";

export interface ProjectExtensionsSnapshot {
  cwd: string;
  sourcesFound: string[];
  trustStatus: ProjectMcpTrustStatus;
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

interface InternalMcpEntry {
  name: string;
  transport: ProjectMcpTransport;
  acp: AcpMcpServerEntry;
  command: string | null;
  args: string[];
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
  source: string;
  pluginName: string | null;
  /** Canonical fingerprint payload (pre-env-expansion raw values so env changes don't spuriously break trust, while config changes always do). */
  fingerprintPayload: unknown;
}

interface InternalSkillEntry extends ProjectSkillDetail {
  pluginName: string | null;
}

interface InternalRuleEntry extends ProjectRuleView {
  content: string;
}

interface WorkspaceExtensionState {
  trustedMcpFingerprint: string | null;
  trustedAt: number | null;
  disabledServers: Record<string, boolean>;
  disabledSkills: Record<string, boolean>;
  disabledPlugins: Record<string, boolean>;
}

interface PersistedExtensionStore {
  version: 1;
  workspaces: Record<string, WorkspaceExtensionState>;
}

function emptyWorkspaceState(): WorkspaceExtensionState {
  return {
    trustedMcpFingerprint: null,
    trustedAt: null,
    disabledServers: {},
    disabledSkills: {},
    disabledPlugins: {},
  };
}

function stateFilePath(): string {
  return process.env.AUTUMNFLOW_PROJECT_EXT_STATE
    ? path.resolve(process.env.AUTUMNFLOW_PROJECT_EXT_STATE)
    : path.join(resolveAppHome(), "project-extensions-state.json");
}

function readStore(): PersistedExtensionStore {
  const file = stateFilePath();
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedExtensionStore> | null;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.workspaces &&
      typeof parsed.workspaces === "object" &&
      !Array.isArray(parsed.workspaces)
    ) {
      const workspaces: Record<string, WorkspaceExtensionState> = {};
      for (const [key, value] of Object.entries(parsed.workspaces)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const rec = value as Partial<WorkspaceExtensionState>;
        workspaces[key] = {
          trustedMcpFingerprint:
            typeof rec.trustedMcpFingerprint === "string" && rec.trustedMcpFingerprint
              ? rec.trustedMcpFingerprint
              : null,
          trustedAt:
            typeof rec.trustedAt === "number" && Number.isFinite(rec.trustedAt)
              ? rec.trustedAt
              : null,
          disabledServers: sanitizeBoolMap(rec.disabledServers),
          disabledSkills: sanitizeBoolMap(rec.disabledSkills),
          disabledPlugins: sanitizeBoolMap(rec.disabledPlugins),
        };
      }
      return { version: 1, workspaces };
    }
  } catch {
    // Missing or unreadable state file -> default untrusted state.
  }
  return { version: 1, workspaces: {} };
}

function sanitizeBoolMap(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

function writeStore(store: PersistedExtensionStore): void {
  const file = stateFilePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function insideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function safeRealpathInside(root: string, absPath: string): string | null {
  try {
    const real = fs.realpathSync(absPath);
    return insideRoot(root, real) ? real : null;
  } catch {
    return null;
  }
}

function canonicalizeWorkspacePath(real: string): string {
  if (process.platform === "win32" && /^[a-z]:/.test(real)) {
    return real[0]!.toUpperCase() + real.slice(1);
  }
  return real;
}

function findWorkspaceState(
  store: PersistedExtensionStore,
  canonicalRoot: string,
): WorkspaceExtensionState | undefined {
  const direct = store.workspaces[canonicalRoot];
  if (direct) return direct;
  if (process.platform === "win32") {
    const lower = canonicalRoot.toLowerCase();
    for (const [key, value] of Object.entries(store.workspaces)) {
      if (key.toLowerCase() === lower) return value;
    }
  }
  return undefined;
}

function upsertWorkspaceState(
  store: PersistedExtensionStore,
  canonicalRoot: string,
  state: WorkspaceExtensionState,
): void {
  if (process.platform === "win32") {
    const lower = canonicalRoot.toLowerCase();
    for (const key of Object.keys(store.workspaces)) {
      if (key !== canonicalRoot && key.toLowerCase() === lower) {
        delete store.workspaces[key];
      }
    }
  }
  store.workspaces[canonicalRoot] = state;
}

export function resolveValidWorkspaceRoot(rawCwd: string | null | undefined): string | null {
  if (!rawCwd || !rawCwd.trim()) return null;
  try {
    const abs = path.resolve(rawCwd.trim());
    const real = canonicalizeWorkspacePath(fs.realpathSync(abs));
    if (!fs.statSync(real).isDirectory()) return null;
    if (dangerousRootReason(real)) return null;
    return real;
  } catch {
    return null;
  }
}

function relPosix(root: string, absPath: string): string {
  return path.relative(root, absPath).split(path.sep).join("/");
}

function readUtf8Safe(
  root: string,
  absPath: string,
  maxBytes: number,
  warnings: string[],
): string | null {
  const real = safeRealpathInside(root, absPath);
  if (!real) {
    if (fs.existsSync(absPath)) {
      warnings.push(`已跳过越出工作区的软链接：${relPosix(root, absPath)}`);
    }
    return null;
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size > maxBytes) {
    warnings.push(
      `已跳过过大文件（>${Math.round(maxBytes / 1024)}KB）：${relPosix(root, absPath)}`,
    );
    return null;
  }
  try {
    const raw = fs.readFileSync(real, "utf8");
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  } catch {
    return null;
  }
}

function expandTemplate(raw: string, root: string, pluginDir?: string): string {
  const hasPathVar = /\$\{(?:workspaceFolder|cwd|workspaceRoot|pluginDir)\}/.test(raw);
  const expanded = raw
    .replace(/\$\{(workspaceFolder|cwd|workspaceRoot)\}/g, root)
    .replace(/\$\{pluginDir\}/g, pluginDir ?? root)
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, key: string) => process.env[key] ?? "")
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) =>
      Object.prototype.hasOwnProperty.call(process.env, key) ? (process.env[key] ?? "") : match,
    );
  // Normalize mixed separators when a template expands a workspace/plugin filesystem path (e.g. Windows).
  if (hasPathVar && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(expanded)) {
    return path.normalize(expanded);
  }
  return expanded;
}

function normalizeNameValuePairs(
  raw: unknown,
  root: string,
  pluginDir?: string,
): { pairs: Array<{ name: string; value: string }>; rawPairs: Array<{ name: string; value: string }> } {
  const pairs: Array<{ name: string; value: string }> = [];
  const rawPairs: Array<{ name: string; value: string }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) continue;
      const rawVal = typeof item.value === "string" ? item.value : String(item.value ?? "");
      rawPairs.push({ name, value: rawVal });
      pairs.push({ name, value: expandTemplate(rawVal, root, pluginDir) });
    }
  } else if (isRecord(raw)) {
    const keys = Object.keys(raw).sort();
    for (const key of keys) {
      const name = key.trim();
      if (!name) continue;
      const val = raw[key];
      if (val === undefined || val === null) continue;
      const rawVal = typeof val === "string" ? val : String(val);
      rawPairs.push({ name, value: rawVal });
      pairs.push({ name, value: expandTemplate(rawVal, root, pluginDir) });
    }
  }
  return { pairs, rawPairs };
}

function parseSingleMcpServer(
  fallbackName: string | null,
  rawEntry: unknown,
  root: string,
  source: string,
  pluginName: string | null,
  pluginDir: string | undefined,
  warnings: string[],
): InternalMcpEntry | null {
  if (!isRecord(rawEntry)) return null;
  if (rawEntry.disabled === true || rawEntry.enabled === false) return null;

  const rawName = typeof rawEntry.name === "string" ? rawEntry.name.trim() : "";
  const name = rawName || (fallbackName ? fallbackName.trim() : "");
  if (!name) {
    warnings.push(`${source} 中存在缺少 name 的 MCP 配置项，已跳过`);
    return null;
  }
  if (RESERVED_MCP_NAMES.has(name)) {
    warnings.push(`${source} 中的 MCP "${name}" 与内置服务重名，已跳过`);
    return null;
  }

  const rawType = typeof rawEntry.type === "string" ? rawEntry.type.trim().toLowerCase() : "";
  const rawUrl =
    typeof rawEntry.url === "string"
      ? rawEntry.url.trim()
      : typeof rawEntry.serverUrl === "string"
        ? rawEntry.serverUrl.trim()
        : "";
  const rawCommand = typeof rawEntry.command === "string" ? rawEntry.command.trim() : "";

  if (rawUrl) {
    const transport: "http" | "sse" = rawType === "sse" ? "sse" : "http";
    const resolvedUrl = expandTemplate(rawUrl, root, pluginDir);
    try {
      const parsed = new URL(resolvedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        warnings.push(`${source} 中的 MCP "${name}" URL 协议不受支持（仅支持 http/https），已跳过`);
        return null;
      }
    } catch {
      warnings.push(`${source} 中的 MCP "${name}" URL 无效，已跳过`);
      return null;
    }
    const { pairs: headers, rawPairs: rawHeaders } = normalizeNameValuePairs(
      rawEntry.headers,
      root,
      pluginDir,
    );
    return {
      name,
      transport,
      acp: {
        name,
        type: transport,
        url: resolvedUrl,
        headers,
      },
      command: null,
      args: [],
      envKeys: [],
      url: resolvedUrl,
      headerKeys: headers.map((h) => h.name),
      source,
      pluginName,
      fingerprintPayload: {
        name,
        transport,
        url: rawUrl,
        headers: rawHeaders,
        source,
      },
    };
  }

  if (rawCommand) {
    const rawArgs = Array.isArray(rawEntry.args)
      ? rawEntry.args.filter((a): a is string => typeof a === "string")
      : [];
    const command = expandTemplate(rawCommand, root, pluginDir);
    const args = rawArgs.map((a) => expandTemplate(a, root, pluginDir));
    const { pairs: env, rawPairs: rawEnv } = normalizeNameValuePairs(
      rawEntry.env,
      root,
      pluginDir,
    );
    return {
      name,
      transport: "stdio",
      acp: {
        name,
        command,
        args,
        env,
      },
      command,
      args,
      envKeys: env.map((e) => e.name),
      url: null,
      headerKeys: [],
      source,
      pluginName,
      fingerprintPayload: {
        name,
        transport: "stdio",
        command: rawCommand,
        args: rawArgs,
        env: rawEnv,
        source,
      },
    };
  }

  warnings.push(`${source} 中的 MCP "${name}" 既未配置 command 也未配置 url，已跳过`);
  return null;
}

function parseMcpServersCollection(
  rawContainer: unknown,
  root: string,
  source: string,
  pluginName: string | null,
  pluginDir: string | undefined,
  warnings: string[],
): InternalMcpEntry[] {
  let rawServers: unknown = rawContainer;
  if (isRecord(rawContainer) && "mcpServers" in rawContainer) {
    rawServers = rawContainer.mcpServers;
  } else if (isRecord(rawContainer) && "servers" in rawContainer) {
    rawServers = rawContainer.servers;
  }

  const out: InternalMcpEntry[] = [];
  if (Array.isArray(rawServers)) {
    for (const item of rawServers) {
      const entry = parseSingleMcpServer(null, item, root, source, pluginName, pluginDir, warnings);
      if (entry) out.push(entry);
    }
  } else if (isRecord(rawServers)) {
    for (const [key, item] of Object.entries(rawServers)) {
      const entry = parseSingleMcpServer(key, item, root, source, pluginName, pluginDir, warnings);
      if (entry) out.push(entry);
    }
  } else if (rawServers !== undefined && rawServers !== null) {
    warnings.push(`${source} 的 mcpServers 字段格式无效（应为对象或数组）`);
  }
  return out;
}

function parseMcpJsonFile(
  root: string,
  absPath: string,
  pluginName: string | null,
  pluginDir: string | undefined,
  sourcesFound: Set<string>,
  warnings: string[],
): InternalMcpEntry[] {
  const content = readUtf8Safe(root, absPath, MAX_CONFIG_BYTES, warnings);
  if (content === null) return [];
  const source = relPosix(root, absPath);
  sourcesFound.add(source);
  try {
    const parsed: unknown = JSON.parse(content);
    return parseMcpServersCollection(parsed, root, source, pluginName, pluginDir, warnings);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`解析 ${source} 失败：${msg}`);
    return [];
  }
}

interface ParsedMarkdownFrontmatter {
  name?: string;
  title?: string;
  description?: string;
  hint?: string;
  body: string;
}

function parseMarkdownFrontmatter(raw: string): ParsedMarkdownFrontmatter {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { body: normalized };
  }
  const yaml = match[1];
  const body = match[2];
  const yamlLines = yaml.split("\n");
  const readField = (field: string): string | undefined => {
    const keyRe = new RegExp(`^${field}:\\s*(.*)$`);
    for (let i = 0; i < yamlLines.length; i += 1) {
      const m = yamlLines[i]!.match(keyRe);
      if (!m) continue;
      const inline = m[1]!.trim();
      // Handle YAML block scalars (`>`, `>-`, `>+`, `|`, `|-`, `|+`) or empty value followed by indented continuation lines.
      if (/^[>|][+-]?$/.test(inline) || inline === "") {
        const folded = inline.startsWith(">") || inline === "";
        const collected: string[] = [];
        let baseIndent: number | null = null;
        for (let j = i + 1; j < yamlLines.length; j += 1) {
          const next = yamlLines[j]!;
          if (/^\s*$/.test(next)) {
            if (collected.length > 0) collected.push("");
            continue;
          }
          const indentMatch = next.match(/^(\s+)/);
          if (!indentMatch) break;
          const indent = indentMatch[1]!.length;
          if (baseIndent === null) baseIndent = indent;
          if (indent < baseIndent) break;
          collected.push(next.slice(baseIndent).trimEnd());
        }
        while (collected.length > 0 && collected[collected.length - 1] === "") {
          collected.pop();
        }
        if (collected.length === 0) return undefined;
        if (folded) {
          return collected
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" ");
        }
        return collected.join("\n").trim();
      }
      return inline.replace(/^["']|["']$/g, "");
    }
    return undefined;
  };
  return {
    name: readField("name"),
    title: readField("title"),
    description: readField("description"),
    hint: readField("hint") ?? readField("argument-hint"),
    body,
  };
}

function extractTitleAndDescription(
  raw: string,
  fallbackName: string,
): { name: string; title: string; description: string; hint: string | null; body: string } {
  const fm = parseMarkdownFrontmatter(raw);
  let title = fm.title || fallbackName;
  let description = fm.description || "";
  if (!fm.title) {
    const h1 = fm.body.match(/^#\s+(.+)$/m);
    if (h1) title = h1[1].trim();
  }
  if (!description) {
    const p = fm.body.match(/^(?!#|---|\s*$)(.+)$/m);
    if (p) description = p[1].trim().slice(0, 160);
  }
  return {
    name: fm.name?.trim() || fallbackName,
    title,
    description,
    hint: fm.hint?.trim() || null,
    body: fm.body.trim(),
  };
}

function scanSkillsDir(
  root: string,
  skillsDir: string,
  pluginName: string | null,
  sourcesFound: Set<string>,
  warnings: string[],
): InternalSkillEntry[] {
  const realDir = safeRealpathInside(root, skillsDir);
  if (!realDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    return [];
  }
  sourcesFound.add(relPosix(root, skillsDir));
  const out: InternalSkillEntry[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_SKILLS) break;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
    const content = readUtf8Safe(root, skillPath, MAX_MARKDOWN_BYTES, warnings);
    if (content === null) continue;
    const meta = extractTitleAndDescription(content, entry.name);
    const skillName = pluginName ? `${pluginName}:${entry.name}` : entry.name;
    out.push({
      name: skillName,
      title: meta.title,
      description: meta.description,
      source: relPosix(root, skillPath),
      pluginName,
      enabled: true,
      content,
      path: path.resolve(skillPath),
    });
  }
  return out;
}

function scanCommandsDir(
  root: string,
  commandsDir: string,
  pluginName: string | null,
  sourcesFound: Set<string>,
  warnings: string[],
): ProjectCommandView[] {
  const realDir = safeRealpathInside(root, commandsDir);
  if (!realDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    return [];
  }
  sourcesFound.add(relPosix(root, commandsDir));
  const out: ProjectCommandView[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_COMMANDS) break;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    const filePath = path.join(commandsDir, entry.name);
    const content = readUtf8Safe(root, filePath, MAX_MARKDOWN_BYTES, warnings);
    if (content === null) continue;
    const base = entry.name.replace(/\.md$/i, "").trim().replace(/\s+/g, "-");
    if (!base) continue;
    const meta = extractTitleAndDescription(content, base);
    const rawCmdName = meta.name.replace(/^\//, "").replace(/\s+/g, "-");
    const name = pluginName && !rawCmdName.includes(":") ? `${pluginName}:${rawCmdName}` : rawCmdName;
    if (!name || !meta.body) continue;
    out.push({
      name,
      description: meta.description || meta.title,
      hint: meta.hint,
      source: relPosix(root, filePath),
      pluginName,
      promptTemplate: meta.body,
    });
  }
  return out;
}

function scanRulesDir(
  root: string,
  rulesDir: string,
  pluginName: string | null,
  sourcesFound: Set<string>,
  warnings: string[],
): InternalRuleEntry[] {
  const realDir = safeRealpathInside(root, rulesDir);
  if (!realDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    return [];
  }
  sourcesFound.add(relPosix(root, rulesDir));
  const out: InternalRuleEntry[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_RULES) break;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    const filePath = path.join(rulesDir, entry.name);
    const content = readUtf8Safe(root, filePath, MAX_MARKDOWN_BYTES, warnings);
    if (content === null || !content.trim()) continue;
    const base = entry.name.replace(/\.md$/i, "").trim();
    const meta = extractTitleAndDescription(content, base);
    out.push({
      name: pluginName ? `${pluginName}:${base}` : base,
      title: meta.title,
      source: relPosix(root, filePath),
      pluginName,
      bytes: Buffer.byteLength(content, "utf8"),
      content: content.trim(),
    });
  }
  return out;
}

interface ScannedPlugin {
  view: ProjectPluginView;
  mcpServers: InternalMcpEntry[];
  skills: InternalSkillEntry[];
  commands: ProjectCommandView[];
  rules: InternalRuleEntry[];
}

function scanPluginsDir(
  root: string,
  pluginsDir: string,
  disabledPlugins: Record<string, boolean>,
  sourcesFound: Set<string>,
  warnings: string[],
): ScannedPlugin[] {
  const realDir = safeRealpathInside(root, pluginsDir);
  if (!realDir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    return [];
  }
  sourcesFound.add(relPosix(root, pluginsDir));
  const out: ScannedPlugin[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_PLUGINS) break;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const pluginDir = path.join(pluginsDir, entry.name);
    const realPluginDir = safeRealpathInside(root, pluginDir);
    if (!realPluginDir) {
      warnings.push(`已跳过越出工作区的插件软链接：${relPosix(root, pluginDir)}`);
      continue;
    }

    let pluginName = entry.name;
    let title = entry.name;
    let version: string | null = null;
    let description = "";
    let enabledByDefault = true;
    const inlineMcps: InternalMcpEntry[] = [];

    const manifestCandidates = [
      path.join(pluginDir, "plugin.json"),
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      path.join(pluginDir, "manifest.json"),
    ];
    for (const candidate of manifestCandidates) {
      const raw = readUtf8Safe(root, candidate, MAX_CONFIG_BYTES, warnings);
      if (raw === null) continue;
      const relManifest = relPosix(root, candidate);
      sourcesFound.add(relManifest);
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          if (typeof parsed.name === "string" && parsed.name.trim()) pluginName = parsed.name.trim();
          if (typeof parsed.title === "string" && parsed.title.trim()) title = parsed.title.trim();
          else title = pluginName;
          if (typeof parsed.version === "string" && parsed.version.trim()) version = parsed.version.trim();
          if (typeof parsed.description === "string") description = parsed.description.trim();
          if (parsed.enabled === false || parsed.enabledByDefault === false) enabledByDefault = false;
          if ("mcpServers" in parsed) {
            inlineMcps.push(
              ...parseMcpServersCollection(
                parsed,
                root,
                relManifest,
                pluginName,
                realPluginDir,
                warnings,
              ),
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`解析插件清单 ${relManifest} 失败：${msg}`);
      }
      break;
    }

    const fileMcps = parseMcpJsonFile(
      root,
      path.join(pluginDir, "mcp.json"),
      pluginName,
      realPluginDir,
      sourcesFound,
      warnings,
    );
    const altFileMcps = parseMcpJsonFile(
      root,
      path.join(pluginDir, ".mcp.json"),
      pluginName,
      realPluginDir,
      sourcesFound,
      warnings,
    );
    const mcpByName = new Map<string, InternalMcpEntry>();
    for (const m of [...inlineMcps, ...altFileMcps, ...fileMcps]) mcpByName.set(m.name, m);
    const mcpServers = [...mcpByName.values()];

    const skills = scanSkillsDir(root, path.join(pluginDir, "skills"), pluginName, sourcesFound, warnings);
    const commands = scanCommandsDir(root, path.join(pluginDir, "commands"), pluginName, sourcesFound, warnings);
    const rules = scanRulesDir(root, path.join(pluginDir, "rules"), pluginName, sourcesFound, warnings);

    const hasExplicitOverride = Object.prototype.hasOwnProperty.call(disabledPlugins, pluginName);
    const enabled = hasExplicitOverride ? disabledPlugins[pluginName] !== true : enabledByDefault;

    out.push({
      view: {
        name: pluginName,
        title,
        version,
        description,
        source: relPosix(root, pluginDir),
        enabled,
        skillCount: skills.length,
        mcpCount: mcpServers.length,
        commandCount: commands.length,
        ruleCount: rules.length,
      },
      mcpServers,
      skills,
      commands,
      rules,
    });
  }
  return out;
}

function computeMcpFingerprint(servers: InternalMcpEntry[]): string | null {
  if (servers.length === 0) return null;
  const canonical = [...servers]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => s.fingerprintPayload);
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

interface InternalScanResult {
  snapshot: ProjectExtensionsSnapshot;
  activeMcpServers: AcpMcpServerEntry[];
  enabledSkills: InternalSkillEntry[];
  enabledRules: InternalRuleEntry[];
}

function scanWorkspaceInternal(rawCwd: string | null | undefined): InternalScanResult | null {
  const root = resolveValidWorkspaceRoot(rawCwd);
  if (!root) return null;

  const store = readStore();
  const wsState = findWorkspaceState(store, root) ?? emptyWorkspaceState();
  const sourcesFound = new Set<string>();
  const warnings: string[] = [];

  // 1. Plugins (`.agent/plugins` then `.agents/plugins` so `.agents/` takes precedence)
  const pluginMap = new Map<string, ScannedPlugin>();
  for (const baseDir of [".agent", ".agents"]) {
    const plugins = scanPluginsDir(
      root,
      path.join(root, baseDir, "plugins"),
      wsState.disabledPlugins,
      sourcesFound,
      warnings,
    );
    for (const p of plugins) pluginMap.set(p.view.name, p);
  }
  const plugins = [...pluginMap.values()].sort((a, b) => a.view.name.localeCompare(b.view.name));

  // 2. MCP servers: plugin MCPs < .mcp.json < .agent/mcp.json < .agents/mcp_config.json < .agents/mcp.json
  const mcpMap = new Map<string, InternalMcpEntry>();
  for (const plugin of plugins) {
    for (const server of plugin.mcpServers) {
      if (mcpMap.size < MAX_MCP_SERVERS || mcpMap.has(server.name)) {
        mcpMap.set(server.name, server);
      }
    }
  }
  for (const relMcp of [
    ".mcp.json",
    path.join(".agent", "mcp.json"),
    path.join(".agents", "mcp_config.json"),
    path.join(".agents", "mcp.json"),
  ]) {
    const entries = parseMcpJsonFile(
      root,
      path.join(root, relMcp),
      null,
      undefined,
      sourcesFound,
      warnings,
    );
    for (const server of entries) {
      if (mcpMap.size < MAX_MCP_SERVERS || mcpMap.has(server.name)) {
        mcpMap.set(server.name, server);
      }
    }
  }
  const allMcps = [...mcpMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  const mcpFingerprint = computeMcpFingerprint(allMcps);
  let trustStatus: ProjectMcpTrustStatus = "none";
  if (mcpFingerprint !== null) {
    if (wsState.trustedMcpFingerprint === mcpFingerprint) {
      trustStatus = "trusted";
    } else if (wsState.trustedMcpFingerprint !== null) {
      trustStatus = "changed";
    } else {
      trustStatus = "untrusted";
    }
  }
  const mcpTrusted = trustStatus === "trusted";

  const activeMcpServers: AcpMcpServerEntry[] = [];
  const mcpServerViews: ProjectMcpServerView[] = allMcps.map((entry) => {
    const pluginEnabled = entry.pluginName ? (pluginMap.get(entry.pluginName)?.view.enabled ?? true) : true;
    const enabled = pluginEnabled && wsState.disabledServers[entry.name] !== true;
    const active = mcpTrusted && enabled;
    if (active) activeMcpServers.push(entry.acp);
    return {
      name: entry.name,
      transport: entry.transport,
      command: entry.command,
      args: entry.args,
      envKeys: entry.envKeys,
      url: entry.url,
      headerKeys: entry.headerKeys,
      source: entry.source,
      pluginName: entry.pluginName,
      enabled,
      active,
    };
  });

  // 3. Skills: plugin skills < .agent/skills < .agents/skills
  const skillMap = new Map<string, InternalSkillEntry>();
  for (const plugin of plugins) {
    if (!plugin.view.enabled) continue;
    for (const skill of plugin.skills) skillMap.set(skill.name, skill);
  }
  for (const baseDir of [".agent", ".agents"]) {
    const skills = scanSkillsDir(root, path.join(root, baseDir, "skills"), null, sourcesFound, warnings);
    for (const skill of skills) skillMap.set(skill.name, skill);
  }
  const allSkills = [...skillMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const enabledSkills: InternalSkillEntry[] = [];
  const skillViews: ProjectSkillView[] = allSkills.map((skill) => {
    const enabled = wsState.disabledSkills[skill.name] !== true;
    if (enabled) enabledSkills.push({ ...skill, enabled });
    return {
      name: skill.name,
      title: skill.title,
      description: skill.description,
      source: skill.source,
      pluginName: skill.pluginName,
      enabled,
    };
  });

  // 4. Commands: plugin commands (enabled plugins) < .agent/commands < .agents/commands
  const commandMap = new Map<string, ProjectCommandView>();
  for (const plugin of plugins) {
    if (!plugin.view.enabled) continue;
    for (const cmd of plugin.commands) commandMap.set(cmd.name, cmd);
  }
  for (const baseDir of [".agent", ".agents"]) {
    const cmds = scanCommandsDir(root, path.join(root, baseDir, "commands"), null, sourcesFound, warnings);
    for (const cmd of cmds) commandMap.set(cmd.name, cmd);
  }
  const commands = [...commandMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  // 5. Rules: plugin rules (enabled plugins) < .agent/rules < .agents/rules
  const ruleMap = new Map<string, InternalRuleEntry>();
  for (const plugin of plugins) {
    if (!plugin.view.enabled) continue;
    for (const rule of plugin.rules) ruleMap.set(rule.name, rule);
  }
  for (const baseDir of [".agent", ".agents"]) {
    const rules = scanRulesDir(root, path.join(root, baseDir, "rules"), null, sourcesFound, warnings);
    for (const rule of rules) ruleMap.set(rule.name, rule);
  }
  const enabledRules = [...ruleMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const ruleViews: ProjectRuleView[] = enabledRules.map(({ content: _c, ...view }) => view);

  return {
    snapshot: {
      cwd: root,
      sourcesFound: [...sourcesFound].sort(),
      trustStatus,
      mcpTrusted,
      mcpFingerprint,
      trustedAt: mcpTrusted ? wsState.trustedAt : null,
      mcpServers: mcpServerViews,
      skills: skillViews,
      plugins: plugins.map((p) => p.view),
      commands,
      rules: ruleViews,
      warnings,
    },
    activeMcpServers,
    enabledSkills,
    enabledRules,
  };
}

/** Public sanitized snapshot for HTTP / UI. */
export function inspectProjectExtensions(cwd: string | null | undefined): ProjectExtensionsSnapshot | null {
  return scanWorkspaceInternal(cwd)?.snapshot ?? null;
}

/** Active ACP MCP server list (non-empty ONLY when workspace MCP config is explicitly trusted). */
export function resolveActiveProjectMcpServers(cwd: string | null | undefined): AcpMcpServerEntry[] {
  return scanWorkspaceInternal(cwd)?.activeMcpServers ?? [];
}

/** Enabled project-level skills for a workspace (for `list_studio_skills`). */
export function listProjectSkills(cwd: string | null | undefined): ProjectSkillDetail[] {
  return scanWorkspaceInternal(cwd)?.enabledSkills ?? [];
}

/** Fetch a single enabled project-level skill by name (for `get_studio_skill`). */
export function getProjectSkill(cwd: string | null | undefined, name: string): ProjectSkillDetail | null {
  const clean = name.trim();
  if (!clean) return null;
  const skills = listProjectSkills(cwd);
  return skills.find((s) => s.name === clean) ?? null;
}

/** Build an optional bounded project rules block for `.agents/rules/*.md` / `.agent/rules/*.md`. */
export function buildProjectRulesPromptPrefix(cwd: string | null | undefined, maxBytes = 16 * 1024): string | null {
  const scanned = scanWorkspaceInternal(cwd);
  if (!scanned || scanned.enabledRules.length === 0) return null;
  const parts: string[] = [];
  let used = 0;
  for (const rule of scanned.enabledRules) {
    const section = `## ${rule.title} (${rule.source})\n${rule.content}`;
    const bytes = Buffer.byteLength(section, "utf8");
    if (used + bytes > maxBytes && parts.length > 0) break;
    parts.push(section);
    used += bytes;
  }
  if (parts.length === 0) return null;
  return `<project-rules>\n${parts.join("\n\n")}\n</project-rules>`;
}

/** Approve or revoke trust for a workspace's project MCP servers. */
export function setProjectMcpTrust(
  rawCwd: string,
  trusted: boolean,
  expectedFingerprint?: string,
): ProjectExtensionsSnapshot {
  const scanned = scanWorkspaceInternal(rawCwd);
  if (!scanned) throw new Error("无效的工作区目录");
  const { cwd, mcpFingerprint } = scanned.snapshot;
  if (trusted && !mcpFingerprint) {
    throw new Error("当前项目未发现可信任的 MCP 配置");
  }
  if (trusted && expectedFingerprint && expectedFingerprint !== mcpFingerprint) {
    throw new Error("项目 MCP 配置已发生变化，请刷新后重新确认信任");
  }
  const store = readStore();
  const ws = findWorkspaceState(store, cwd) ?? emptyWorkspaceState();
  ws.trustedMcpFingerprint = trusted ? mcpFingerprint : null;
  ws.trustedAt = trusted ? Date.now() : null;
  upsertWorkspaceState(store, cwd, ws);
  writeStore(store);
  return inspectProjectExtensions(cwd)!;
}

/** Toggle an individual project MCP server, skill, or plugin on/off. */
export function setProjectExtensionEnabled(
  rawCwd: string,
  kind: "server" | "skill" | "plugin",
  name: string,
  enabled: boolean,
): ProjectExtensionsSnapshot {
  const root = resolveValidWorkspaceRoot(rawCwd);
  if (!root) throw new Error("无效的工作区目录");
  const cleanName = name.trim();
  if (!cleanName) throw new Error("扩展名称不能为空");

  const store = readStore();
  const ws = findWorkspaceState(store, root) ?? emptyWorkspaceState();
  const targetMap =
    kind === "server"
      ? ws.disabledServers
      : kind === "skill"
        ? ws.disabledSkills
        : ws.disabledPlugins;
  targetMap[cleanName] = !enabled;
  upsertWorkspaceState(store, root, ws);
  writeStore(store);
  return inspectProjectExtensions(root)!;
}
