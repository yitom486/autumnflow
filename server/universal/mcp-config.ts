/**
 * Shared ACP MCP server configuration parsing, normalization, redaction, and
 * canonical fingerprinting across global (`~/.autumnflow/resources/mcp.json`),
 * project (`.agents/mcp.json` / `.agent/mcp.json` / `.mcp.json`), and
 * session-level (`ConversationMeta.mcpServers`) layers.
 *
 * Security & privacy invariants:
 * - Secret values in `env` and `headers` are NEVER emitted into diagnostics/UI
 *   snapshots (key names only).
 * - Built-in `studio-ui` cannot be shadowed by user/project/session configs.
 * - UTF-8 BOMs (common on Windows) are stripped before JSON parsing.
 */
import * as crypto from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export const RESERVED_MCP_SERVER_NAMES = new Set(["studio-ui"]);

export type McpTransportKind = "stdio" | "http" | "sse";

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

export interface SanitizedMcpServerMeta {
  name: string;
  transport: McpTransportKind;
  command: string | null;
  args: string[];
  envKeys: string[];
  url: string | null;
  headerKeys: string[];
}

export interface FilteredMcpServerEntry {
  name: string;
  source: string;
  reason: string;
}

export interface NormalizedMcpServersResult {
  servers: AcpMcpServerEntry[];
  /** On-demand MCP servers (`lazy: true` / `onDemand: true`) bridged via `studio-ui` instead of eagerly spawned per session. */
  lazyServers: AcpMcpServerEntry[];
  warnings: string[];
  filtered: FilteredMcpServerEntry[];
}

export interface GlobalMcpConfigResult extends NormalizedMcpServersResult {
  path: string;
  exists: boolean;
  error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function stripUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function normalizeNameValueList(
  raw: unknown,
  expand: (raw: string) => string = (v) => v,
): Array<{ name: string; value: string }> {
  const pairs: Array<{ name: string; value: string }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) continue;
      const rawVal = typeof item.value === "string" ? item.value : String(item.value ?? "");
      pairs.push({ name, value: expand(rawVal) });
    }
  } else if (isRecord(raw)) {
    for (const key of Object.keys(raw).sort()) {
      const name = key.trim();
      if (!name) continue;
      const val = raw[key];
      if (val === undefined || val === null) continue;
      const rawVal = typeof val === "string" ? val : String(val);
      pairs.push({ name, value: expand(rawVal) });
    }
  }
  return pairs;
}

interface ParsedNormalizedServer {
  entry: AcpMcpServerEntry;
  lazy: boolean;
}

function parseSingleNormalizedServer(
  fallbackName: string | null,
  rawEntry: unknown,
  source: string,
  allowReserved: boolean,
  expand: (raw: string) => string,
  warnings: string[],
  filtered: FilteredMcpServerEntry[],
): ParsedNormalizedServer | null {
  if (!isRecord(rawEntry)) {
    warnings.push(`${source} 中存在非对象格式的 MCP 配置项，已跳过`);
    return null;
  }

  const rawName = typeof rawEntry.name === "string" ? rawEntry.name.trim() : "";
  const name = rawName || (fallbackName ? fallbackName.trim() : "");
  if (!name) {
    const reason = "缺少有效的服务名称 (name)";
    warnings.push(`${source} 中存在${reason}的 MCP 配置项，已跳过`);
    filtered.push({ name: "(unnamed)", source, reason });
    return null;
  }

  if (rawEntry.disabled === true || rawEntry.enabled === false) {
    filtered.push({ name, source, reason: "配置中显式标记为已禁用 (disabled/enabled=false)" });
    return null;
  }

  const lazy = rawEntry.lazy === true || rawEntry.onDemand === true;

  if (!allowReserved && RESERVED_MCP_SERVER_NAMES.has(name)) {
    const reason = "与内置 studio-ui 服务重名，禁止覆盖";
    warnings.push(`${source} 中的 MCP "${name}" ${reason}，已跳过`);
    filtered.push({ name, source, reason });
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
    const resolvedUrl = expand(rawUrl);
    try {
      const parsed = new URL(resolvedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        const reason = `URL 协议不受支持 (${parsed.protocol})`;
        warnings.push(`${source} 中的 MCP "${name}" ${reason}，已跳过`);
        filtered.push({ name, source, reason });
        return null;
      }
    } catch {
      const reason = "URL 格式无效";
      warnings.push(`${source} 中的 MCP "${name}" ${reason}，已跳过`);
      filtered.push({ name, source, reason });
      return null;
    }
    const headers = normalizeNameValueList(rawEntry.headers, expand);
    return {
      lazy,
      entry: {
        name,
        type: transport,
        url: resolvedUrl,
        headers,
      },
    };
  }

  if (rawCommand) {
    const command = expand(rawCommand);
    const args = Array.isArray(rawEntry.args)
      ? rawEntry.args.filter((a): a is string => typeof a === "string").map(expand)
      : [];
    const env = normalizeNameValueList(rawEntry.env, expand);
    return {
      lazy,
      entry: {
        name,
        command,
        args,
        env,
      },
    };
  }

  const reason = "既未配置 command 也未配置 url";
  warnings.push(`${source} 中的 MCP "${name}" ${reason}，已跳过`);
  filtered.push({ name, source, reason });
  return null;
}

/**
 * Normalize raw MCP server configuration from any supported shape:
 * - ACP array: `[{ name, command, args, env }]`
 * - Wrapped ACP array: `{ mcpServers: [...] }` or `{ servers: [...] }`
 * - Standard object map: `{ mcpServers: { [name]: { command, args, env } } }`
 */
export function normalizeAcpMcpServers(
  rawContainer: unknown,
  options: {
    source?: string;
    allowReserved?: boolean;
    expand?: (raw: string) => string;
  } = {},
): NormalizedMcpServersResult {
  const source = options.source ?? "mcpServers";
  const allowReserved = options.allowReserved ?? false;
  const expand = options.expand ?? ((v: string) => v);
  const warnings: string[] = [];
  const filtered: FilteredMcpServerEntry[] = [];

  let rawServers: unknown = rawContainer;
  if (isRecord(rawContainer) && "mcpServers" in rawContainer) {
    rawServers = rawContainer.mcpServers;
  } else if (isRecord(rawContainer) && "servers" in rawContainer) {
    rawServers = rawContainer.servers;
  }

  const byName = new Map<string, AcpMcpServerEntry>();
  const lazyByName = new Map<string, AcpMcpServerEntry>();
  const recordParsed = (parsed: ParsedNormalizedServer | null) => {
    if (!parsed) return;
    if (parsed.lazy) {
      byName.delete(parsed.entry.name);
      lazyByName.set(parsed.entry.name, parsed.entry);
    } else {
      lazyByName.delete(parsed.entry.name);
      byName.set(parsed.entry.name, parsed.entry);
    }
  };
  if (Array.isArray(rawServers)) {
    for (const item of rawServers) {
      recordParsed(
        parseSingleNormalizedServer(
          null,
          item,
          source,
          allowReserved,
          expand,
          warnings,
          filtered,
        ),
      );
    }
  } else if (isRecord(rawServers)) {
    for (const [key, item] of Object.entries(rawServers)) {
      recordParsed(
        parseSingleNormalizedServer(
          key,
          item,
          source,
          allowReserved,
          expand,
          warnings,
          filtered,
        ),
      );
    }
  } else if (rawServers !== undefined && rawServers !== null) {
    warnings.push(`${source} 的 mcpServers 字段格式无效（应为数组或对象映射）`);
  }

  return {
    servers: [...byName.values()],
    lazyServers: [...lazyByName.values()],
    warnings,
    filtered,
  };
}

/** Strip secret env/header values while preserving non-secret diagnostics metadata. */
export function sanitizeMcpServerMeta(entry: unknown): SanitizedMcpServerMeta | null {
  if (!isRecord(entry)) return null;
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  if (!name) return null;
  if (typeof entry.url === "string" && entry.url.trim()) {
    const transport: "http" | "sse" = entry.type === "sse" ? "sse" : "http";
    const headerKeys = normalizeNameValueList(entry.headers)
      .map((h) => h.name)
      .filter((k) => k.toLowerCase() !== "x-autumnflow-terminal");
    return {
      name,
      transport,
      command: null,
      args: [],
      envKeys: [],
      url: entry.url.trim(),
      headerKeys,
    };
  }
  if (typeof entry.command === "string" && entry.command.trim()) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((a): a is string => typeof a === "string")
      : [];
    const envKeys = normalizeNameValueList(entry.env).map((e) => e.name);
    return {
      name,
      transport: "stdio",
      command: entry.command.trim(),
      args,
      envKeys,
      url: null,
      headerKeys: [],
    };
  }
  return null;
}

/**
 * Deterministic fingerprint of an effective MCP server list so live sessions
 * detect when global/project/session MCP definitions changed on disk or in UI.
 * Ephemeral per-session terminal-auth headers on `studio-ui` are excluded.
 */
export function computeMcpServersFingerprint(servers: readonly unknown[]): string {
  const canonical: unknown[] = [];
  for (const entry of servers) {
    if (!isRecord(entry)) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) continue;
    if (typeof entry.url === "string" && entry.url.trim()) {
      const headers = normalizeNameValueList(entry.headers)
        .filter((h) => h.name.toLowerCase() !== "x-autumnflow-terminal")
        .sort((a, b) => a.name.localeCompare(b.name));
      canonical.push({
        name,
        type: entry.type === "sse" ? "sse" : "http",
        url: entry.url.trim(),
        headers,
      });
    } else if (typeof entry.command === "string" && entry.command.trim()) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === "string")
        : [];
      const env = normalizeNameValueList(entry.env).sort((a, b) => a.name.localeCompare(b.name));
      canonical.push({
        name,
        command: entry.command.trim(),
        args,
        env,
      });
    }
  }
  canonical.sort((a, b) =>
    String((a as { name?: string }).name ?? "").localeCompare(
      String((b as { name?: string }).name ?? ""),
    ),
  );
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Read and normalize global `~/.autumnflow/resources/mcp.json` without swallowing parse errors. */
export async function readGlobalMcpServers(resourcesDir: string): Promise<GlobalMcpConfigResult> {
  const filePath = path.join(resourcesDir, "mcp.json");
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        path: filePath,
        exists: false,
        servers: [],
        lazyServers: [],
        warnings: [],
        filtered: [],
        error: null,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[MCP] 读取全局 mcp.json 失败 (${filePath}): ${msg}`);
    return {
      path: filePath,
      exists: true,
      servers: [],
      lazyServers: [],
      warnings: [],
      filtered: [],
      error: msg,
    };
  }

  try {
    const parsed: unknown = JSON.parse(stripUtf8Bom(raw));
    const normalized = normalizeAcpMcpServers(parsed, {
      source: "global:mcp.json",
      allowReserved: false,
    });
    return {
      path: filePath,
      exists: true,
      ...normalized,
      error: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[MCP] 解析全局 mcp.json 失败 (${filePath}): ${msg}`);
    return {
      path: filePath,
      exists: true,
      servers: [],
      lazyServers: [],
      warnings: [`解析全局 mcp.json 失败：${msg}`],
      filtered: [],
      error: msg,
    };
  }
}
