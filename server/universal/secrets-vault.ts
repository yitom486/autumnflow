/**
 * AutumnFlow Encrypted Secrets & Private Key Vault.
 *
 * Security model:
 * - Secret values are encrypted at rest with AES-256-GCM using a 256-bit local
 *   master key (`0600`) stored under `<appHome>/.vault-master.key`, and persisted
 *   atomically to `<appHome>/secrets-vault.enc.json` (`0600`).
 * - Secret plaintext values are NEVER returned by `getSnapshot()` or HTTP GETs.
 * - Private keys (SSH keys, GCP service account JSON, TLS keys) are NEVER copied
 *   into the vault or read into memory; we store path metadata + access tier +
 *   on-disk permission audit (`0600` check & workspace-leakage check).
 * - Runtime injection (`expandVaultSecretRefs`) substitutes `secret://<name>` or
 *   `${secret:<name>}` for MCP configs and custom agent environments.
 * - Output redaction (`redactVaultSecrets` / `redactVaultSecretsInJson`) scrubs
 *   registered secret values (`>= 8` chars) into `***[REDACTED:<name>]***` before
 *   tool outputs, errors, or stream chunks enter Durable SQLite or reach the UI.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { JsonValue } from "../../shared/durable-types";
import {
  SECRET_REF_INLINE_REGEX,
  isValidPrivateKeyAccessLevel,
  isValidPrivateKeyKind,
  isValidSecretCategory,
  isValidVaultScope,
  maskSecretValue,
  normalizeSecretRefName,
  type PrivateKeyAccessLevel,
  type PrivateKeyAuditResult,
  type PrivateKeyKind,
  type PrivateKeyProfileSummary,
  type SecretCategory,
  type SecretSummary,
  type SecretsVaultSnapshot,
  type UpsertPrivateKeyInput,
  type UpsertSecretInput,
  type VaultScope,
} from "../../shared/secrets-vault";
import { resolveAppHome } from "./app-paths";

const VAULT_FILE_NAME = "secrets-vault.enc.json";
const MASTER_KEY_FILE_NAME = ".vault-master.key";
const MIN_REDACT_LENGTH = 8;

interface StoredSecretRecord {
  id: string;
  name: string;
  label: string;
  category: SecretCategory;
  scope: VaultScope;
  workspaceCwd: string | null;
  value: string;
  description: string | null;
  createdAt: number;
  updatedAt: number;
}

interface StoredPrivateKeyRecord {
  id: string;
  name: string;
  label: string;
  kind: PrivateKeyKind;
  accessLevel: PrivateKeyAccessLevel;
  filePath: string;
  hostAlias: string | null;
  username: string | null;
  scope: VaultScope;
  workspaceCwd: string | null;
  requiresElevationConfirm: boolean;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

interface VaultPlainPayload {
  version: 1;
  secrets: StoredSecretRecord[];
  privateKeys: StoredPrivateKeyRecord[];
}

interface VaultEnvelope {
  version: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

interface CachedVaultState {
  vaultPath: string;
  mtimeMs: number;
  payload: VaultPlainPayload;
  redactionPairs: Array<{ name: string; value: string }>;
}

let cachedVault: CachedVaultState | null = null;

function emptyPayload(): VaultPlainPayload {
  return { version: 1, secrets: [], privateKeys: [] };
}

function vaultDirPath(overrideDir?: string): string {
  return overrideDir ? path.resolve(overrideDir) : resolveAppHome();
}

export function resolveVaultFilePath(overrideDir?: string): string {
  return path.join(vaultDirPath(overrideDir), VAULT_FILE_NAME);
}

function resolveMasterKeyPath(overrideDir?: string): string {
  return path.join(vaultDirPath(overrideDir), MASTER_KEY_FILE_NAME);
}

function normalizeOptionalPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function normalizeWorkspaceCwd(raw: string | null | undefined): string | null {
  const normalized = normalizeOptionalPath(raw);
  if (!normalized) return null;
  return normalized.replace(/[\\/]+$/, "") || normalized;
}

function loadOrCreateMasterKey(overrideDir?: string): Buffer {
  const keyPath = resolveMasterKeyPath(overrideDir);
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, "utf8").trim();
    const buf = Buffer.from(raw, "base64");
    if (buf.length === 32) return buf;
    throw new Error("Vault master key is corrupted (invalid length)");
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32);
  const tmp = `${keyPath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${key.toString("base64")}\n`, { mode: 0o600 });
  fs.renameSync(tmp, keyPath);
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
  return key;
}

function encryptPayload(payload: VaultPlainPayload, key: Buffer): VaultEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptPayload(envelope: VaultEnvelope, key: Buffer): VaultPlainPayload {
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(raw) as Partial<VaultPlainPayload>;
  return {
    version: 1,
    secrets: Array.isArray(parsed.secrets) ? parsed.secrets : [],
    privateKeys: Array.isArray(parsed.privateKeys) ? parsed.privateKeys : [],
  };
}

function buildRedactionPairs(payload: VaultPlainPayload): Array<{ name: string; value: string }> {
  const pairs: Array<{ name: string; value: string }> = [];
  for (const item of payload.secrets) {
    if (typeof item.value === "string" && item.value.length >= MIN_REDACT_LENGTH) {
      pairs.push({ name: item.name, value: item.value });
    }
  }
  // Longest secrets first so substrings never partially mask longer tokens.
  pairs.sort((a, b) => b.value.length - a.value.length);
  return pairs;
}

function readVaultState(overrideDir?: string): CachedVaultState {
  const vaultPath = resolveVaultFilePath(overrideDir);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(vaultPath);
  } catch {
    stat = null;
  }

  if (!stat) {
    const empty = emptyPayload();
    const state: CachedVaultState = {
      vaultPath,
      mtimeMs: 0,
      payload: empty,
      redactionPairs: [],
    };
    if (!overrideDir) cachedVault = state;
    return state;
  }

  if (!overrideDir && cachedVault && cachedVault.vaultPath === vaultPath && cachedVault.mtimeMs === stat.mtimeMs) {
    return cachedVault;
  }

  try {
    const keyPath = resolveMasterKeyPath(overrideDir);
    if (!fs.existsSync(keyPath)) {
      const empty = emptyPayload();
      return { vaultPath, mtimeMs: stat.mtimeMs, payload: empty, redactionPairs: [] };
    }
    const key = loadOrCreateMasterKey(overrideDir);
    const envelope = JSON.parse(fs.readFileSync(vaultPath, "utf8")) as VaultEnvelope;
    const payload = decryptPayload(envelope, key);
    const state: CachedVaultState = {
      vaultPath,
      mtimeMs: stat.mtimeMs,
      payload,
      redactionPairs: buildRedactionPairs(payload),
    };
    if (!overrideDir) cachedVault = state;
    return state;
  } catch (err) {
    console.warn("[SecretsVault] Failed to read encrypted vault:", err);
    const empty = emptyPayload();
    return { vaultPath, mtimeMs: stat.mtimeMs, payload: empty, redactionPairs: [] };
  }
}

function writeVaultPayload(payload: VaultPlainPayload, overrideDir?: string): void {
  const vaultPath = resolveVaultFilePath(overrideDir);
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true, mode: 0o700 });
  const key = loadOrCreateMasterKey(overrideDir);
  const envelope = encryptPayload(payload, key);
  const tmp = `${vaultPath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, vaultPath);
  try {
    fs.chmodSync(vaultPath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
  const stat = fs.statSync(vaultPath);
  if (!overrideDir) {
    cachedVault = {
      vaultPath,
      mtimeMs: stat.mtimeMs,
      payload,
      redactionPairs: buildRedactionPairs(payload),
    };
  }
}

export function clearSecretsVaultCache(): void {
  cachedVault = null;
}

export function auditPrivateKeyFile(
  rawFilePath: string,
  workspaceCwd?: string | null,
): PrivateKeyAuditResult {
  const resolved = normalizeOptionalPath(rawFilePath);
  if (!resolved) {
    return {
      status: "missing",
      modeOctal: null,
      message: "文件路径为空",
      canAutoFixPermissions: false,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        status: "missing",
        modeOctal: null,
        message: "本机路径不存在，请核对私钥文件路径",
        canAutoFixPermissions: false,
      };
    }
    return {
      status: "unreadable",
      modeOctal: null,
      message: `无法访问文件（${code || "permission error"}）`,
      canAutoFixPermissions: false,
    };
  }

  if (!stat.isFile()) {
    return {
      status: "unreadable",
      modeOctal: null,
      message: "目标路径不是普通文件",
      canAutoFixPermissions: false,
    };
  }

  const normalizedWorkspace = normalizeWorkspaceCwd(workspaceCwd);
  if (normalizedWorkspace) {
    const rel = path.relative(normalizedWorkspace, resolved);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return {
        status: "inside_workspace",
        modeOctal: process.platform === "win32" ? null : (stat.mode & 0o777).toString(8).padStart(4, "0"),
        message: "私钥位于项目仓库目录内，存在误提交或被 Agent 读取的风险，请移至仓库外（如 ~/.ssh/）",
        canAutoFixPermissions: false,
      };
    }
  }

  if (process.platform === "win32") {
    return {
      status: "ok",
      modeOctal: null,
      message: "文件存在且可读",
      canAutoFixPermissions: false,
    };
  }

  const permBits = stat.mode & 0o777;
  const modeOctal = permBits.toString(8).padStart(4, "0");
  if ((permBits & 0o077) !== 0) {
    return {
      status: "insecure_permissions",
      modeOctal,
      message: `文件权限过宽（当前 ${modeOctal}），建议收敛为 0600`,
      canAutoFixPermissions: true,
    };
  }

  return {
    status: "ok",
    modeOctal,
    message: `权限安全（${modeOctal}）`,
    canAutoFixPermissions: false,
  };
}

function toSecretSummary(rec: StoredSecretRecord): SecretSummary {
  return {
    id: rec.id,
    name: rec.name,
    label: rec.label,
    category: rec.category,
    scope: rec.scope,
    workspaceCwd: rec.workspaceCwd,
    maskedPreview: maskSecretValue(rec.value),
    valueLength: rec.value.length,
    description: rec.description,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function toPrivateKeySummary(
  rec: StoredPrivateKeyRecord,
  activeWorkspaceCwd?: string | null,
): PrivateKeyProfileSummary {
  return {
    id: rec.id,
    name: rec.name,
    label: rec.label,
    kind: rec.kind,
    accessLevel: rec.accessLevel,
    filePath: rec.filePath,
    hostAlias: rec.hostAlias,
    username: rec.username,
    scope: rec.scope,
    workspaceCwd: rec.workspaceCwd,
    requiresElevationConfirm: rec.requiresElevationConfirm,
    note: rec.note,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    audit: auditPrivateKeyFile(rec.filePath, rec.workspaceCwd ?? activeWorkspaceCwd),
  };
}

export function getSecretsVaultSnapshot(options?: {
  vaultDir?: string;
  activeWorkspaceCwd?: string | null;
}): SecretsVaultSnapshot {
  const state = readVaultState(options?.vaultDir);
  return {
    secrets: state.payload.secrets.map(toSecretSummary),
    privateKeys: state.payload.privateKeys.map((k) =>
      toPrivateKeySummary(k, options?.activeWorkspaceCwd),
    ),
    vaultPath: state.vaultPath,
    encryption: "aes-256-gcm",
  };
}

export function upsertVaultSecret(
  input: UpsertSecretInput,
  options?: { vaultDir?: string; now?: number },
): SecretSummary {
  const name = normalizeSecretRefName(input.name);
  if (!isValidSecretCategory(input.category)) {
    throw new Error("无效的凭据分类");
  }
  if (!isValidVaultScope(input.scope)) {
    throw new Error("无效的作用域");
  }
  const workspaceCwd =
    input.scope === "workspace" ? normalizeWorkspaceCwd(input.workspaceCwd) : null;
  if (input.scope === "workspace" && !workspaceCwd) {
    throw new Error("工作区作用域的凭据必须绑定有效的工作区路径");
  }

  const now = options?.now ?? Date.now();
  const state = readVaultState(options?.vaultDir);
  const secrets = [...state.payload.secrets];
  const existingIdx = secrets.findIndex(
    (item) => (input.id && item.id === input.id) || (item.name === name && item.scope === input.scope && item.workspaceCwd === workspaceCwd),
  );
  const existing = existingIdx >= 0 ? secrets[existingIdx] : null;

  const rawValue = typeof input.value === "string" ? input.value.trim() : "";
  if (!existing && rawValue.length < 4) {
    throw new Error("凭据值长度至少为 4 个字符");
  }
  if (rawValue.length > 8192) {
    throw new Error("凭据值过长（上限 8192 字符）");
  }

  const record: StoredSecretRecord = {
    id: existing?.id ?? `sec-${crypto.randomUUID()}`,
    name,
    label: (input.label?.trim() || existing?.label || name).slice(0, 80),
    category: input.category,
    scope: input.scope,
    workspaceCwd,
    value: rawValue || existing!.value,
    description: input.description?.trim() ? input.description.trim().slice(0, 240) : null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existingIdx >= 0) {
    secrets[existingIdx] = record;
  } else {
    secrets.unshift(record);
  }

  writeVaultPayload({ ...state.payload, secrets }, options?.vaultDir);
  return toSecretSummary(record);
}

export function deleteVaultSecret(id: string, options?: { vaultDir?: string }): boolean {
  const state = readVaultState(options?.vaultDir);
  const next = state.payload.secrets.filter((s) => s.id !== id);
  if (next.length === state.payload.secrets.length) return false;
  writeVaultPayload({ ...state.payload, secrets: next }, options?.vaultDir);
  return true;
}

export function upsertVaultPrivateKey(
  input: UpsertPrivateKeyInput,
  options?: { vaultDir?: string; now?: number; activeWorkspaceCwd?: string | null },
): PrivateKeyProfileSummary {
  const name = normalizeSecretRefName(input.name);
  if (!isValidPrivateKeyKind(input.kind)) {
    throw new Error("无效的私钥类型");
  }
  if (!isValidPrivateKeyAccessLevel(input.accessLevel)) {
    throw new Error("无效的权限级别");
  }
  if (!isValidVaultScope(input.scope)) {
    throw new Error("无效的作用域");
  }
  const filePath = input.filePath.trim();
  if (!filePath) {
    throw new Error("请填写私钥或凭据文件的本机绝对路径");
  }
  const workspaceCwd =
    input.scope === "workspace" ? normalizeWorkspaceCwd(input.workspaceCwd) : null;
  if (input.scope === "workspace" && !workspaceCwd) {
    throw new Error("工作区作用域的私钥映射必须绑定有效的工作区路径");
  }

  const now = options?.now ?? Date.now();
  const state = readVaultState(options?.vaultDir);
  const privateKeys = [...state.payload.privateKeys];
  const existingIdx = privateKeys.findIndex(
    (item) => (input.id && item.id === input.id) || item.name === name,
  );
  const existing = existingIdx >= 0 ? privateKeys[existingIdx] : null;

  const record: StoredPrivateKeyRecord = {
    id: existing?.id ?? `key-${crypto.randomUUID()}`,
    name,
    label: (input.label?.trim() || existing?.label || name).slice(0, 80),
    kind: input.kind,
    accessLevel: input.accessLevel,
    filePath,
    hostAlias: input.hostAlias?.trim() ? input.hostAlias.trim().slice(0, 80) : null,
    username: input.username?.trim() ? input.username.trim().slice(0, 80) : null,
    scope: input.scope,
    workspaceCwd,
    requiresElevationConfirm:
      input.requiresElevationConfirm ?? (input.accessLevel === "admin"),
    note: input.note?.trim() ? input.note.trim().slice(0, 240) : null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existingIdx >= 0) {
    privateKeys[existingIdx] = record;
  } else {
    privateKeys.unshift(record);
  }

  writeVaultPayload({ ...state.payload, privateKeys }, options?.vaultDir);
  return toPrivateKeySummary(record, options?.activeWorkspaceCwd);
}

export function deleteVaultPrivateKey(id: string, options?: { vaultDir?: string }): boolean {
  const state = readVaultState(options?.vaultDir);
  const next = state.payload.privateKeys.filter((k) => k.id !== id);
  if (next.length === state.payload.privateKeys.length) return false;
  writeVaultPayload({ ...state.payload, privateKeys: next }, options?.vaultDir);
  return true;
}

export function fixPrivateKeyFilePermissions(
  id: string,
  options?: { vaultDir?: string; activeWorkspaceCwd?: string | null },
): PrivateKeyProfileSummary | null {
  const state = readVaultState(options?.vaultDir);
  const target = state.payload.privateKeys.find((k) => k.id === id);
  if (!target) return null;
  const resolved = normalizeOptionalPath(target.filePath);
  if (!resolved) throw new Error("无效的私钥路径");
  if (process.platform === "win32") {
    return toPrivateKeySummary(target, options?.activeWorkspaceCwd);
  }
  fs.chmodSync(resolved, 0o600);
  return toPrivateKeySummary(target, options?.activeWorkspaceCwd);
}

/**
 * Resolve `secret://<name>` or `${secret:<name>}` placeholders at runtime for
 * MCP headers/env and custom agent environments. Workspace-scoped secrets take
 * precedence over global secrets when `cwd` matches.
 */
export function expandVaultSecretRefs(
  raw: string,
  options?: { cwd?: string | null; vaultDir?: string },
): string {
  if (!raw || (!raw.includes("secret://") && !raw.includes("${secret:"))) {
    return raw;
  }
  const state = readVaultState(options?.vaultDir);
  if (state.payload.secrets.length === 0) return raw;
  const normCwd = normalizeWorkspaceCwd(options?.cwd);

  return raw.replace(SECRET_REF_INLINE_REGEX, (fullMatch, slashName?: string, braceName?: string) => {
    const refName = slashName ?? braceName;
    if (!refName) return fullMatch;
    // Prefer workspace-scoped match first, then global fallback.
    if (normCwd) {
      const scoped = state.payload.secrets.find(
        (s) => s.name === refName && s.scope === "workspace" && s.workspaceCwd === normCwd,
      );
      if (scoped) return scoped.value;
    }
    const globalMatch = state.payload.secrets.find(
      (s) => s.name === refName && s.scope === "global",
    );
    return globalMatch ? globalMatch.value : fullMatch;
  });
}

/**
 * Scrub any registered secret values (`>= 8` chars) from text before persistence
 * into Durable SQLite or transmission to UI/LLM streams.
 */
export function redactVaultSecrets(
  text: string,
  options?: { vaultDir?: string },
): { text: string; matchedNames: string[] } {
  if (!text) return { text, matchedNames: [] };
  const state = readVaultState(options?.vaultDir);
  if (state.redactionPairs.length === 0) return { text, matchedNames: [] };

  let current = text;
  const matched = new Set<string>();
  for (const pair of state.redactionPairs) {
    if (current.includes(pair.value)) {
      current = current.split(pair.value).join(`***[REDACTED:${pair.name}]***`);
      matched.add(pair.name);
    }
  }
  return { text: current, matchedNames: [...matched] };
}

export function redactVaultSecretsText(text: string, options?: { vaultDir?: string }): string {
  return redactVaultSecrets(text, options).text;
}

export function redactVaultSecretsInJson(
  value: JsonValue,
  options?: { vaultDir?: string },
  depth = 0,
): JsonValue {
  if (depth > 16 || value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  const state = readVaultState(options?.vaultDir);
  if (state.redactionPairs.length === 0) return value;

  if (typeof value === "string") {
    return redactVaultSecretsText(value, options);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactVaultSecretsInJson(item, options, depth + 1));
  }
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactVaultSecretsInJson(v, options, depth + 1);
  }
  return out;
}

/**
 * Detect whether a command/tool request references a registered admin private
 * key path or host alias that requires explicit elevation double-confirmation.
 */
export function matchElevatedPrivateKeyInCommand(
  commandOrText: string,
  options?: { cwd?: string | null; vaultDir?: string },
): {
  keyName: string;
  label: string;
  hostAlias: string | null;
  filePath: string;
} | null {
  if (!commandOrText) return null;
  const state = readVaultState(options?.vaultDir);
  if (state.payload.privateKeys.length === 0) return null;
  const normCwd = normalizeWorkspaceCwd(options?.cwd);

  for (const key of state.payload.privateKeys) {
    if (!key.requiresElevationConfirm && key.accessLevel !== "admin") continue;
    if (key.scope === "workspace" && key.workspaceCwd && normCwd && key.workspaceCwd !== normCwd) {
      continue;
    }
    const resolvedPath = normalizeOptionalPath(key.filePath);
    const basename = path.basename(key.filePath);
    const matchedByPath =
      commandOrText.includes(key.filePath) ||
      (resolvedPath ? commandOrText.includes(resolvedPath) : false) ||
      (basename.length >= 6 && commandOrText.includes(basename));
    const matchedByHost =
      Boolean(key.hostAlias) &&
      new RegExp(`\\b(?:ssh|scp|rsync)\\b[^\\n]*\\b${escapeRegex(key.hostAlias!)}\\b`, "i").test(
        commandOrText,
      );
    if (matchedByPath || matchedByHost) {
      return {
        keyName: key.name,
        label: key.label,
        hostAlias: key.hostAlias,
        filePath: key.filePath,
      };
    }
  }
  return null;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
