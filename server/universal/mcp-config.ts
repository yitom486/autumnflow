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
import { expandVaultSecretRefs } from "./secrets-vault";

export const RESERVED_MCP_SERVER_NAMES = new Set(["studio-ui"]);

export type McpTransportKind = "stdio" | "http" | "sse";

/** Minimum MCP protocol revision that uses the 2026-07-28+ stateless negotiation era. */
export const MODERN_MCP_MIN_PROTOCOL_VERSION = "2026-07-28";

export type McpVersionNegotiationMode =
  | { kind: "auto" }
  | { kind: "legacy" }
  | { kind: "pin"; protocolVersion: string };

export interface McpVersionNegotiationProbeConfig {
  timeoutMs?: number;
  maxRetries?: number;
}

export interface McpVersionNegotiationConfig {
  mode: McpVersionNegotiationMode;
  probe?: McpVersionNegotiationProbeConfig;
}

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

/** On-demand (lazy) MCP server entry owned by AutumnFlow's built-in MCP client. */
export type LazyMcpServerEntry = AcpMcpServerEntry & {
  versionNegotiation?: McpVersionNegotiationConfig;
};

export function isModernMcpProtocolVersion(version: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= MODERN_MCP_MIN_PROTOCOL_VERSION;
}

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
  lazyServers: LazyMcpServerEntry[];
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
  versionNegotiation?: McpVersionNegotiationConfig;
}

function parseNegotiationModeValue(
  raw: unknown,
  fieldLabel: string,
  name: string,
  source: string,
  warnings: string[],
): McpVersionNegotiationMode | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed) return null;
    if (lower === "auto") return { kind: "auto" };
    if (lower === "legacy") return { kind: "legacy" };
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return isModernMcpProtocolVersion(trimmed)
        ? { kind: "pin", protocolVersion: trimmed }
        : { kind: "legacy" };
    }
    warnings.push(
      `${source} 中的 MCP "${name}" 配置了无效的 ${fieldLabel} ("${trimmed}")，已回退默认协议协商`,
    );
    return null;
  }
  if (isRecord(raw) && typeof raw.pin === "string") {
    const pinned = raw.pin.trim();
    if (isModernMcpProtocolVersion(pinned)) {
      return { kind: "pin", protocolVersion: pinned };
    }
    warnings.push(
      `${source} 中的 MCP "${name}" 配置了非现代版本的 ${fieldLabel}.pin ("${pinned}")，固定版本仅支持 >= ${MODERN_MCP_MIN_PROTOCOL_VERSION}，已回退默认协议协商`,
    );
    return null;
  }
  warnings.push(`${source} 中的 MCP "${name}" 的 ${fieldLabel} 格式无效，已回退默认协议协商`);
  return null;
}

function parseProbeConfig(
  rawProbe: unknown,
  name: string,
  source: string,
  warnings: string[],
): McpVersionNegotiationProbeConfig | undefined {
  if (rawProbe === undefined) return undefined;
  if (!isRecord(rawProbe)) {
    warnings.push(`${source} 中的 MCP "${name}" 的 versionNegotiation.probe 格式无效，已忽略`);
    return undefined;
  }
  const probe: McpVersionNegotiationProbeConfig = {};
  if (rawProbe.timeoutMs !== undefined) {
    if (
      typeof rawProbe.timeoutMs === "number" &&
      Number.isFinite(rawProbe.timeoutMs) &&
      rawProbe.timeoutMs > 0
    ) {
      probe.timeoutMs = Math.floor(rawProbe.timeoutMs);
    } else {
      warnings.push(
        `${source} 中的 MCP "${name}" 的 versionNegotiation.probe.timeoutMs 必须为正数，已忽略`,
      );
    }
  }
  if (rawProbe.maxRetries !== undefined) {
    if (
      typeof rawProbe.maxRetries === "number" &&
      Number.isInteger(rawProbe.maxRetries) &&
      rawProbe.maxRetries >= 0
    ) {
      probe.maxRetries = rawProbe.maxRetries;
    } else {
      warnings.push(
        `${source} 中的 MCP "${name}" 的 versionNegotiation.probe.maxRetries 必须为非负整数，已忽略`,
      );
    }
  }
  return probe.timeoutMs !== undefined || probe.maxRetries !== undefined ? probe : undefined;
}

function parseMcpVersionNegotiation(
  rawEntry: Record<string, unknown>,
  name: string,
  source: string,
  warnings: string[],
): McpVersionNegotiationConfig | undefined {
  const rawNeg = rawEntry.versionNegotiation;
  const rawProto = rawEntry.protocolVersion;

  let mode: McpVersionNegotiationMode | null = null;
  let probe: McpVersionNegotiationProbeConfig | undefined;

  if (rawNeg !== undefined) {
    if (typeof rawNeg === "string") {
      mode = parseNegotiationModeValue(rawNeg, "versionNegotiation", name, source, warnings);
    } else if (isRecord(rawNeg)) {
      probe = parseProbeConfig(rawNeg.probe, name, source, warnings);
      if (rawNeg.mode !== undefined) {
        mode = parseNegotiationModeValue(
          rawNeg.mode,
          "versionNegotiation.mode",
          name,
          source,
          warnings,
        );
      } else if (rawNeg.pin !== undefined) {
        mode = parseNegotiationModeValue(
          { pin: rawNeg.pin },
          "versionNegotiation",
          name,
          source,
          warnings,
        );
      } else if (probe === undefined) {
        warnings.push(
          `${source} 中的 MCP "${name}" 的 versionNegotiation 缺少 mode/pin，已回退默认协议协商`,
        );
      }
    } else {
      warnings.push(
        `${source} 中的 MCP "${name}" 的 versionNegotiation 格式无效，已回退默认协议协商`,
      );
    }
  }

  if (mode === null && rawProto !== undefined) {
    mode = parseNegotiationModeValue(rawProto, "protocolVersion", name, source, warnings);
  }

  if (mode === null) {
    return probe ? { mode: { kind: "auto" }, probe } : undefined;
  }
  return probe ? { mode, probe } : { mode };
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
  const versionNegotiation = parseMcpVersionNegotiation(rawEntry, name, source, warnings);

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
      ...(versionNegotiation ? { versionNegotiation } : {}),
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
      ...(versionNegotiation ? { versionNegotiation } : {}),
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
    workspaceCwd?: string | null;
    expand?: (raw: string) => string;
  } = {},
): NormalizedMcpServersResult {
  const source = options.source ?? "mcpServers";
  const allowReserved = options.allowReserved ?? false;
  const userExpand = options.expand ?? ((v: string) => v);
  const expand = (raw: string) =>
    expandVaultSecretRefs(userExpand(raw), { cwd: options.workspaceCwd });
  const warnings: string[] = [];
  const filtered: FilteredMcpServerEntry[] = [];

  let rawServers: unknown = rawContainer;
  if (isRecord(rawContainer) && "mcpServers" in rawContainer) {
    rawServers = rawContainer.mcpServers;
  } else if (isRecord(rawContainer) && "servers" in rawContainer) {
    rawServers = rawContainer.servers;
  }

  const byName = new Map<string, AcpMcpServerEntry>();
  const lazyByName = new Map<string, LazyMcpServerEntry>();
  const recordParsed = (parsed: ParsedNormalizedServer | null) => {
    if (!parsed) return;
    if (parsed.lazy) {
      byName.delete(parsed.entry.name);
      const lazyEntry: LazyMcpServerEntry = parsed.versionNegotiation
        ? { ...parsed.entry, versionNegotiation: parsed.versionNegotiation }
        : parsed.entry;
      lazyByName.set(parsed.entry.name, lazyEntry);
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
