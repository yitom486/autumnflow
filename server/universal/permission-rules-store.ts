/**
 * Persistent storage for Fine-grained Permission Allow / Deny Rules
 * (`<appHome>/permission-rules.json`, mode `0600`, mtime-cached).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  evaluatePermissionRules,
  isValidRuleEffect,
  isValidRuleMatcherType,
  isValidRuleScope,
  type PermissionRule,
  type PermissionRuleEvalResult,
  type PermissionRuleEvalTarget,
  type UpsertPermissionRuleInput,
} from "../../shared/permission-rules";
import { resolveAppHome } from "./app-paths";

const RULES_FILE_NAME = "permission-rules.json";

interface PersistedRulesFile {
  version: 1;
  rules: PermissionRule[];
}

interface CachedRules {
  filePath: string;
  mtimeMs: number;
  rules: PermissionRule[];
}

let cached: CachedRules | null = null;

function rulesFilePath(overrideDir?: string): string {
  const base = overrideDir ? path.resolve(overrideDir) : resolveAppHome();
  return path.join(base, RULES_FILE_NAME);
}

function normalizeWorkspaceCwd(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return path.resolve(trimmed).replace(/[\\/]+$/, "") || path.resolve(trimmed);
}

function readRules(overrideDir?: string): PermissionRule[] {
  const filePath = rulesFilePath(overrideDir);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }

  if (!stat) {
    if (!overrideDir) cached = { filePath, mtimeMs: 0, rules: [] };
    return [];
  }

  if (!overrideDir && cached && cached.filePath === filePath && cached.mtimeMs === stat.mtimeMs) {
    return cached.rules;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<PersistedRulesFile>;
    const rules = Array.isArray(parsed.rules) ? parsed.rules : [];
    if (!overrideDir) cached = { filePath, mtimeMs: stat.mtimeMs, rules };
    return rules;
  } catch (err) {
    console.warn("[PermissionRules] Failed to read permission rules file:", err);
    return [];
  }
}

function writeRules(rules: PermissionRule[], overrideDir?: string): void {
  const filePath = rulesFilePath(overrideDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload: PersistedRulesFile = { version: 1, rules };
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
  const stat = fs.statSync(filePath);
  if (!overrideDir) {
    cached = { filePath, mtimeMs: stat.mtimeMs, rules };
  }
}

export function clearPermissionRulesCache(): void {
  cached = null;
}

export function listPermissionRules(options?: { storeDir?: string }): PermissionRule[] {
  return [...readRules(options?.storeDir)];
}

export function upsertPermissionRule(
  input: UpsertPermissionRuleInput,
  options?: { storeDir?: string; now?: number },
): PermissionRule {
  if (!isValidRuleEffect(input.effect)) {
    throw new Error("无效的规则动作（仅支持 allow / deny）");
  }
  if (!isValidRuleMatcherType(input.matcherType)) {
    throw new Error("无效的匹配类型");
  }
  if (!isValidRuleScope(input.scope)) {
    throw new Error("无效的规则作用域");
  }
  const pattern = input.pattern.trim();
  if (!pattern || pattern.length > 256) {
    throw new Error("匹配模式不能为空且长度不能超过 256 字符");
  }
  const workspaceCwd =
    input.scope === "workspace" ? normalizeWorkspaceCwd(input.workspaceCwd) : null;
  if (input.scope === "workspace" && !workspaceCwd) {
    throw new Error("工作区级规则必须绑定有效工作区路径");
  }

  const now = options?.now ?? Date.now();
  const rules = [...readRules(options?.storeDir)];
  const existingIdx = rules.findIndex(
    (r) =>
      (input.id && r.id === input.id) ||
      (r.effect === input.effect &&
        r.matcherType === input.matcherType &&
        r.pattern === pattern &&
        r.scope === input.scope &&
        r.workspaceCwd === workspaceCwd),
  );
  const existing = existingIdx >= 0 ? rules[existingIdx] : null;

  const next: PermissionRule = {
    id: existing?.id ?? `rule-${crypto.randomUUID()}`,
    effect: input.effect,
    matcherType: input.matcherType,
    pattern,
    scope: input.scope,
    workspaceCwd,
    enabled: input.enabled ?? existing?.enabled ?? true,
    note: input.note?.trim() ? input.note.trim().slice(0, 200) : null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existingIdx >= 0) {
    rules[existingIdx] = next;
  } else {
    rules.unshift(next);
  }
  writeRules(rules, options?.storeDir);
  return next;
}

export function togglePermissionRule(
  id: string,
  enabled: boolean,
  options?: { storeDir?: string; now?: number },
): PermissionRule | null {
  const rules = [...readRules(options?.storeDir)];
  const idx = rules.findIndex((r) => r.id === id);
  if (idx < 0) return null;
  const updated: PermissionRule = {
    ...rules[idx],
    enabled,
    updatedAt: options?.now ?? Date.now(),
  };
  rules[idx] = updated;
  writeRules(rules, options?.storeDir);
  return updated;
}

export function deletePermissionRule(id: string, options?: { storeDir?: string }): boolean {
  const rules = readRules(options?.storeDir);
  const next = rules.filter((r) => r.id !== id);
  if (next.length === rules.length) return false;
  writeRules(next, options?.storeDir);
  return true;
}

export function evaluateStoredPermissionRules(
  target: PermissionRuleEvalTarget,
  options?: { storeDir?: string },
): PermissionRuleEvalResult | null {
  return evaluatePermissionRules(readRules(options?.storeDir), target);
}
