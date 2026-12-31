/**
 * Shared contracts and pure utilities for AutumnFlow's Encrypted Secrets &
 * Private Key Vault.
 *
 * Security invariants:
 * - Secret plaintext values are NEVER returned in read summaries or UI views.
 * - Private key files (SSH keys, GCP service account JSON, TLS keys) are NEVER
 *   copied into the vault or exposed to LLM prompts; the vault stores metadata
 *   + path references + access tier + permission audit status only.
 */

export type SecretCategory = "api_key" | "mcp_token" | "database" | "env_var" | "other";

export type VaultScope = "global" | "workspace";

export type PrivateKeyKind = "ssh_key" | "gcp_service_account" | "tls_cert" | "other";

export type PrivateKeyAccessLevel = "readonly" | "admin";

export type PrivateKeyAuditStatus =
  | "ok"
  | "missing"
  | "insecure_permissions"
  | "inside_workspace"
  | "unreadable";

export interface SecretSummary {
  id: string;
  /** Canonical slug referenced via `secret://<name>` or `${secret:<name>}`. */
  name: string;
  label: string;
  category: SecretCategory;
  scope: VaultScope;
  workspaceCwd: string | null;
  maskedPreview: string;
  valueLength: number;
  description: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PrivateKeyAuditResult {
  status: PrivateKeyAuditStatus;
  modeOctal: string | null;
  message: string;
  canAutoFixPermissions: boolean;
}

export interface PrivateKeyProfileSummary {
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
  audit: PrivateKeyAuditResult;
}

export interface SecretsVaultSnapshot {
  secrets: SecretSummary[];
  privateKeys: PrivateKeyProfileSummary[];
  vaultPath: string;
  encryption: "aes-256-gcm";
}

export interface UpsertSecretInput {
  id?: string;
  name: string;
  label?: string;
  category: SecretCategory;
  /** Required when creating; optional on metadata-only update of an existing secret. */
  value?: string;
  scope: VaultScope;
  workspaceCwd?: string | null;
  description?: string | null;
}

export interface UpsertPrivateKeyInput {
  id?: string;
  name: string;
  label?: string;
  kind: PrivateKeyKind;
  accessLevel: PrivateKeyAccessLevel;
  filePath: string;
  hostAlias?: string | null;
  username?: string | null;
  scope: VaultScope;
  workspaceCwd?: string | null;
  requiresElevationConfirm?: boolean;
  note?: string | null;
}

export const SECRET_REF_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

/** Matches `secret://<name>` or `${secret:<name>}` placeholders. */
export const SECRET_REF_INLINE_REGEX =
  /(?:secret:\/\/([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})|\$\{secret:([a-zA-Z0-9][a-zA-Z0-9._-]{1,63})\})/g;

export function normalizeSecretRefName(raw: string): string {
  const trimmed = raw.trim();
  if (!SECRET_REF_NAME_REGEX.test(trimmed)) {
    throw new Error("凭据标识需为 2–64 位字母、数字、点、下划线或连字符，且以字母或数字开头");
  }
  return trimmed;
}

export function formatSecretRef(name: string): string {
  return `secret://${name}`;
}

/** Produce a non-reversible masked preview safe for UI tables. */
export function maskSecretValue(value: string): string {
  const len = value.length;
  if (len <= 6) return "••••••";
  if (len <= 12) return `${value.slice(0, 2)}••••${value.slice(-2)}`;
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

export function isValidSecretCategory(value: unknown): value is SecretCategory {
  return (
    value === "api_key" ||
    value === "mcp_token" ||
    value === "database" ||
    value === "env_var" ||
    value === "other"
  );
}

export function isValidPrivateKeyKind(value: unknown): value is PrivateKeyKind {
  return (
    value === "ssh_key" ||
    value === "gcp_service_account" ||
    value === "tls_cert" ||
    value === "other"
  );
}

export function isValidPrivateKeyAccessLevel(value: unknown): value is PrivateKeyAccessLevel {
  return value === "readonly" || value === "admin";
}

export function isValidVaultScope(value: unknown): value is VaultScope {
  return value === "global" || value === "workspace";
}
